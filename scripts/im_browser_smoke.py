#!/usr/bin/env python3
"""Exercise the built Solid UI with two real, isolated Chrome profiles.

--isolated creates only uniquely named throwaway Docker dependencies, a fresh DB,
RSA keys, random localhost ports, and a temporary gateway. It never changes an
existing deployment. Build aero-server/aero-cli and web/dist before running.
Without --isolated, --base-url must point at an authorized disposable environment.
Only Python stdlib plus websockets and headless Chrome are required.
"""
from __future__ import annotations

import argparse
import asyncio
import base64
import contextlib
import hashlib
import hmac
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import struct
import subprocess
import tempfile
import time
import urllib.request
import uuid

from sfu_browser_smoke import create_page, wait_for, wait_for_devtools_port

ROOT = Path(__file__).resolve().parents[1]


def run(*command: str, **kwargs):
    result = subprocess.run(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, **kwargs)
    if result.returncode != 0:
        diagnostic = (result.stderr or result.stdout)[-3000:].replace('temporary-ui-only', '[redacted]')
        raise RuntimeError(f'{Path(command[0]).name} failed ({result.returncode}): {diagnostic}')
    return result


def free_port() -> int:
    with socket.socket() as value:
        value.bind(('127.0.0.1', 0))
        return value.getsockname()[1]


def stop(process: subprocess.Popen) -> None:
    if process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)


