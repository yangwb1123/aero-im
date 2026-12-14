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
from pathlib import Path
import secrets
import struct
import subprocess
import tempfile
import time
import uuid

from sfu_browser_smoke import create_page, wait_for_devtools_port
from im_ui_backend import CallGateways, isolated_backend, run, stop
from im_ui_controls import query, condition, open_navigation, close_navigation, press_key, click, click_when_available, input_value, register, select_team, lose_committed_write_response, close_dialog
from im_ui_controls import initialize_cache_if_lost
from im_connection_smoke import observe_transport, exercise_connection, pause_transport, resume_transport
from im_membership_epoch_browser import exercise_membership_epochs, select_room as select_visible_room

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


def observe_message_receipt(directory: Path, actor: str, client: str, room: str):
    key = uuid.UUID(client)
    value = fixture_sql(directory, f"SELECT m.id FROM message_send_keys k JOIN messages m ON m.id=k.message_id WHERE k.sender_id='{ulid_uuid(actor)}' AND k.client_message_id='{key}' AND m.room_id='{ulid_uuid(room)}'")
    if not value:
        return None
    # UUID-backed MessageIds use the same canonical ULID encoding as the API.
    integer = uuid.UUID(value).int
    alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    result = ''
    for _ in range(26):
        result = alphabet[integer & 31] + result
        integer >>= 5
    return result


def observe_delivery_cursor(directory: Path, actor: str, room: str, session_id: str | None = None, cache_id: str | None = None):
    if cache_id is not None and session_id is None:
        raise RuntimeError('cache observation requires a server-confirmed session')
    table = 'cache_delivery_cursors' if cache_id is not None else ('session_delivery_cursors' if session_id is not None else 'delivery_cursors')
    session_filter = f" AND session_id='{ulid_uuid(session_id)}'" if session_id is not None else ''
    cache_filter = f" AND cache_id='{uuid.UUID(cache_id)}'" if cache_id is not None else ''
    value = fixture_sql(directory, f"SELECT last_delivery_ordinal FROM {table} WHERE participant_id='{ulid_uuid(actor)}' AND room_id='{ulid_uuid(room)}'{session_filter}{cache_filter}")
    return int(value) if value else None


async def verify_notification_projection(directory: Path, reader, text: str, suppressed: bool):
    await condition(reader, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(text) + ')', 'preferences never hide the actual room message')
    message = await reader.evaluate('[...document.querySelectorAll(".message-scroll .message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(text) + ')).dataset.messageId')
    recipient = await reader.evaluate('localStorage.getItem("aero_pid")')
    for _ in range(80):
        complete = fixture_sql(directory, f"SELECT completed_at IS NOT NULL FROM message_side_effect_jobs WHERE message_id='{ulid_uuid(message)}' AND kind='notifications' ORDER BY mutation_version DESC LIMIT 1")
        if complete == 't':
            break
        await asyncio.sleep(.1)
    else:
        raise RuntimeError('notification side effect did not complete; absence is not suppression proof')
    count = fixture_sql(directory, f"SELECT count(*) FROM notifications WHERE message_id='{ulid_uuid(message)}' AND participant_id='{ulid_uuid(recipient)}'")
    if count != ('0' if suppressed else '1'):
        raise RuntimeError(f'notification projection mismatch: expected suppressed={suppressed}, rows={count}')


def report_scenario(evidence, pages):
    if any(event.get('method') == 'Runtime.exceptionThrown' for page in pages for event in page.events):
        raise RuntimeError('browser reported unhandled runtime exceptions')
    print(json.dumps(evidence, ensure_ascii=False))