@contextlib.contextmanager
def isolated_backend(directory: Path):
    containers: list[str] = []
    process = None
    prefix = f'aero-im-ui-{secrets.token_hex(5)}'
    try:
        def container(kind: str, image: str, port: int, extra: list[str]) -> int:
            name = f'{prefix}-{kind}'
            if kind == 'pg':
                extra = [*extra, '--tmpfs', '/var/lib/postgresql/data:rw']
            run('docker', 'run', '--pull=never', '-d', '--name', name,
                '--label', 'aero.smoke=im-browser', '-p', f'127.0.0.1::{port}', *extra, image,
                *(['-js'] if kind == 'nats' else []))
            containers.append(name)
            return int(run('docker', 'port', name, f'{port}/tcp').stdout.strip().split(':')[-1])
        pg = container('pg', 'pgvector/pgvector:pg17', 5432,
                       ['-e', 'POSTGRES_USER=aero', '-e', 'POSTGRES_PASSWORD=temporary-ui-only', '-e', 'POSTGRES_DB=aero_ui'])
        redis = container('redis', 'redis:7-alpine', 6379, [])
        nats = container('nats', 'nats:2.10-alpine', 4222, [])
        (directory / 'pg-container.txt').write_text(containers[0])
        for _ in range(100):
            if subprocess.run(['docker', 'exec', containers[0], 'pg_isready', '-h', '127.0.0.1', '-U', 'aero', '-d', 'aero_ui'],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL).returncode == 0:
                break
            time.sleep(.2)
        else:
            raise RuntimeError('temporary PostgreSQL did not become ready')
        private = directory / 'private.pem'
        public = directory / 'public.pem'
        run('openssl', 'genpkey', '-algorithm', 'RSA', '-pkeyopt', 'rsa_keygen_bits:2048', '-out', str(private))
        run('openssl', 'pkey', '-in', str(private), '-pubout', '-out', str(public))
        os.chmod(private, 0o600)
        port = free_port()
        rtmp = free_port()
        config = f'''[server]
host = "127.0.0.1"
port = {port}
web_dir = {json.dumps(str(ROOT / 'web/dist'))}
blob_dir = {json.dumps(str(directory / 'blobs'))}
hls_dir = {json.dumps(str(directory / 'hls'))}
rtmp_listen = "127.0.0.1:{rtmp}"
[database]
url = "postgres://aero:temporary-ui-only@127.0.0.1:{pg}/aero_ui"
max_connections = 16
[redis]
url = "redis://127.0.0.1:{redis}"
[nats]
url = "nats://127.0.0.1:{nats}"
[auth]
jwt_private_key_pem = """{private.read_text()}"""
jwt_public_key_pem = """{public.read_text()}"""
issuer = "aero-im-ui-smoke"
access_ttl_secs = 3600
refresh_ttl_secs = 604800
[telemetry]
log_level = "warn"
'''
        (directory / 'config.toml').write_text(config)
        os.chmod(directory / 'config.toml', 0o600)
        # Do not inherit paid providers, another deployment's AERO env, or credentials.
        system_keys = {'PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'LD_LIBRARY_PATH', 'SSL_CERT_FILE', 'SSL_CERT_DIR'}
        env = {key: value for key, value in os.environ.items() if key in system_keys}
        env.update(AERO_RATE_LIMIT_PER_SEC='1000', AERO_AUTH_RATE_LIMIT_PER_SEC='1000',
                   AERO_INSTANCE_ID=prefix, AERO_BLOB_BACKEND='local', AERO_PUBLIC_BASE_URL=f'http://127.0.0.1:{port}')
        run(str(ROOT / 'target/debug/aero-cli'), 'migrate', cwd=directory, env=env)
        with (directory / 'gateway.log').open('wb') as output:
            process = subprocess.Popen([str(ROOT / 'target/debug/aero-server')], cwd=directory,
                                       env=env, stdout=output, stderr=output, start_new_session=True)
        base = f'http://127.0.0.1:{port}'
        for _ in range(150):
            if process.poll() is not None:
                raise RuntimeError('temporary gateway exited; inspect its local log')
            try:
                with urllib.request.urlopen(base + '/health/ready', timeout=1) as response:
                    if response.status == 200:
                        break
            except Exception:
                time.sleep(.2)
        else:
            raise RuntimeError('temporary gateway did not become ready')
        yield base
    finally:
        if process is not None:
            stop(process)
        for name in reversed(containers):
            subprocess.run(['docker', 'rm', '-f', '-v', name], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def query(selector: str) -> str:
    return f'document.querySelector({json.dumps(selector)})'


async def condition(page, expression: str, label: str, timeout: float = 20):
    try:
        return await wait_for(label, time.monotonic() + timeout,
                              lambda: page.evaluate(f'Boolean({expression})'), bool)
    except Exception as reason:
        alerts = await page.evaluate('[...document.querySelectorAll("[role=alert]")].map(el => el.textContent.slice(0, 300))')
        navigation = await page.evaluate('({workspace:document.querySelector("select[aria-label=切换工作区]")?.value, room:document.querySelector(".conversation-header")?.textContent.slice(0,150), located:document.querySelector(".located-message")?.textContent.slice(0,150), dialog:document.querySelector("[role=dialog]")?.textContent.slice(0,500)})')
        buttons = await page.evaluate('[...document.querySelectorAll("[role=dialog] button")].map(el => ({text:el.textContent.trim(),disabled:el.disabled}))')
        exceptions = [event.get('params', {}).get('exceptionDetails', {}).get('text', '') for event in page.events if event.get('method') == 'Runtime.exceptionThrown']
        raise RuntimeError(f'{label} failed; UI alerts={json.dumps(alerts, ensure_ascii=False)}; navigation={json.dumps(navigation, ensure_ascii=False)}; buttons={json.dumps(buttons, ensure_ascii=False)}; exceptions={json.dumps(exceptions)}') from reason


async def click(page, text: str, scope: str = 'document'):
    await page.evaluate(f'''(() => {{
      const button = [...{scope}.querySelectorAll('button')].find(el => el.textContent.trim() === {json.dumps(text)} && !el.disabled);
      if (!button) throw new Error('missing available button'); button.click();
    }})()''')


async def input_value(page, selector: str, value: str):
    await page.evaluate(f'''(() => {{
      const input = document.querySelector({json.dumps(selector)});
      if (!input) throw new Error('missing input'); input.value = {json.dumps(value)};
      input.dispatchEvent(new Event('input', {{bubbles:true}}));
    }})()''')


async def register(page, name: str, nonce: str):
    await condition(page, 'document.querySelector(".auth-form")', 'login surface')
    await click(page, '注册', 'document.querySelector(".auth-tabs")')
    await input_value(page, '.auth-form input[type="email"]', f'{name.lower()}-{nonce}@example.test')
    await input_value(page, '.auth-form input[type="text"]', name)
    await input_value(page, '.auth-form input[type="password"]', f'Ui-smoke-{nonce}-A9!')
    await page.evaluate('document.querySelector("form.auth-form").requestSubmit()')
    await condition(page, 'document.querySelector(".chat-page")', 'registered chat shell')


async def select_team(page):
    await condition(page, 'document.querySelector("select[aria-label=切换工作区]")?.options.length > 1', 'accessible workspace list')
    await page.evaluate('''(() => {
      const select = document.querySelector('select[aria-label=切换工作区]');
      select.value = [...select.options].find(el => el.textContent === 'UI smoke team').value;
      select.dispatchEvent(new Event('change', {bubbles:true}));
    })()''')


async def lose_committed_write_response(page, suffix: str):
    """Drop only this test profile's first successful response, not the write.

    The backend is real; this reproduces the external-success/local-unknown
    window without mocking either persistence or the server's idempotency.
    """
    await page.evaluate(f'''(() => {{
      const original = window.fetch;
      window.__lostWriteStatus = null;
      window.fetch = async (...args) => {{
        const response = await original(...args);
        if (args[1]?.method === 'POST' && new URL(String(args[0]), location.href).pathname.endsWith({json.dumps(suffix)}) && response.ok) {{
          window.fetch = original; window.__lostWriteStatus = response.status;
          throw new Error('UI smoke: successful response lost');
        }}
        return response;
      }};
    }})()''')


async def close_dialog(page):
    await click(page, '关闭', 'document.querySelector("[role=dialog]")')
    await condition(page, '!document.querySelector("[role=dialog]")', 'dialog closed')


def totp(secret: str) -> str:
    value = secret + '=' * ((8 - len(secret) % 8) % 8)
    digest = hmac.new(base64.b32decode(value), struct.pack('>Q', int(time.time()) // 30), hashlib.sha1).digest()
    offset = digest[-1] & 15
    return f'{(struct.unpack(">I", digest[offset:offset + 4])[0] & 0x7fffffff) % 1000000:06d}'


def ulid_uuid(value: str) -> uuid.UUID:
    alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    if len(value) != 26 or any(char not in alphabet for char in value):
        raise RuntimeError('fixture scope ID is not a server ULID')
    integer = 0
    for char in value:
        integer = integer * 32 + alphabet.index(char)
    return uuid.UUID(int=integer)


def fixture_sql(directory: Path, sql: str) -> str:
    # Only the container recorded by THIS isolated_backend context. No dev DB,
    # no SSRF bypass or public receiver; .invalid DNS cannot deliver HTTP.
    name = (directory / 'pg-container.txt').read_text().strip()
    if not name.startswith('aero-im-ui-') or not name.endswith('-pg'):
        raise RuntimeError('fixture container ownership invalid')
    return run('docker', 'exec', name, 'psql', '-U', 'aero', '-d', 'aero_ui', '-v', 'ON_ERROR_STOP=1', '-Atc', sql).stdout.strip()


def seed_webhook_dlq(directory: Path, room: str, actor: str):
    if not (directory / 'pg-container.txt').is_file():
        return None
    hook = uuid.uuid4(); delivery = uuid.uuid4()
    fixture_sql(directory, f'''INSERT INTO outgoing_webhooks (id, room_id, url, secret, events, label, created_by)
        VALUES ('{hook}', '{ulid_uuid(room)}', 'https://receiver.invalid/hook', 'isolated-fixture-only', ARRAY['message'], 'UI DLQ fixture', '{ulid_uuid(actor)}');
        INSERT INTO webhook_delivery_log (id, webhook_id, event_id, request_body, request_headers, status, attempts, last_status_code, last_error, next_attempt_at)
        VALUES ('{delivery}', '{hook}', 'isolated-ui-fixture', convert_to('{{"kind":"fixture"}}', 'UTF8'), '[]'::jsonb, 'dead', 1, 503, 'isolated DLQ fixture; no real receiver acceptance', NULL);''')
    return str(delivery)


async def exercise(base: str, directory: Path, chrome: str):
    processes = []
    pages = []
    nonce = secrets.token_hex(5)
    try:
        for index in range(2):
            profile = directory / f'chrome-{index}'
            profile.mkdir()
            with (directory / f'chrome-{index}.log').open('wb') as log:
                process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu',
                    '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
                    '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*',
                    f'--user-data-dir={profile}', 'about:blank'], stdout=subprocess.DEVNULL,
                    stderr=log, start_new_session=True)
            processes.append(process)
            port = await wait_for_devtools_port(profile, process, 15)
            pages.append(await create_page(port, base + '/', 15))
        a, b = pages
        for page in pages:
            # Automation accepts the explicit native confirmation; preserve this across fixture reloads.
            await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.confirm = () => true'})
            await page.evaluate('window.confirm = () => true')
        await b.command('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 844, 'deviceScaleFactor': 1, 'mobile': True})
        await register(a, 'UI-Alice', nonce)
        await register(b, 'UI-Bob', nonce)
        await condition(a, '!document.querySelector("select[aria-label=切换工作区]").disabled', 'workspace list')
        await click(a, '工作区与成员')
        await a.evaluate('document.querySelector("details.workspace-section").open = true')
        await input_value(a, 'input[aria-label="工作区名称"]', 'UI smoke team')
        await input_value(a, 'input[aria-label="工作区标识"]', f'ui-smoke-{nonce}')
        await click(a, '创建工作区', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'new workspace selected')
        team_id = await a.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
        await close_dialog(a)
        await a.evaluate('document.querySelector("button[aria-label=新建房间]").click()')
        await input_value(a, '.new-room-form input', 'UI smoke room')
        await a.evaluate('document.querySelector(".new-room-form").requestSubmit()')
        await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'created room selected')
        await click(a, '工作区与成员')
        await condition(a, '[...document.querySelectorAll("button")].some(el => el.textContent.trim() === "生成邀请链接")', 'current owner role')
        await click(a, '生成邀请链接')
        await condition(a, 'document.querySelector("textarea[aria-label=邀请链接]")?.value', 'invitation generated')
        link = await a.evaluate('document.querySelector("textarea[aria-label=邀请链接]").value')
        await close_dialog(a)
        await click(b, '工作区与成员')
        await input_value(b, 'input[aria-label="邀请 token 或链接"]', link)
        await click(b, '接受邀请')
        await condition(b, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'invitation accepted on mobile')
        await close_dialog(b)
        await click(a, '工作区与成员')
        await condition(a, query('button[aria-label="添加 UI-Bob 至当前房间"]'), 'directory shows colleague')
        # Confirmation dialogs are handled by disabling just native confirm in this automation profile.
        await a.evaluate('window.confirm = () => true')
        await a.evaluate(query('button[aria-label="添加 UI-Bob 至当前房间"]') + '.click()')
        await condition(a, 'document.querySelector("[role=dialog]")?.textContent.includes("已将 UI-Bob 添加至当前房间")', 'membership committed')
        await close_dialog(a)
        # Real incoming credential creation/post/revocation. A committed response
        # loss is reconciled with the SAME UUID without recovering plaintext.
        await click(a, '房间 Webhook')
        await condition(a, 'document.querySelector(".webhook-list li") || !document.querySelector(".webhook-form fieldset").disabled', 'room webhook access rechecked')
        await input_value(a, 'input[aria-label="入站 Webhook 标签"]', 'UI inbound')
        await input_value(a, 'input[aria-label="入站 Webhook Bot 名称"]', 'UI hook bot')
        await click(a, '创建入站 Webhook')
        await condition(a, 'document.querySelector(`textarea[aria-label="入站 Webhook URL"]`)?.value', 'one-time incoming URL displayed')
        hook_url = await a.evaluate('document.querySelector(`textarea[aria-label="入站 Webhook URL"]`).value')
        posted = await a.evaluate('(async () => (await fetch(' + json.dumps(hook_url) + ', {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({text:"UI inbound webhook message"})})).status)()')
        if posted != 202:
            raise RuntimeError('incoming webhook did not accept its authorized bot message')
        await close_dialog(a)
        await condition(a, 'document.querySelector(".message-scroll")?.textContent.includes("UI inbound webhook message")', 'incoming bot message reaches current UI')
        await click(a, '房间 Webhook')
        await condition(a, 'document.querySelector(".webhook-list li")?.textContent.includes("UI inbound") && !document.querySelector(".webhook-secret")', 'reopen does not recover credential')
        await input_value(a, 'input[aria-label="入站 Webhook 标签"]', 'UI lost inbound')
        await input_value(a, 'input[aria-label="入站 Webhook Bot 名称"]', 'UI lost hook bot')
        await lose_committed_write_response(a, '/webhooks/incoming')
        await click(a, '创建入站 Webhook')
        await condition(a, 'window.__lostWriteStatus === 200 && document.querySelector(".webhook-dialog")?.textContent.includes("服务器结果未确认")', 'committed hook response deliberately lost')
        await click(a, '刷新 Webhook 核对')
        await condition(a, 'document.querySelectorAll(".webhook-list [data-webhook-id]").length === 2', 'lost creation listed exactly once')
        await click(a, '重试原 Webhook 操作')
        await condition(a, 'document.querySelector(".webhook-dialog")?.textContent.includes("明文凭据不能再次取回") && document.querySelectorAll(".webhook-list [data-webhook-id]").length === 2 && !document.querySelector(".webhook-secret")', 'stable hook replay does not create or rotate credentials')
        await click(a, '撤销入站 Webhook', '[...document.querySelectorAll(".webhook-list li")].find(el => el.querySelector("strong")?.textContent === "UI inbound")')
        await condition(a, '[...document.querySelectorAll(".webhook-list li")].find(el => el.querySelector("strong")?.textContent === "UI inbound")?.textContent.includes("已撤销")', 'incoming bot access revoked')
        revoked_hook = await a.evaluate('(async () => (await fetch(' + json.dumps(hook_url) + ', {method:"POST", headers:{"Content-Type":"application/json"}, body:JSON.stringify({text:"must not post"})})).status)()')
        if revoked_hook != 404:
            raise RuntimeError('revoked incoming credential was still accepted')
        await input_value(a, 'input[aria-label="出站 Webhook URL"]', 'http://127.0.0.1:9/private')
        await click(a, '创建出站 Webhook')
        await condition(a, 'document.querySelector(".webhook-dialog [role=alert]")?.textContent.includes("non-public")', 'outgoing SSRF registration remains fail-closed')
        # Obtain the actual room ID from the authenticated room list, not DOM guesses.
        room_for_hook = await a.evaluate('''(async () => (await fetch(`/api/rooms?workspace_id=${document.querySelector('select[aria-label=切换工作区]').value}`, {headers:{Authorization:`Bearer ${localStorage.getItem('aero_token')}`}}).then(value=>value.json())).find(value=>value.name==='UI smoke room').id)()''')
        actor_for_hook = await a.evaluate('localStorage.getItem("aero_pid")')
        fixture_delivery = seed_webhook_dlq(directory, room_for_hook, actor_for_hook)
        if fixture_delivery:
            await click(a, '刷新 Webhook 核对')
            await condition(a, '[...document.querySelectorAll(".webhook-list")].some(el=>el.textContent.includes("UI DLQ fixture"))', 'isolated DLQ fixture visible without secrets')
            await click(a, '投递日志 / DLQ', '[...document.querySelectorAll(".webhook-list li")].find(el=>el.querySelector("strong")?.textContent === "UI DLQ fixture")')
            await condition(a, 'document.querySelector(".webhook-deliveries [data-delivery-id]")?.textContent.includes("isolated DLQ fixture") && [...document.querySelectorAll(".webhook-deliveries button")].some(el=>el.textContent.trim() === "重排这一条 DLQ" && !el.disabled)', 'admin metadata-only delivery log')
            await lose_committed_write_response(a, '/requeue')
            await click(a, '重排这一条 DLQ')
            await condition(a, 'window.__lostWriteStatus === 204 && document.querySelector(".webhook-dialog")?.textContent.includes("服务器结果未确认")', 'requeue committed response deliberately lost')
            await click(a, '重试原 Webhook 操作')
            await condition(a, 'document.querySelector(".webhook-dialog")?.textContent.includes("一次持久重排")', 'original DLQ operation replay confirmed')
            # UUID-to-ULID conversion is only for the audit's stored natural target.
            value = int(uuid.UUID(fixture_delivery)); alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
            target = ''.join(alphabet[(value >> (5 * (25 - index))) & 31] for index in range(26))
            count = fixture_sql(directory, f"SELECT count(*) FROM audit_events WHERE action = 'webhook.delivery.requeued' AND target = '{target}'")
            if count != '1':
                raise RuntimeError('original requeue replay appended a second transition/audit')
            await click(a, '撤销出站 Webhook', '[...document.querySelectorAll(".webhook-list li")].find(el=>el.querySelector("strong")?.textContent === "UI DLQ fixture")')
        await close_dialog(a)
        # Current member-edge roles, final-owner protection, and peer-admin limits.
        await click(a, '工作区与成员')
        await click(a, '成员角色与移除')
        await condition(a, 'document.querySelector("select[aria-label=UI-Alice的工作区角色]") && document.querySelector("select[aria-label=UI-Bob的工作区角色]")', 'authorized bounded member roster')
        await a.evaluate('{ const el = document.querySelector("select[aria-label=UI-Alice的工作区角色]"); el.value = "admin"; el.dispatchEvent(new Event("change", {bubbles:true})); }')
        await condition(a, 'document.querySelector(".member-panel [role=alert]")?.textContent.includes("final owner") && document.querySelector("select[aria-label=UI-Alice的工作区角色]").value === "owner"', 'last owner cannot be demoted')
        await a.evaluate('{ const el = document.querySelector("select[aria-label=UI-Bob的工作区角色]"); el.value = "admin"; el.dispatchEvent(new Event("change", {bubbles:true})); }')
        await condition(a, 'document.querySelector("select[aria-label=UI-Bob的工作区角色]")?.value === "admin" && !document.querySelector("select[aria-label=UI-Bob的工作区角色]").disabled', 'owner grants admin at commit')
        # Read the atomic role audit through the current UI and download only its
        # explicitly applied filtered page; a changed draft must not change export.
        await click(a, '工作区审计')
        await condition(a, 'document.querySelector(".audit-list li")', 'owner audit trail authorized')
        alice_id = await a.evaluate('localStorage.getItem("aero_pid")')
        bob_id = await b.evaluate('localStorage.getItem("aero_pid")')
        audit_workspace = await a.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
        await input_value(a, 'input[aria-label="审计操作筛选"]', 'member.role_change')
        await input_value(a, 'input[aria-label="审计操作人筛选"]', alice_id)
        await input_value(a, 'input[aria-label="审计目标筛选"]', bob_id)
        await click(a, '应用审计筛选')
        await condition(a, 'document.querySelectorAll(".audit-list li").length === 1 && document.querySelector(".audit-list pre")?.textContent.includes("admin")', 'AND-composed role audit filters')
        await input_value(a, 'input[aria-label="审计操作筛选"]', 'workspace.delete')
        await a.command('Page.setDownloadBehavior', {'behavior': 'allow', 'downloadPath': str(directory / 'downloads')})
        await click(a, '下载这一审计页 CSV')
        for _ in range(80):
            exported = directory / f'downloads/aero-audit-{audit_workspace}.csv'
            if exported.exists():
                import csv
                records = list(csv.DictReader(exported.read_text().splitlines()))
                if len(records) != 1 or records[0]['action'] != 'member.role_change' or records[0]['actor'] != alice_id or records[0]['target'] != bob_id:
                    raise RuntimeError('audit CSV did not preserve its applied exact filters')
                break
            await asyncio.sleep(.1)
        else:
            raise RuntimeError('authorized audit CSV page was not downloaded')
        await close_dialog(a)
        await click(b, '工作区与成员')
        await click(b, '成员角色与移除')
        await condition(b, 'document.querySelector("select[aria-label=UI-Bob的工作区角色]")?.value === "admin" && !document.querySelector("select[aria-label=UI-Alice的工作区角色]") && !document.querySelector(".member-panel option[value=owner]")', 'admin cannot manage or grant owner')
        await click(b, '工作区审计')
        await condition(b, 'document.querySelector(".audit-list pre")?.textContent.includes("admin")', 'current admin can read the workspace trail')
        await b.evaluate('{ const el = document.querySelector("select[aria-label=UI-Bob的工作区角色]"); el.value = "member"; el.dispatchEvent(new Event("change", {bubbles:true})); }')
        await condition(b, 'document.querySelector(".member-panel")?.textContent.includes("当前有效身份：member") && !document.querySelector(".invitation-list") && !document.querySelector(".audit-panel")', 'self demotion clears management and audit surfaces')
        denied_audit = await b.evaluate('''(async () => {
          const workspace = document.querySelector('select[aria-label=切换工作区]').value;
          const headers = {Authorization:`Bearer ${localStorage.getItem('aero_token')}`};
          return [await fetch(`/api/workspaces/${workspace}/audit?limit=50`, {headers}).then(value => value.status),
                  await fetch(`/api/workspaces/${workspace}/audit/export?limit=50`, {headers}).then(value => value.status)];
        })()''')
        if denied_audit != [403, 403]:
            raise RuntimeError('demoted member could still read or export audit records')
        await close_dialog(b)
        # Invitation listing is bounded and token-free. Revoke an UNUSED link,
        # then verify another profile cannot redeem it; existing membership stays.
        await click(a, '工作区与成员')
        await condition(a, 'document.querySelector(".invitation-list li")?.textContent.includes("已用尽")', 'used invitation appears without plaintext')
        await click(a, '生成邀请链接')
        await condition(a, 'document.querySelector("textarea[aria-label=邀请链接]")?.value && document.querySelectorAll(".invitation-list li").length === 2', 'unused invitation created and listed')
        revoked_link = await a.evaluate('document.querySelector("textarea[aria-label=邀请链接]").value')
        await click(a, '撤销此邀请', 'document.querySelector(".invitation-list li")')
        await condition(a, 'document.querySelector(".invitation-list li")?.textContent.includes("已撤销") && !document.querySelector("textarea[aria-label=邀请链接]")', 'revocation clears the displayed plaintext link')
        await close_dialog(a)
        await click(b, '工作区与成员')
        await input_value(b, 'input[aria-label="邀请 token 或链接"]', revoked_link)
        await click(b, '接受邀请')
        await condition(b, 'document.querySelector("[role=alert]")?.textContent.includes("revoked")', 'revoked invitation cannot be redeemed')
        await close_dialog(b)
        await click(b, '刷新房间')
        await condition(b, '[...document.querySelectorAll(".room-list button")].some(el => el.textContent.includes("UI smoke room"))', 'new room accessible')
        await b.evaluate('[...document.querySelectorAll(".room-list button")].find(el => el.textContent.includes("UI smoke room")).click()')
        await condition(b, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'mobile conversation selected')
        await click(b, '房间 Webhook')
        await condition(b, 'document.querySelector(".webhook-list li") && !document.querySelector(".webhook-form fieldset").disabled', 'ordinary member can manage room hooks')
        await condition(b, '!document.querySelector(".webhook-dialog")?.textContent.includes("投递日志 / DLQ")', 'ordinary member has no delivery-admin controls')
        if fixture_delivery:
            fixture_hook = await b.evaluate('[...document.querySelectorAll(".webhook-list li")].find(el=>el.querySelector("strong")?.textContent === "UI DLQ fixture").dataset.webhookId')
            denied = await b.evaluate('''(async () => {
                const headers = {Authorization:`Bearer ${localStorage.getItem('aero_token')}`};
                return Promise.all([''' + json.dumps(f'/api/webhooks/{fixture_hook}/deliveries') + ',' + json.dumps(f'/api/webhooks/{fixture_hook}/deliveries/dead') + '''].map(path=>fetch(path,{headers}).then(value=>value.status)).concat(fetch(''' + json.dumps(f'/api/webhook-deliveries/{target}/requeue') + '''+`?client_requeue_id=${crypto.randomUUID()}`,{method:'POST',headers}).then(value=>value.status)));
            })()''')
            if denied != [403, 403, 403]:
                raise RuntimeError(f'ordinary member delivery-read/DLQ/requeue boundary invalid: {denied}')
        bounds = await b.evaluate('({width:innerWidth, content:document.documentElement.scrollWidth})')
        if bounds['content'] > bounds['width'] + 1:
            raise RuntimeError('mobile webhook surface has horizontal overflow')
        await close_dialog(b)
        await input_value(a, '.composer textarea', f'Hello from UI {nonce}')
        await a.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(b, f'document.querySelector(".message-scroll").textContent.includes({json.dumps("Hello from UI " + nonce)})', 'cross-user realtime message')
        # Direct-reply threads share the production reliable WebSocket sender.
        root_id = await b.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el => el.textContent.includes("Hello from UI")).dataset.messageId')
        await b.evaluate(query(f'button[aria-label="查看线程 {root_id}"]') + '.click()')
        await condition(b, 'document.querySelector(".thread-composer textarea") && !document.querySelector(".thread-dialog")?.textContent.includes("正在读取线程")', 'authorized thread root')
        await click(b, '关注线程')
        await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el => el.textContent.trim() === "取消关注线程" && !el.disabled)', 'thread follow persisted')
        await b.evaluate('''(() => { const select = document.querySelector('select[aria-label="线程通知级别"]'); select.value = 'mentions'; select.dispatchEvent(new Event('change', {bubbles:true})); })()''')
        await click(b, '保存线程通知')
        await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el => el.textContent.trim() === "保存线程通知" && el.disabled)', 'thread notification level confirmed')
        await input_value(b, '.thread-composer textarea', f'UI thread reply {nonce}')
        await b.evaluate('document.querySelector("form.thread-composer").requestSubmit()')
        await condition(a, f'document.querySelector(".message-scroll").textContent.includes({json.dumps("UI thread reply " + nonce)})', 'thread reply delivered to other user')
        await condition(b, f'document.querySelector(".thread-replies").textContent.includes({json.dumps("UI thread reply " + nonce)})', 'canonical thread reply page refreshed')
        await click(b, '标记线程全部已读')
        await condition(b, 'document.querySelector(".thread-dialog").textContent.includes("未读回复 0")', 'explicit whole-thread read')
        await close_dialog(b)
        await a.evaluate(query('button[aria-label="通知收件箱"]') + '.click()')
        await condition(a, 'document.querySelector(".notification-list li")', 'real caller-private reply notification')
        await click(a, '标记这一页已读')
        await condition(a, 'document.querySelector(".notification-dialog").textContent.includes("不会更改消息阅读或投递游标")', 'notification read separate from message read')
        await close_dialog(a)
        await a.command('Page.reload')
        await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room") && document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'authorized workspace/room preference restored')
        file = directory / 'ui-smoke.txt'
        file.write_text(f'Protected UI attachment {nonce}')
        doc = await a.command('DOM.getDocument')
        node = await a.command('DOM.querySelector', {'nodeId': doc['root']['nodeId'], 'selector': 'input[type=file]'})
        await a.command('DOM.setFileInputFiles', {'nodeId': node['nodeId'], 'files': [str(file)]})
        await condition(a, 'document.querySelector(".attachment-queue")?.textContent.includes("准备发送")', 'room-scoped upload ready')
        await a.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(b, 'document.querySelector(".message-scroll").textContent.includes("ui-smoke.txt")', 'attachment-only message')
        # Download via the actual button and observe the protected request through CDP.
        await b.command('Network.enable')
        await b.command('Page.setDownloadBehavior', {'behavior': 'allow', 'downloadPath': str(directory / 'downloads')})
        await b.evaluate(query('button[aria-label="下载 ui-smoke.txt"]') + '.click()')
        await condition(b, '!' + query('button[aria-label="下载 ui-smoke.txt"]') + '.disabled', 'attachment download completed')
        for _ in range(80):
            received = directory / 'downloads/ui-smoke.txt'
            if received.exists() and received.read_text() == file.read_text():
                break
            await asyncio.sleep(.1)
        else:
            raise RuntimeError('protected attachment bytes were not downloaded')
        await click(b, '标记当前房间已读')
        await condition(b, 'document.body.textContent.includes("已读标记已更新")', 'business read receipt')
        await click(b, '工作区与成员')
        await condition(b, query('button[aria-label="与 UI-Alice 私聊"]'), 'directory DM action')
        await b.evaluate(query('button[aria-label="与 UI-Alice 私聊"]') + '.click()')
        await condition(b, '!document.querySelector("[role=dialog]")', 'default-workspace DM opened')
        await input_value(b, '.composer textarea', f'DM from mobile {nonce}')
        await b.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(b, f'document.querySelector(".message-scroll").textContent.includes({json.dumps("DM from mobile " + nonce)})', 'DM confirmed')
        # Seed only pagination fixtures via the authenticated API; all user journeys above use UI actions.
        await a.evaluate('''(async () => {
          const workspace = document.querySelector('select[aria-label=切换工作区]').value;
          const headers = {'Authorization': `Bearer ${localStorage.getItem('aero_token')}`, 'Content-Type': 'application/json'};
          const rooms = await fetch(`/api/rooms?workspace_id=${workspace}`, {headers}).then(response => response.json());
          const room = rooms.find(value => value.name === 'UI smoke room');
          for (let index = 0; index < 101; index += 1) {
            const response = await fetch(`/api/rooms/${room.id}/messages`, {method:'POST',
              headers:{...headers, 'Idempotency-Key': crypto.randomUUID()},
              body:JSON.stringify({blocks:[{type:'text', content:`Pagination fixture ${index}`} ]})});
            if (!response.ok) throw new Error(`fixture seed failed ${response.status}`);
          }
        })()''')
        await a.command('Page.reload')
        await select_team(a)
        await condition(a, '[...document.querySelectorAll(".room-list button")].some(el => el.textContent.includes("UI smoke room"))', 'pagination room accessible')
        await a.evaluate('[...document.querySelectorAll(".room-list button")].find(el => el.textContent.includes("UI smoke room")).click()')
        await condition(a, '[...document.querySelectorAll("button")].some(el => el.textContent.trim() === "加载更早消息")', 'backward page cursor')
        await click(a, '加载更早消息')
        await condition(a, 'document.querySelector(".message-scroll").textContent.includes("Hello from UI")', 'older history retained')
        await input_value(a, '.composer textarea', '中文输入法草稿')
        await a.evaluate('document.querySelector(".composer textarea").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", isComposing:true, bubbles:true}))')
        await condition(a, 'document.querySelector(".composer textarea").value === "中文输入法草稿"', 'IME Enter does not send')
        await input_value(a, '.composer textarea', '')
        # FTS and no-provider AI traverse the real backend, not component mocks.
        await click(a, '搜索与 AI')
        await input_value(a, 'input[aria-label="搜索当前房间"]', 'Hello')
        await click(a, '搜索当前房间', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector(".research-results")?.textContent.includes("Hello from UI")', 'real room search')
        await click(a, '摘要最近 50 条消息')
        await condition(a, 'document.querySelector(".research-text")?.textContent.length > 0', 'no-provider summary flow')
        await input_value(a, 'input[aria-label="向当前房间提问"]', 'What does this conversation discuss?')
        await click(a, '向当前房间提问', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector("[role=dialog]")?.textContent.includes("原消息引用")', 'no-provider question flow')
        await close_dialog(a)
        await click(a, '搜索与 AI')
        await input_value(a, 'input[aria-label="搜索当前房间"]', 'Hello')
        await click(a, '搜索当前房间', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector(".research-results")?.textContent.includes("Hello from UI")', 'search before locating')
        await click(a, '定位原消息')
        await condition(a, 'document.querySelector(".located-message") && !document.querySelector("[role=dialog]")', 'fresh authorized source location')
        # Collaboration writes use the actual UI and real durable receipts. Drop
        # a response AFTER the server commits, reload, then retry the original key.
        await click(a, '任务与投票')
        await condition(a, '!document.querySelector(".collaboration-dialog")?.textContent.includes("正在读取当前房间")', 'collaboration lists loaded')
        await input_value(a, 'input[aria-label="新任务标题"]', 'UI retry-safe task')
        await click(a, '分配给我')
        source_id = await a.evaluate('document.querySelector(".message-row[data-message-id]").dataset.messageId')
        await input_value(a, 'input[aria-label="任务来源消息 ID"]', source_id)
        await lose_committed_write_response(a, '/tasks')
        await click(a, '创建任务')
        await condition(a, 'window.__lostWriteStatus === 200 && document.querySelector(".collaboration-dialog")?.textContent.includes("原操作结果未确认")', 'committed task response lost')
        await a.command('Page.reload')
        await select_team(a)
        await condition(a, '[...document.querySelectorAll(".room-list button")].some(el => el.textContent.includes("UI smoke room"))', 'recovered task room')
        await a.evaluate('[...document.querySelectorAll(".room-list button")].find(el => el.textContent.includes("UI smoke room")).click()')
        await click(a, '任务与投票')
        await condition(a, 'document.querySelector(".collaboration-dialog")?.textContent.includes("创建任务：UI retry-safe task")', 'durable intent recovered after reload')
        await click(a, '重试原写入')
        await condition(a, 'document.querySelector(".task-list")?.children.length === 1 && !document.querySelector("section[aria-label=未确认的原操作]")', 'task retry did not duplicate')
        await a.evaluate('''(() => {
          const select = document.querySelector('.task-list select'); select.value = 'done';
          select.dispatchEvent(new Event('change', {bubbles:true}));
        })()''')
        await condition(a, 'document.querySelector(".task-list select")?.value === "done"', 'task status confirmed')
        await click(a, '定位任务来源')
        await condition(a, 'document.querySelector(".located-message") && !document.querySelector("[role=dialog]")', 'task source reauthorized')
        await click(a, '任务与投票')
        await click(a, '提取行动项预览')
        await condition(a, 'document.querySelector("textarea[id^=confirmed-titles-]")', 'real action item preview')
        await condition(a, 'document.querySelector(".task-list")?.children.length === 1', 'preview alone created no task')
        await input_value(a, 'textarea[id^="confirmed-titles-"]', 'UI reviewed first\nUI reviewed second')
        await lose_committed_write_response(a, '/tasks/batch')
        await click(a, '确认并创建任务')
        await condition(a, 'window.__lostWriteStatus === 200 && document.querySelector("section[aria-label=未确认的原操作]")', 'committed reviewed batch response lost')
        await click(a, '重试原写入')
        await condition(a, 'document.querySelector(".task-list")?.children.length === 3 && !document.querySelector("section[aria-label=未确认的原操作]")', 'batch replay retained exactly two reviewed tasks')
        await input_value(a, 'input[aria-label="新投票问题"]', 'UI multi-choice poll')
        await input_value(a, 'textarea[id^="poll-options-"]', 'First option\nSecond option')
        await a.evaluate('[...document.querySelectorAll(".collaboration-form input[type=checkbox]")].forEach(el => el.click())')
        await click(a, '创建投票')
        await condition(a, 'document.querySelector(".poll-list")?.textContent.includes("UI multi-choice poll")', 'real poll created')
        await click(a, '查看投票')
        await condition(a, 'document.querySelector(".poll-ballot")?.textContent.includes("匿名投票")', 'creator tally loaded')
        await select_team(b)
        await condition(b, '[...document.querySelectorAll(".room-list button")].some(el => el.textContent.includes("UI smoke room"))', 'mobile collaboration room')
        await b.evaluate('[...document.querySelectorAll(".room-list button")].find(el => el.textContent.includes("UI smoke room")).click()')
        await click(b, '任务与投票')
        await condition(b, 'document.querySelector(".task-list")?.children.length === 3 && document.querySelector(".poll-list")', 'other member sees durable tasks and poll')
        await click(b, '查看投票')
        await condition(b, 'document.querySelectorAll(".poll-ballot input").length === 2', 'mobile multi-choice ballot')
        await b.evaluate('document.querySelector(".poll-ballot input").click()')
        await click(b, '提交投票')
        await condition(a, 'document.querySelector(".poll-ballot")?.textContent.includes("总选择数 1")', 'cross-user realtime tally')
        await condition(b, '!document.querySelector("section[aria-label=未确认的原操作]") && document.querySelector(".poll-ballot fieldset")?.disabled === false && document.querySelector(".poll-ballot input")?.disabled', 'existing multi-choice is marked and cannot be retracted')
        await b.evaluate('document.querySelectorAll(".poll-ballot input")[1].click()')
        await lose_committed_write_response(b, '/vote')
        await click(b, '提交投票')
        await condition(b, 'window.__lostWriteStatus === 200 && document.querySelector("section[aria-label=未确认的原操作]")', 'committed incremental ballot response lost')
        await click(b, '重试原写入')
        await condition(a, 'document.querySelector(".poll-ballot")?.textContent.includes("总选择数 2")', 'incremental ballot replay did not duplicate votes')
        await click(a, '关闭投票')
        await condition(b, 'document.querySelector(".poll-ballot")?.textContent.includes("已关闭") && document.querySelector(".poll-ballot fieldset")?.disabled', 'remote closed ballot rejects further UI voting')
        # Single-choice revoting replaces its prior choice, unlike multi-choice.
        await input_value(a, 'input[aria-label="新投票问题"]', 'UI single-choice poll')
        await input_value(a, 'textarea[id^="poll-options-"]', 'Single first\nSingle second')
        await a.evaluate('document.querySelector(".collaboration-form input[type=checkbox]").click()')
        await click(a, '创建投票')
        await condition(a, 'document.querySelector(".poll-list")?.children.length === 2', 'single-choice poll created')
        await click(a, '查看投票')
        await condition(a, 'document.querySelector(".poll-ballot h4")?.textContent === "UI single-choice poll"', 'creator single-choice tally')
        await condition(b, 'document.querySelector(".poll-list")?.children.length === 2', 'new poll delivered to member')
        await click(b, '查看投票')
        await condition(b, 'document.querySelector(".poll-ballot input")?.type === "radio"', 'member single-choice ballot')
        await b.evaluate('document.querySelector(".poll-ballot input").click()')
        await click(b, '提交投票')
        await condition(b, '!document.querySelector("section[aria-label=未确认的原操作]") && document.querySelector(".poll-ballot fieldset")?.disabled === false && document.querySelector(".poll-ballot input")?.checked', 'first single choice confirmed')
        await b.evaluate('document.querySelectorAll(".poll-ballot input")[1].click()')
        await click(b, '提交投票')
        await condition(a, 'document.querySelectorAll(".poll-ballot .poll-option")[0]?.lastElementChild.textContent === "0 票" && document.querySelectorAll(".poll-ballot .poll-option")[1]?.lastElementChild.textContent === "1 票"', 'single-choice revote replaces rather than appends')
        await close_dialog(a)
        await close_dialog(b)
        # A notification crosses tenant UI scopes only after authorized context + fresh location.
        await a.evaluate('''(() => { const select = document.querySelector('select[aria-label=切换工作区]'); select.value = '00000000000000000000000000'; select.dispatchEvent(new Event('change', {bubbles:true})); })()''')
        await condition(a, '[...document.querySelectorAll(".room-list button")].some(el => el.querySelector("small")?.textContent === "direct")', 'default DM appears for its other member')
        await a.evaluate('[...document.querySelectorAll(".room-list button")].find(el => el.querySelector("small")?.textContent === "direct").click()')
        await condition(a, 'document.querySelector(".message-scroll").textContent.includes("DM from mobile")', 'DM root authorized')
        dm_root = await a.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el => el.textContent.includes("DM from mobile")).dataset.messageId')
        await a.evaluate(query(f'button[aria-label="查看线程 {dm_root}"]') + '.click()')
        await condition(a, 'document.querySelector(".thread-composer textarea") && !document.querySelector(".thread-dialog").textContent.includes("正在读取线程")', 'DM thread ready')
        await input_value(a, '.thread-composer textarea', f'Cross workspace thread reply {nonce}')
        await a.evaluate('document.querySelector("form.thread-composer").requestSubmit()')
        await condition(a, f'document.querySelector(".thread-replies").textContent.includes({json.dumps("Cross workspace thread reply " + nonce)})', 'DM thread committed')
        await close_dialog(a)
        await b.evaluate(query('button[aria-label="通知收件箱"]') + '.click()')
        await condition(b, 'document.querySelector(".notification-list li")?.textContent.includes("回复")', 'other tenant reply inbox entry')
        await click(b, '打开原消息', 'document.querySelector(".notification-list li")')
        await condition(b, f'document.querySelector(".located-message")?.textContent.includes({json.dumps("Cross workspace thread reply " + nonce)}) && document.querySelector("select[aria-label=切换工作区]").value === "00000000000000000000000000" && !document.querySelector("[role=dialog]")', 'notification reauthorized cross-workspace source')
        # Full profile replacement/null clears and separate relative-expiry status mutation.
        await click(a, '个人资料')
        await condition(a, 'document.querySelector("input[aria-label=个人昵称]")', 'canonical self profile')
        await input_value(a, 'input[aria-label="个人昵称"]', 'UI-Alice-profile')
        await click(a, '保存昵称与头像')
        await condition(a, 'document.querySelector("input[aria-label=个人昵称]")?.value === "UI-Alice-profile" && document.querySelector(".profile-fields")?.disabled === false', 'profile identity updated in current app')
        await input_value(a, 'input[aria-label="资料职位"]', 'UI profile engineer')
        await click(a, '保存全部资料字段')
        await condition(a, 'document.querySelector("input[aria-label=资料职位]")?.value === "UI profile engineer" && document.querySelector(".profile-fields")?.disabled === false', 'full profile fields persisted')
        await input_value(a, 'input[aria-label="资料状态文字"]', 'UI away')
        await input_value(a, 'input[aria-label="状态有效期"]', '60')
        await click(a, '保存状态与有效期')
        await condition(a, 'document.querySelector("input[aria-label=资料状态文字]")?.value === "UI away" && document.querySelector("input[aria-label=资料职位]")?.value === "UI profile engineer" && document.querySelector(".profile-fields")?.disabled === false', 'status preserves other profile fields')
        await close_dialog(a)
        # Actual TOTP enrollment/verification and one-time recovery-code display.
        await click(a, '个人安全')
        await condition(a, '[...document.querySelectorAll("button")].some(el => el.textContent.trim() === "生成认证器密钥" && !el.disabled)', '2FA status')
        await click(a, '生成认证器密钥')
        await condition(a, 'document.querySelector("[data-testid=totp-secret]")', 'TOTP enrollment')
        secret = await a.evaluate('document.querySelector("[data-testid=totp-secret]").textContent')
        await input_value(a, 'input[aria-label="认证器验证码"]', totp(secret))
        await click(a, '验证并启用')
        await condition(a, 'document.querySelector("[role=dialog]").textContent.includes("两步验证已启用")', 'real TOTP activation')
        await input_value(a, 'input[aria-label="认证器验证码"]', totp(secret))
        await click(a, '生成恢复码')
        await condition(a, 'document.querySelectorAll(".recovery-codes li").length === 8', 'one-time recovery codes')
        await close_dialog(a)
        await condition(a, '!document.querySelector(".recovery-codes") && !document.querySelector("[data-testid=totp-secret]")', 'sensitive enrollment UI cleared')
        # Remove the teammate at the end; visible background authorization rechecks
        # must clear cached tenant data/drafts even when native confirm returns false.
        for page in (a, b):
            await page.evaluate('{ const el = document.querySelector("select[aria-label=切换工作区]"); el.value = ' + json.dumps(team_id) + '; el.dispatchEvent(new Event("change", {bubbles:true})); }')
            await condition(page, 'document.querySelector("select[aria-label=切换工作区]").value === ' + json.dumps(team_id) + ' && document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'tenant restored before removal')
        await input_value(b, '.composer textarea', 'revoked workspace draft')
        await b.evaluate('window.confirm = () => false')
        await click(a, '工作区与成员')
        await click(a, '成员角色与移除')
        await condition(a, 'document.querySelector(".member-list")?.textContent.includes("UI-Bob")', 'target member current role loaded')
        await click(a, '移除工作区成员', '[...document.querySelectorAll(".member-list li")].find(el => el.textContent.includes("UI-Bob"))')
        await condition(a, '!document.querySelector(".member-list")?.textContent.includes("UI-Bob") && document.querySelector(".member-panel")?.textContent.includes("服务器已确认成员变更")', 'membership and room edges removed')
        await close_dialog(a)
        await condition(b, 'document.querySelector("select[aria-label=切换工作区]").value !== ' + json.dumps(team_id) + ' && !document.querySelector(".room-list")?.textContent.includes("UI smoke room") && !document.querySelector(".composer textarea")?.value.includes("revoked workspace draft")', 'revoked tenant cache and draft forcibly cleared', timeout=25)
        bounds = await b.evaluate('({width:innerWidth, content:document.documentElement.scrollWidth})')
        if bounds['content'] > bounds['width'] + 1:
            raise RuntimeError('mobile page has horizontal overflow')
        for page in pages:
            failures = [event for event in page.events if event.get('method') == 'Runtime.exceptionThrown']
            if failures:
                raise RuntimeError('browser reported unhandled runtime exceptions')
        print(json.dumps({'passed': ['UI registration', 'workspace creation', 'invitation acceptance',
            'directory room grant', 'desktop/mobile realtime', 'room-scoped attachment upload/send/download',
            'explicit business read', 'default-workspace directory DM', 'real TOTP', 'one-time recovery display',
            'real FTS/source location', 'no-provider summary/question flow', 'backward history paging', 'IME Enter guard',
            'thread follow/notification level/reliable reply/whole-thread read', 'recipient-private notification read/cross-workspace authorized location',
            'workspace/room preference restore', 'profile identity/core fields/status expiry',
            'bounded invitation listing/unused-link revocation/plaintext clearing/rejected redemption',
            'current member roles/last-owner protection/admin limits/self-demotion/member removal/forced tenant cleanup',
            'owner/admin audit filters/filtered CSV download/demotion read-export denial/private-data cleanup',
            'incoming webhook creation/post/revocation/committed-response replay/credential clearing/outgoing SSRF rejection/member-admin UI and HTTP denial boundary',
            *(['isolated DB DLQ fixture/admin metadata/requeue committed-response replay/one atomic audit'] if fixture_delivery else []),
            'task committed-response loss/reload/retry', 'task status/source location',
            'action item preview/edited confirmation/batch replay', 'poll realtime/own choices/multi-choice incremental replay/single-choice replacement/close'],
            'environment': 'localhost/disposable', 'production_acceptance': False}, ensure_ascii=False))
    finally:
        for page in pages:
            with contextlib.suppress(Exception):
                await page.close()
        for process in reversed(processes):
            stop(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--isolated', action='store_true')
    parser.add_argument('--base-url')
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    args = parser.parse_args()
    if not args.isolated and not args.base_url:
        parser.error('use --isolated or an authorized disposable --base-url')
    with tempfile.TemporaryDirectory(prefix='aero-im-ui-smoke-') as temp:
        directory = Path(temp)
        with isolated_backend(directory) if args.isolated else contextlib.nullcontext(args.base_url) as base:
            asyncio.run(exercise(base, directory, args.chrome))


if __name__ == '__main__':
    main()