async def exercise(base: str, directory: Path, chrome: str, *, membership_epochs_only: bool = False,
                   channel_discovery_only: bool = False, agent_mention_only: bool = False,
                   loaded_history_only: bool = False, collaboration_history_only: bool = False, call_report_only: bool = False,
                   saved_search_only: bool = False, workspace_search_only: bool = False,
                   call_gateways: CallGateways | None = None, group_call_only: bool = False,
                   group_crash: str | None = None):
    direct_call_only = call_gateways is not None and not group_call_only and group_crash is None
    processes = []
    pages = []
    nonce = secrets.token_hex(5)
    try:
        for index in range(3 if direct_call_only else 2):
            profile = directory / f'chrome-{index}'
            profile.mkdir()
            with (directory / f'chrome-{index}.log').open('wb') as log:
                media_options = ['--use-fake-device-for-media-stream',
                                 '--disable-features=WebRtcHideLocalIpsWithMdns'] if call_gateways else []
                process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu',
                    '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
                    '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*',
                    *media_options, f'--user-data-dir={profile}', 'about:blank'], stdout=subprocess.DEVNULL,
                    stderr=log, start_new_session=True)
            processes.append(process)
            try:
                port = await wait_for_devtools_port(profile, process, 15)
            except Exception as reason:
                # Startup is before login: preserve bounded diagnostics rather
                # than deleting the only evidence with the disposable profile.
                diagnostics = (directory / f'chrome-{index}.log').read_text(errors='replace')[-4000:]
                raise RuntimeError(f'isolated Chrome {index} startup failed: {diagnostics}') from reason
            origin = call_gateways.callee if call_gateways and index > 0 else base
            pages.append(await create_page(port, origin + '/', 15))
        a, b = pages[:2]
        for page in pages:
            # Automation accepts the explicit native confirmation; preserve this across fixture reloads.
            await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.confirm = () => true'})
            await page.evaluate('window.confirm = () => true')
            await observe_transport(page)
        await b.command('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 844, 'deviceScaleFactor': 1, 'mobile': True})
        await register(a, 'UI-Alice', nonce)
        await register(b, 'UI-Bob', nonce)
        # Real responsive navigation, with one permanently owned workspace panel.
        await condition(b, 'document.querySelector("[data-navigation-panel]")?.hidden', 'mobile navigation initially closed')
        await b.command('Page.bringToFront')
        await b.evaluate('''(() => {
          window.__persistentNavigation=document.querySelector('[data-navigation-panel]');
          window.__persistentWorkspaceSelect=document.querySelector('select[aria-label=切换工作区]');
          window.__navigationTrigger=document.querySelector('.mobile-navigation-trigger');
          window.__navigationTrigger.focus();
        })()''')
        await condition(b, 'document.hasFocus() && document.activeElement === window.__navigationTrigger && window.__navigationTrigger.getClientRects().length',
                        'mobile navigation opener has real keyboard focus')
        await press_key(b, 'Enter')
        await condition(b, 'document.querySelector("[data-navigation-panel]")?.contains(document.activeElement) && document.querySelector("main").inert && document.querySelector(".topbar").inert && document.body.style.overflow === "hidden"', 'native navigation Enter opens focus/scroll/inert boundary')
        await b.evaluate('''(() => {const panel=window.__persistentNavigation;[...panel.querySelectorAll('button:not(:disabled),select:not(:disabled),input:not(:disabled)')].at(-1).focus();})()''')
        await press_key(b, 'Tab')
        await condition(b, 'document.activeElement?.hasAttribute("data-navigation-close")', 'navigation native Tab wraps within surface')
        await condition(b, 'document.querySelector("select[aria-label=切换工作区]")?.value', 'workspace resolved before validation')
        await b.evaluate('window.__persistentNavigation.querySelector("button[aria-label=新建房间]").click()')
        await input_value(b, '.new-room-form input', '界' * 43)
        await b.evaluate('document.querySelector(".new-room-form").requestSubmit()')
        await condition(b, 'window.__persistentNavigation.querySelector("[role=alert]")?.textContent.includes("128 UTF-8") && document.querySelector("main").inert', 'creation validation is visible inside navigation, not inert background')
        await b.evaluate('window.__persistentNavigation.querySelector("button[aria-label=新建房间]").click()')
        await b.command('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 480, 'deviceScaleFactor': 1, 'mobile': True})
        await condition(b, 'window.__persistentNavigation.getBoundingClientRect().bottom <= innerHeight + 1 && !window.__persistentNavigation.hidden', 'dynamic viewport bounds navigation without dropping owner')
        await b.command('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 844, 'deviceScaleFactor': 1, 'mobile': True})
        await press_key(b, 'Escape')
        await condition(b, 'window.__persistentNavigation.hidden && document.activeElement === window.__navigationTrigger && !document.querySelector("main").inert && document.body.style.overflow !== "hidden"', 'navigation Escape restores opener and background')
        await open_navigation(b)
        await click(b, '工作区与成员')
        await condition(b, 'document.querySelector(".workspace-dialog")?.contains(document.activeElement) && window.__persistentNavigation.inert', 'child management dialog owns focus over suspended navigation')
        await press_key(b, 'Escape')
        await condition(b, '!document.querySelector(".workspace-dialog") && !window.__persistentNavigation.hidden && !window.__persistentNavigation.inert && document.activeElement?.textContent.trim() === "工作区与成员"', 'child Escape resumes navigation without closing it')
        await press_key(b, 'Escape')
        await condition(b, 'window.__persistentNavigation.hidden && document.activeElement === window.__navigationTrigger', 'second Escape dismisses resumed navigation')
        await b.command('Emulation.setDeviceMetricsOverride', {'width': 1100, 'height': 844, 'deviceScaleFactor': 1, 'mobile': False})
        await condition(b, '!window.__persistentNavigation.hidden && !window.__persistentNavigation.hasAttribute("role") && document.body.style.overflow !== "hidden"', 'desktop breakpoint releases modal behavior')
        await b.command('Emulation.setDeviceMetricsOverride', {'width': 390, 'height': 844, 'deviceScaleFactor': 1, 'mobile': True})
        await condition(b, 'window.__persistentNavigation.hidden && window.__persistentNavigation === document.querySelector("[data-navigation-panel]") && window.__persistentWorkspaceSelect === document.querySelector("select[aria-label=切换工作区]") && document.querySelectorAll(".workspace-controls").length === 1', 'breakpoints keep one workspace controller and original select')
        bounds = await b.evaluate('({width:innerWidth, content:document.documentElement.scrollWidth})')
        if bounds['content'] > bounds['width'] + 1:
            raise RuntimeError('mobile conversation has horizontal overflow without any modal')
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
        if channel_discovery_only or agent_mention_only:
            await a.evaluate('''(() => {
              const kind = document.querySelector('select[aria-label="新房间类型"]');
              kind.value = 'channel';
              kind.dispatchEvent(new Event('change', {bubbles:true}));
            })()''')
        await a.evaluate('document.querySelector(".new-room-form").requestSubmit()')
        await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'created room selected')
        if workspace_search_only:
            from im_workspace_search_browser import exercise_workspace_search

            report_scenario(await exercise_workspace_search(a, directory, team_id, nonce), pages)
            return
        if agent_mention_only:
            from im_agent_mention_browser import exercise_agent_mention

            report_scenario(await exercise_agent_mention(a, directory, team_id), pages)
            return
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
        if direct_call_only:
            from im_direct_call_browser import exercise_direct_call

            report_scenario(await exercise_direct_call(a, b, pages[2], directory, call_gateways), pages)
            return
        if channel_discovery_only:
            from im_channel_discovery_browser import exercise_channel_discovery

            report_scenario(await exercise_channel_discovery(a, b), pages)
            return
        await click(a, '工作区与成员')
        await condition(a, query('button[aria-label="添加 UI-Bob 至当前房间"]'), 'directory shows colleague')
        # Confirmation dialogs are handled by disabling just native confirm in this automation profile.
        await a.evaluate('window.confirm = () => true')
        await a.evaluate(query('button[aria-label="添加 UI-Bob 至当前房间"]') + '.click()')
        await condition(a, 'document.querySelector("[role=dialog]")?.textContent.includes("已将 UI-Bob 添加至当前房间")', 'membership committed')
        await close_dialog(a)
        if call_report_only:
            from im_call_report_browser import exercise_call_report

            report_scenario(await exercise_call_report(a, b, directory, team_id), pages)
            return
        if saved_search_only:
            from im_saved_search_browser import exercise_saved_search

            report_scenario(await exercise_saved_search(a, b, directory), pages)
            return
        if group_call_only:
            from im_group_call_browser import exercise_group_call

            report_scenario(await exercise_group_call(a, b, directory, team_id, call_gateways), pages)
            return
        if group_crash is not None:
            from im_group_call_browser import exercise_group_crash

            report_scenario(await exercise_group_crash(a, b, directory, call_gateways, group_crash == 'with-survivor'), pages)
            return
        if loaded_history_only:
            from im_loaded_history_browser import exercise_loaded_history

            report_scenario(await exercise_loaded_history(a, b, directory, team_id), pages)
            return
        if collaboration_history_only:
            from im_collaboration_history_browser import exercise_collaboration_history

            report_scenario(await exercise_collaboration_history(a, b, directory, team_id), pages)
            return
        if membership_epochs_only:
            report_scenario(await exercise_membership_epochs(a, b, nonce, directory, team_id), pages)
            return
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
        await condition(b, 'document.querySelector("[data-navigation-panel]").hidden && !document.querySelector("main").inert', 'accepted room selection closes navigation and releases conversation')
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
        # Native sender control opens the minimal card via keyboard, traps Tab,
        # and returns focus on Escape; no full identity/email/avatar fetch.
        await b.command('Page.bringToFront')
        await b.evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
        await b.evaluate('''(() => {window.__identityTrigger=[...document.querySelectorAll('.message-row[data-message-id]')].find(el=>el.textContent.includes('Hello from UI')).querySelector('.participant-details-trigger');window.__identityTrigger.focus();})()''')
        await condition(b, 'window.__identityTrigger?.isConnected && document.activeElement===window.__identityTrigger', 'native identity sender control focused')
        await press_key(b, 'Enter')
        await condition(b, 'document.querySelector(".participant-card-data")?.textContent.includes("UI-Alice") && document.querySelector(".participant-card-data")?.textContent.includes("尚未保存资料")', 'minimal live sender identity with no saved profile')
        await condition(b, 'document.querySelector(".participant-card-dialog")?.contains(document.activeElement)', 'identity modal takes keyboard focus')
        for _ in range(3):
            await press_key(b, 'Tab')
            await condition(b, 'document.querySelector(".participant-card-dialog")?.contains(document.activeElement)', 'identity modal bounds Tab traversal')
        await press_key(b, 'Escape')
        await condition(b, '!document.querySelector(".participant-card-dialog") && document.activeElement === window.__identityTrigger', 'identity Escape clears metadata and restores sender focus')
        await click(b, '工作区与成员')
        await condition(b, '[...document.querySelectorAll(".directory-list .participant-details-trigger")].some(el=>el.textContent.trim()==="UI-Alice")', 'directory identity source')
        await b.evaluate('[...document.querySelectorAll(".directory-list .participant-details-trigger")].find(el=>el.textContent.trim()==="UI-Alice").click()')
        await condition(b, 'document.querySelector(".participant-card-data")?.textContent.includes("UI-Alice") && !document.querySelector(".workspace-dialog")', 'directory uses the same card without stacked management dialog')
        await close_dialog(b, keep_navigation=True)
        await condition(b, 'document.activeElement?.textContent.trim()==="工作区与成员"', 'directory card returns focus to surviving management trigger')
        await close_navigation(b)
        connection_verified = await exercise_connection(a, b, nonce, receipt_message=(
            lambda actor, client, room: observe_message_receipt(directory, actor, client, room)
        ) if (directory / 'pg-container.txt').is_file() else None, server_cursor=(
            lambda actor, room, session, cache: observe_delivery_cursor(directory, actor, room, session, cache)
        ) if (directory / 'pg-container.txt').is_file() else None)
        epoch_verified = await exercise_membership_epochs(a, b, nonce, directory, team_id) if (directory / 'pg-container.txt').is_file() else None
        # New preferences use real UI/HTTP. SQL only OBSERVES the completed
        # durable notification job and recipient projection in THIS isolated DB.
        preferences_verified = (directory / 'pg-container.txt').is_file()
        if preferences_verified:
            async def mention(label: str, suppressed: bool):
                text = f'@everyone UI preference {label} {nonce}'
                await input_value(a, '.composer textarea', text)
                await a.evaluate('document.querySelector("form.composer").requestSubmit()')
                await verify_notification_projection(directory, b, text, suppressed)
            await click(b, '房间通知')
            await condition(b, 'document.querySelector(".room-notification-dialog .notification-saved-state")', 'caller room settings ready')
            await b.evaluate('''(() => {const el=document.querySelector('select[aria-label="房间通知级别"]');el.value='none';el.dispatchEvent(new Event('change',{bubbles:true}));})()''')
            await click(b, '保存房间通知级别')
            await condition(b, 'document.querySelector(".room-notification-dialog .notification-saved-state")?.textContent.includes("保存级别：none")', 'room none really saved')
            await close_dialog(b); await mention('room-none', True)
            await click(b, '房间通知')
            await condition(b, 'document.querySelector(".room-notification-dialog .notification-saved-state")', 'recheck room settings')
            await b.evaluate('''(() => {const el=document.querySelector('select[aria-label="房间通知级别"]');el.value='all';el.dispatchEvent(new Event('change',{bubbles:true}));})()''')
            await click(b, '保存房间通知级别')
            await condition(b, 'document.querySelector(".room-notification-dialog .notification-saved-state")?.textContent.includes("保存级别：all")', 'room all restored')
            await condition(b, '[...document.querySelectorAll(".room-notification-dialog button")].some(el=>el.textContent.trim()==="静音当前房间" && !el.matches(":disabled"))', 'independent room mute writable')
            await click(b, '静音当前房间')
            await condition(b, 'document.querySelector(".room-notification-dialog .notification-saved-state")?.textContent.includes("已静音")', 'independent mute saved')
            await close_dialog(b); await mention('room-muted-all', True)
            await click(b, '房间通知'); await condition(b, '[...document.querySelectorAll(".room-notification-dialog button")].some(el=>el.textContent.trim()==="取消房间静音" && !el.matches(":disabled"))', 'room unmute ready')
            await click(b, '取消房间静音'); await condition(b, 'document.querySelector(".room-notification-dialog .notification-saved-state")?.textContent.includes("未静音")', 'room unmuted')
            await close_dialog(b)
            await click(b, '工作区通知'); await condition(b, 'document.querySelector(".workspace-notification-dialog .notification-saved-state")?.textContent.includes("未静音")', 'caller-private workspace mute ready')
            await lose_committed_write_response(b, '/mute'); await click(b, '静音当前工作区')
            await condition(b, 'window.__lostWriteStatus===200 && document.querySelector(".workspace-notification-dialog")?.textContent.includes("服务器结果未确认")', 'workspace mute committed response loss')
            await click(b, '刷新工作区静音核对'); await condition(b, 'document.querySelector(".workspace-notification-dialog .notification-saved-state")?.textContent.includes("已静音")', 'workspace mute fresh status')
            await click(b, '重试原工作区静音'); await condition(b, 'document.querySelector(".workspace-notification-dialog")?.textContent.includes("服务器已确认通知设置") && !document.querySelector(".workspace-notification-dialog")?.textContent.includes("原操作结果未确认")', 'workspace mute retries original true rather than toggling current state')
            await close_dialog(b); await mention('workspace-muted', True)
            await click(a, '工作区通知'); await condition(a, 'document.querySelector(".workspace-notification-dialog .notification-saved-state")?.textContent.includes("未静音")', 'workspace mute does not disclose or affect another caller'); await close_dialog(a)
            await click(b, '工作区通知'); await condition(b, '[...document.querySelectorAll(".workspace-notification-dialog button")].some(el=>el.textContent.trim()==="取消工作区静音" && !el.disabled)', 'workspace unmute ready')
            await click(b, '取消工作区静音'); await condition(b, 'document.querySelector(".workspace-notification-dialog .notification-saved-state")?.textContent.includes("未静音")', 'workspace mute cleared independently')
            await close_dialog(b); await mention('workspace-unmuted', False)
            await click(b, '通知偏好'); await condition(b, 'document.querySelector(".notification-preferences-dialog .notification-saved-state")', 'private account preferences')
            await b.evaluate('document.querySelector(`input[aria-label="启用每日免打扰"]`).click();document.querySelector(`input[aria-label="全天每日免打扰"]`).click()')
            await click(b, '保存每日免打扰')
            await condition(b, 'document.querySelector(".notification-preferences-dialog .notification-saved-state")?.textContent.includes("00:00–24:00")', 'full-day DND 1440 endpoint supported')
            await close_dialog(b); await mention('daily-dnd', True)
            await click(a, '通知偏好'); await condition(a, 'document.querySelector(".notification-preferences-dialog .notification-saved-state")?.textContent.includes("每日免打扰未配置")', 'DND is caller-private not another participant setting'); await close_dialog(a)
            await click(b, '通知偏好'); await condition(b, '[...document.querySelectorAll(".notification-preferences-dialog button")].some(el=>el.textContent.trim()==="关闭每日免打扰" && !el.matches(":disabled"))', 'DND clear ready')
            await click(b, '关闭每日免打扰'); await condition(b, 'document.querySelector(".notification-preferences-dialog .notification-saved-state")?.textContent.includes("每日免打扰未配置")', 'daily DND cleared independently')
            await condition(b, '[...document.querySelectorAll(".notification-preferences-dialog button")].some(el=>el.textContent.trim()==="暂停消息通知" && !el.matches(":disabled"))', 'snooze control ready')
            await lose_committed_write_response(b, '/notifications/snooze', 'PUT'); await click(b, '暂停消息通知')
            await condition(b, 'window.__lostWriteStatus===200 && document.querySelector(".notification-preferences-dialog")?.textContent.includes("服务器结果未确认")', 'committed snooze response lost')
            until = await b.evaluate('fetch("/api/notifications/prefs/dnd",{headers:{Authorization:`Bearer ${localStorage.getItem("aero_token")}`}}).then(value=>value.json()).then(value=>value.snooze_until)')
            await click(b, '刷新通知偏好核对'); await condition(b, '!document.querySelector(".notification-preferences-dialog")?.textContent.includes("重新读取本人")', 'snooze refresh completed')
            await click(b, '重试原通知偏好'); await condition(b, 'document.querySelector(".notification-preferences-dialog")?.textContent.includes("服务器已确认通知设置")', 'fixed absolute snooze replay confirmed')
            after_until = await b.evaluate('fetch("/api/notifications/prefs/dnd",{headers:{Authorization:`Bearer ${localStorage.getItem("aero_token")}`}}).then(value=>value.json()).then(value=>value.snooze_until)')
            if until != after_until:
                raise RuntimeError('snooze replay changed its original absolute expiry')
            await close_dialog(b); await mention('snoozed', True)
            await click(b, '通知偏好'); await condition(b, '[...document.querySelectorAll(".notification-preferences-dialog button")].some(el=>el.textContent.trim()==="结束一次性暂停" && !el.matches(":disabled"))', 'snooze clear ready')
            await click(b, '结束一次性暂停'); await condition(b, 'document.querySelector(".notification-preferences-dialog .notification-saved-state")?.textContent.includes("一次性暂停：未配置")', 'snooze cleared independently')
            bounds = await b.evaluate('({width:innerWidth,content:document.documentElement.scrollWidth})')
            if bounds['content'] > bounds['width']+1:
                raise RuntimeError('mobile notification preferences overflow')
            await close_dialog(b); await mention('restored-all', False)
        # Direct-reply threads share the production reliable WebSocket sender.
        root_id = await b.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el => el.textContent.includes("Hello from UI")).dataset.messageId')
        await b.evaluate(query(f'button[aria-label="查看线程 {root_id}"]') + '.click()')
        await condition(b, 'document.querySelector(".thread-composer textarea") && !document.querySelector(".thread-dialog")?.textContent.includes("正在读取线程")', 'authorized thread root')
        await click(b, '关注线程')
        await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el => el.textContent.trim() === "取消关注线程" && !el.disabled)', 'thread follow persisted')
        if preferences_verified:
            await click(b, '静音此线程')
            await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el=>el.textContent.trim()==="取消线程静音" && !el.disabled)', 'private thread mute confirmed without unfollowing')
            await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el=>el.textContent.trim()==="取消关注线程")', 'mute preserves follow')
            await a.evaluate(query(f'button[aria-label="查看线程 {root_id}"]')+'.click()')
            await condition(a, '[...document.querySelectorAll(".thread-dialog button")].some(el=>el.textContent.trim()==="静音此线程" && !el.disabled)', 'peer does not read another participant mute state')
            thread_text = f'@everyone UI muted thread reply {nonce}'
            await input_value(a, '.thread-composer textarea', thread_text); await a.evaluate('document.querySelector("form.thread-composer").requestSubmit()')
            await condition(b, 'document.querySelector(".thread-replies")?.textContent.includes('+json.dumps(thread_text)+')', 'muted thread still receives reply frames')
            await verify_notification_projection(directory,b,thread_text,True)
            await close_dialog(a); await click(b, '取消线程静音')
            await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el=>el.textContent.trim()==="静音此线程" && !el.disabled)', 'thread mute removed independently')
        await b.evaluate('''(() => { const select = document.querySelector('select[aria-label="线程通知级别"]'); select.value = 'mentions'; select.dispatchEvent(new Event('change', {bubbles:true})); })()''')
        await click(b, '保存线程通知')
        await condition(b, '[...document.querySelectorAll(".thread-dialog button")].some(el => el.textContent.trim() === "保存线程通知" && el.disabled)', 'thread notification level confirmed')
        await input_value(b, '.thread-composer textarea', f'UI thread reply {nonce}')
        await b.evaluate('document.querySelector("form.thread-composer").requestSubmit()')
        await condition(a, f'document.querySelector(".message-scroll").textContent.includes({json.dumps("UI thread reply " + nonce)})', 'thread reply delivered to other user')
        await condition(b, f'document.querySelector(".thread-replies").textContent.includes({json.dumps("UI thread reply " + nonce)})', 'canonical thread reply page refreshed')
        await click_when_available(b, '标记线程全部已读', 'document.querySelector(".thread-dialog")')
        await condition(b, 'document.querySelector(".thread-dialog")?.textContent.includes("线程设置已确认。") && '
                        'document.querySelector(".thread-dialog")?.textContent.includes("未读回复 0")', 'explicit whole-thread read')
        await close_dialog(b)
        await a.evaluate(query('button[aria-label="通知收件箱"]') + '.click()')
        await condition(a, 'document.querySelector(".notification-list li")', 'real caller-private reply notification')
        # Rows can remain visible while a notify-triggered quiet refresh has
        # disabled the action. Wait/click atomically without forcing it enabled.
        await click_when_available(a, '标记这一页已读', 'document.querySelector(".notification-dialog")')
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
        await initialize_cache_if_lost(b)
        await input_value(b, '.composer textarea', f'DM from mobile {nonce}')
        await b.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(b, f'[...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes({json.dumps("DM from mobile " + nonce)}) && !el.querySelector(".message-delivery-status"))', 'DM server confirmed')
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
        # FTS/vector/hybrid and fallback AI traverse the real index worker/backend.
        # This is NOT an external provider's search-quality/billing acceptance.
        await click(a, '搜索与 AI')
        await input_value(a, 'input[aria-label="搜索当前房间"]', 'Hello')
        await click(a, '搜索当前房间', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector(".research-results")?.textContent.includes("Hello from UI")', 'real room search')
        for mode in ('vector', 'hybrid', 'fts'):
            await a.evaluate(f'''(() => {{
              const select = document.querySelector('select[aria-label="搜索方式"]');
              if (!select || select.matches(':disabled') || select.closest('[hidden],[inert]') || !select.getClientRects().length || getComputedStyle(select).visibility !== 'visible') throw new Error('search mode unavailable');
              select.value = {json.dumps(mode)};
              select.dispatchEvent(new Event('change', {{bubbles:true}}));
            }})()''')
            # Submission clears old results synchronously; this observes a NEW result.
            await click_when_available(a, '搜索当前房间', 'document.querySelector(".research-dialog")')
            await condition(a, 'document.querySelector(".research-results")?.textContent.includes("Hello from UI")', f'live {mode} model-scoped search')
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
        source_id = await a.evaluate('''[...document.querySelectorAll('.message-row[data-message-id]')]
          .find(row=>row.querySelector('.message-text-block')?.textContent.includes('Hello from UI'))?.dataset.messageId''')
        assert source_id
        source_row = query(f'.message-row[data-message-id="{source_id}"]')
        await click_when_available(a, '从消息创建任务', source_row)
        source_input = query('input[aria-label="任务来源消息 ID"]')
        title_input = query('input[aria-label="新任务标题"]')
        await condition(a, f'{source_input}?.readOnly && {source_input}.value === {json.dumps(source_id)} && '
                        f'{title_input}?.value.includes("Hello from UI") && !document.querySelector(".task-list li") '
                        '&& !document.querySelector(".collaboration-dialog")?.textContent.includes("正在读取当前房间")',
                        'message source and editable suggested title are prepared without creating a task')
        await input_value(a, 'input[aria-label="新任务标题"]', 'UI retry-safe task')
        await click_when_available(a, '分配给我', 'document.querySelector(".collaboration-dialog")')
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
        await initialize_cache_if_lost(b)
        await click(b, '任务与投票')
        await condition(b, 'document.querySelector(".task-list")?.children.length === 3 && document.querySelector(".poll-list")', 'other member sees durable tasks and poll')
        from im_task_edit_browser import exercise_task_edit

        await exercise_task_edit(a, b)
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
        direct_rooms = query('.room-list section[aria-label="私聊"]')
        await condition(a, f'{direct_rooms}?.querySelectorAll("button").length === 1', 'default DM appears for its other member')
        await a.evaluate(f'{direct_rooms}.querySelector("button").click()')
        await condition(a, 'document.querySelector(".message-scroll").textContent.includes("DM from mobile")', 'DM root authorized')
        await initialize_cache_if_lost(a)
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
        await initialize_cache_if_lost(b)
        # Full profile replacement/null clears and separate relative-expiry status mutation.
        await click(a, '个人资料')
        await condition(a, 'document.querySelector("input[aria-label=个人昵称]")', 'canonical self profile')
        await input_value(a, 'input[aria-label="个人昵称"]', 'UI-Alice-profile')
        await click(a, '保存昵称与头像')
        await condition(a, 'document.querySelector("input[aria-label=个人昵称]")?.value === "UI-Alice-profile" && document.querySelector(".profile-fields")?.disabled === false', 'profile identity updated in current app')
        await input_value(a, 'input[aria-label="资料职位"]', 'UI profile engineer')
        await input_value(a, 'input[aria-label="资料联系电话"]', '+1 555 0100')
        await click(a, '保存全部资料字段')
        await condition(a, 'document.querySelector("input[aria-label=资料职位]")?.value === "UI profile engineer" && document.querySelector(".profile-fields")?.disabled === false', 'full profile fields persisted')
        await input_value(a, 'input[aria-label="资料状态文字"]', 'UI away')
        await input_value(a, 'input[aria-label="状态有效期"]', '60')
        await click(a, '保存状态与有效期')
        await condition(a, 'document.querySelector("input[aria-label=资料状态文字]")?.value === "UI away" && document.querySelector("input[aria-label=资料职位]")?.value === "UI profile engineer" && document.querySelector(".profile-fields")?.disabled === false', 'status preserves other profile fields')
        await close_dialog(a)
        await b.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes("Cross workspace thread reply")).querySelector(".participant-details-trigger").click()')
        await condition(b, 'document.querySelector(".participant-card-data")?.textContent.includes("UI-Alice-profile") && document.querySelector(".participant-card-data")?.textContent.includes("UI profile engineer") && document.querySelector(".participant-card-data")?.textContent.includes("+1 555 0100") && document.querySelector(".participant-card-data")?.textContent.includes("UI away")', 'public identity card shows fresh name/profile/status across UI scope')
        await condition(b, '!document.querySelector(".participant-card-dialog img, .participant-card-dialog a")', 'profile details have no remote avatars or automatic contact links')
        bounds = await b.evaluate('({width:innerWidth,content:document.documentElement.scrollWidth})')
        if bounds['content'] > bounds['width']+1:
            raise RuntimeError('mobile participant card overflow')
        await b.evaluate('''(() => {const select=document.querySelector('select[aria-label=切换工作区]');select.value=[...select.options].find(el=>el.textContent==='UI smoke team').value;select.dispatchEvent(new Event('change',{bubbles:true}));})()''')
        await condition(b, '!document.querySelector(".participant-card-dialog") && !document.querySelector(".participant-card-data") && document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'scope changes forcibly discard participant PII')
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
            # The epoch journey adds a second room. Restore the removal fixture
            # through visible UI, not the room list's now-different first row.
            await select_visible_room(page, 'UI smoke room')
            await condition(page, 'document.querySelector("select[aria-label=切换工作区]").value === ' + json.dumps(team_id) + ' && document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'tenant restored before removal')
            await initialize_cache_if_lost(page)
        await input_value(b, '.composer textarea', 'revoked workspace draft')
        await b.evaluate('window.confirm = () => false')
        await close_navigation(b)
        await condition(b, 'document.querySelector("[data-navigation-panel]").hidden', 'navigation remains closed during remote membership revocation')
        await pause_transport(b)
        await click(a, '工作区与成员')
        await click(a, '成员角色与移除')
        await condition(a, 'document.querySelector(".member-list")?.textContent.includes("UI-Bob")', 'target member current role loaded')
        await click(a, '移除工作区成员', '[...document.querySelectorAll(".member-list li")].find(el => el.textContent.includes("UI-Bob"))')
        await condition(a, '!document.querySelector(".member-list")?.textContent.includes("UI-Bob") && document.querySelector(".member-panel")?.textContent.includes("服务器已确认成员变更")', 'membership and room edges removed')
        await close_dialog(a)
        await resume_transport(b)
        await condition(b, '!document.querySelector(".message-scroll")?.textContent.includes("Hello from UI") && !document.querySelector(".composer textarea")?.value.includes("revoked workspace draft")', 'fresh recovered access denial forcibly clears private history and draft', timeout=25)
        await condition(b, 'document.querySelector("select[aria-label=切换工作区]").value !== ' + json.dumps(team_id) + ' && !document.querySelector(".room-list")?.textContent.includes("UI smoke room") && !document.querySelector(".composer textarea")?.value.includes("revoked workspace draft")', 'revoked tenant cache and draft forcibly cleared', timeout=25)
        bounds = await b.evaluate('({width:innerWidth, content:document.documentElement.scrollWidth})')
        if bounds['content'] > bounds['width'] + 1:
            raise RuntimeError('mobile page has horizontal overflow')
        for page in pages:
            failures = [event for event in page.events if event.get('method') == 'Runtime.exceptionThrown']
            if failures:
                raise RuntimeError('browser reported unhandled runtime exceptions')
        print(json.dumps({'passed': ['UI registration', 'workspace creation', 'invitation acceptance',
            'persistent mobile navigation/native Enter-Tab-Escape/child-modal focus handoff/one-owner breakpoints/dynamic viewport/no-modal overflow/visible creation validation/closed-drawer access cleanup',
            'directory room grant', 'desktop/mobile realtime', 'room-scoped attachment upload/send/download',
            'controlled real Chrome offline queue/original UUID confirmed once/unsent draft survival/missed-message replay/edited current-head refresh/monotonic cursor/single socket/visible manual history refresh/offline-revocation forced cleanup',
            'explicit business read', 'default-workspace directory DM', 'real TOTP', 'one-time recovery display',
            'real FTS/vector/hybrid model-scoped search/source location', 'no-provider summary/question flow', 'backward history paging', 'IME Enter guard',
            'thread follow/notification level/reliable reply/whole-thread read', 'recipient-private notification read/cross-workspace authorized location',
            'workspace/room preference restore', 'profile identity/core fields/status expiry',
            'bounded invitation listing/unused-link revocation/plaintext clearing/rejected redemption',
            'current member roles/last-owner protection/admin limits/self-demotion/member removal/forced tenant cleanup',
            'owner/admin audit filters/filtered CSV download/demotion read-export denial/private-data cleanup',
            'incoming webhook creation/post/revocation/committed-response replay/credential clearing/outgoing SSRF rejection/member-admin UI and HTTP denial boundary',
            *(['isolated DB DLQ fixture/admin metadata/requeue committed-response replay/one atomic audit'] if fixture_delivery else []),
            *(['private room-level/independent room-thread mute/full-day UTC DND/fixed-snooze response-loss replay/real completed notification suppression without hiding messages', 'workspace independent mute/private status/committed-response original-boolean replay/real suppression-and-unmute without hiding messages'] if preferences_verified else []),
            'minimal live public participant card/shared message-directory entry/nullable profile/fresh profile-status/no remote avatar or email/keyboard Tab-Escape-focus/mobile bounds/scope PII cleanup',
            'message-to-task with committed-response loss/reload/retry', 'task status/source location', 'task edit assignment/deadline/conflict',
            'action item preview/edited confirmation/batch replay', 'poll realtime/own choices/multi-choice incremental replay/single-choice replacement/close'],
            'connection_evidence': connection_verified,
            'membership_epoch_evidence': epoch_verified,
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
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17', help='Cached isolated PostgreSQL image with real pgvector (no stub)')
    parser.add_argument('--redis-image', default='redis:7-alpine', help='Cached isolated Redis image')
    parser.add_argument('--base-url')
    scenario = parser.add_mutually_exclusive_group()
    scenario.add_argument('--membership-epochs-only', action='store_true', help='Run current Solid eligibility ABA journeys after real UI setup')
    scenario.add_argument('--channel-discovery-only', action='store_true', help='Run public joining and private channel requests after real UI setup')
    scenario.add_argument('--agent-mention-only', action='store_true', help='Send a structured offline mention and verify the real Agent reply')
    scenario.add_argument('--loaded-history-only', action='store_true', help='Revalidate older loaded messages after real offline mutation')
    scenario.add_argument('--collaboration-history-only', action='store_true', help='Exercise keyset pages in the current task and poll UI')
    scenario.add_argument('--direct-call-only', action='store_true', help='Exercise managed direct calls with real Chrome virtual devices')
    scenario.add_argument('--group-call-only', action='store_true', help='Exercise current group calls with real Chrome virtual devices')
    scenario.add_argument('--group-crash', choices=('sole', 'with-survivor'), help='Kill an owned group gateway and verify durable leg cleanup')
    scenario.add_argument('--call-report-only', action='store_true', help='Inspect a persisted paginated call report and verify access loss')
    scenario.add_argument('--saved-search-only', action='store_true', help='Exercise saved query reuse and actual monitor notifications')
    scenario.add_argument('--workspace-search-only', action='store_true', help='Verify current workspace search and proved result feedback')
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    parser.add_argument('--evidence-dir', type=Path, help='Retain isolated run logs/profiles in a new private directory')
    args = parser.parse_args()
    if not args.isolated and not args.base_url:
        parser.error('use --isolated or an authorized disposable --base-url')
    if not args.isolated and any((args.membership_epochs_only, args.channel_discovery_only, args.agent_mention_only,
                                  args.loaded_history_only, args.collaboration_history_only, args.direct_call_only,
                                  args.group_call_only, args.group_crash, args.call_report_only, args.saved_search_only,
                                  args.workspace_search_only)):
        parser.error('specialized scenarios require --isolated owned services')
    if args.evidence_dir:
        if not args.isolated:
            parser.error('--evidence-dir requires owned --isolated services')
        args.evidence_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    evidence = contextlib.nullcontext(args.evidence_dir.resolve()) if args.evidence_dir else tempfile.TemporaryDirectory(prefix='aero-im-ui-smoke-')
    with evidence as temp:
        directory = Path(temp)
        backend = (isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image,
                                    direct_calls=args.direct_call_only, group_calls=args.group_call_only or args.group_crash is not None,
                                    saved_search_monitor=args.saved_search_only)
                   if args.isolated else contextlib.nullcontext(args.base_url))
        with backend as environment:
            gateways = environment if isinstance(environment, CallGateways) else None
            base = gateways.caller if gateways else environment
            asyncio.run(exercise(base, directory, args.chrome, membership_epochs_only=args.membership_epochs_only,
                                 channel_discovery_only=args.channel_discovery_only,
                                 agent_mention_only=args.agent_mention_only, loaded_history_only=args.loaded_history_only,
                                 collaboration_history_only=args.collaboration_history_only, call_gateways=gateways,
                                 group_call_only=args.group_call_only, call_report_only=args.call_report_only,
                                 saved_search_only=args.saved_search_only, group_crash=args.group_crash,
                                 workspace_search_only=args.workspace_search_only))


if __name__ == '__main__':
    main()
