#!/usr/bin/env python3
"""C06 private Chrome + fresh-PG journey for existing task title/due editing.

Runs only this task's local Docker wrapper, a freshly migrated disposable
PostgreSQL, the current worktree's freshly rebuilt server/CLI, and the current
Solid web bundle. It reuses the repo's read-only browser harness helpers.

The journey creates a task through the real UI, cancels one edit without a
request, proves an existing non-zero-second due does not block a title-only
save through native validation, saves a title+due edit, drops one REAL
successful PATCH response,
proves there is no automatic resend, closes/reopens the panel while the next
authorized list request fails, proves the restored edit stays gated, then
refreshes and manually replays the original target/input exactly once. It also
checks creation receipts, batch/poll creation, invalid-assignee rollback, and
actor revocation while the PATCH is blocked on the task row lock.
"""
from __future__ import annotations

import asyncio
import datetime as dt
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import uuid

WORKTREE = Path(__file__).resolve().parents[1]
SHORT = Path(os.environ.get('C06_SHORT_ROOT', Path(os.environ.get('TMPDIR', '/tmp')) / 'aero-c06-task-edit'))
BACKEND_DIR = SHORT / 'backend'
CHROME_DIR = SHORT / 'chrome-run'
sys.path.insert(0, str(WORKTREE / 'scripts'))

from im_browser_smoke import ulid_uuid  # noqa: E402
from im_ui_backend import isolated_backend  # noqa: E402
from im_ui_controls import click, condition, close_dialog, input_value, register  # noqa: E402
from sfu_browser_smoke import create_page, terminate_chrome, wait_for_devtools_port  # noqa: E402

AUTH = 'localStorage.getItem("aero_token")'


def sql(directory: Path, statement: str, check: bool = True) -> subprocess.CompletedProcess:
    name = (directory / 'pg-container.txt').read_text().strip()
    if not name.startswith('aero-im-ui-') or not name.endswith('-pg'):
        raise RuntimeError('fixture container ownership invalid')
    result = subprocess.run(['docker', 'exec', name, 'psql', '-U', 'aero', '-d', 'aero_ui',
                             '-v', 'ON_ERROR_STOP=1', '-Atc', statement],
                            capture_output=True, text=True, timeout=30)
    if check and result.returncode != 0:
        raise RuntimeError(f'psql failed ({result.returncode}): {statement[:160]} :: {result.stderr[-500:]}')
    return result


def row(directory: Path, task_uuid: uuid.UUID) -> dict:
    out = sql(directory, "SELECT json_build_object('title',title,'status',status,'creator_id',creator_id,"
                         "'source_message_id',source_message_id,'due_at',due_at,'created_at',created_at,"
                         "'updated_at',updated_at,'assignee_id',assignee_id)::text "
                         f"FROM tasks WHERE id='{task_uuid}'").stdout.strip()
    return json.loads(out) if out else {}


def instant(value):
    if not value:
        return None
    text = value.replace(' ', 'T')
    if text.endswith('Z'):
        text = text[:-1] + '+00:00'
    parsed = dt.datetime.fromisoformat(text)
    if parsed.tzinfo is None:
        parsed = parsed.astimezone()
    return parsed.astimezone(dt.timezone.utc)


def uuid_to_ulid(value: uuid.UUID) -> str:
    alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    number = value.int
    return ''.join(alphabet[(number >> (5 * (25 - index))) & 31] for index in range(26))


def call_js(method: str, path: str, body=None) -> str:
    """A DOM-free authenticated fetch returning {status, body} for page.evaluate."""
    parts = [f'method: {json.dumps(method)}',
             f'headers: {{"Content-Type": "application/json", Authorization: `Bearer ${{{AUTH}}}`}}']
    if body is not None:
        parts.append('body: ' + json.dumps(json.dumps(body)))
    return ('(async () => { const r = await fetch(' + json.dumps(path) + ', {' + ', '.join(parts) +
            '}); return {status: r.status, body: await r.text()}; })()')


async def wait_condition(page, expression: str, label: str, timeout: float = 20):
    return await condition(page, expression, label, timeout)


async def run() -> dict:
    SHORT.mkdir(parents=True, exist_ok=True)
    SHORT.chmod(0o700)
    BACKEND_DIR.mkdir(parents=True, exist_ok=True)
    BACKEND_DIR.chmod(0o700)
    CHROME_DIR.mkdir(parents=True, exist_ok=True)
    CHROME_DIR.chmod(0o700)
    evidence: dict = {'checks': [], 'pg': {}, 'rows': {}, 'patches': []}
    nonce = secrets.token_hex(4)
    process = None
    with isolated_backend(BACKEND_DIR) as base:
        evidence['base_url'] = base
        evidence['pg']['version'] = sql(BACKEND_DIR, 'SHOW server_version').stdout.strip()
        evidence['pg']['extensions'] = sql(BACKEND_DIR, 'SELECT extname||\':\'||extversion FROM pg_extension ORDER BY 1').stdout.split()
        evidence['pg']['migrations'] = sql(BACKEND_DIR, 'SELECT count(*) FROM _sqlx_migrations').stdout.strip()
        evidence['server_binary'] = str(WORKTREE / 'target/debug/aero-server')
        evidence['web_dir'] = str(WORKTREE / 'web/dist')
        profile = CHROME_DIR / f'profile-{nonce}'
        profile.mkdir(mode=0o700)
        with (CHROME_DIR / f'chrome-{nonce}.log').open('wb') as log:
            process = subprocess.Popen(['google-chrome', '--headless=new', '--no-sandbox', '--disable-gpu',
                '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
                '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*',
                f'--user-data-dir={profile}', 'about:blank'], stdout=subprocess.DEVNULL, stderr=log, start_new_session=True)
        port = await wait_for_devtools_port(profile, process, 20)
        page = await create_page(port, base + '/', 20)
        try:
            await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.confirm = () => true'})
            await page.evaluate('window.confirm = () => true')
            await register(page, 'UI-Alice', nonce)
            evidence['checks'].append('registered in real Chrome against this worktree build')

            # One owned workspace + room, exactly like the existing smoke setup.
            await click(page, '工作区与成员')
            await page.evaluate('document.querySelector("details.workspace-section").open = true')
            await input_value(page, 'input[aria-label="工作区名称"]', 'UI smoke team')
            await input_value(page, 'input[aria-label="工作区标识"]', f'ui-smoke-{nonce}')
            await click(page, '创建工作区', 'document.querySelector("[role=dialog]")')
            await wait_condition(page, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'workspace selected')
            await close_dialog(page)
            await page.evaluate('document.querySelector("button[aria-label=新建房间]").click()')
            await input_value(page, '.new-room-form input', 'UI smoke room')
            await page.evaluate('document.querySelector(".new-room-form").requestSubmit()')
            await wait_condition(page, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'room selected')

            workspace = await page.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
            room_id = await page.evaluate('''(async () => (await fetch(`/api/rooms?workspace_id=${document.querySelector('select[aria-label=切换工作区]').value}`, {headers:{Authorization:`Bearer ${localStorage.getItem("aero_token")}`}}).then(v => v.json())).find(v => v.name === 'UI smoke room').id)()''')
            actor_id = await page.evaluate('localStorage.getItem("aero_pid")')
            expected_save_due = await page.evaluate('new Date("2026-12-02T15:45").toISOString()')
            expected_final_due = await page.evaluate('new Date("2026-12-03T09:15").toISOString()')
            evidence['expected_due_instants'] = {'save': expected_save_due, 'final': expected_final_due}
            evidence['workspace_id'] = workspace
            evidence['room_id'] = room_id
            evidence['actor_id'] = actor_id

            # Instrument every collaboration write before the UI creates the task.
            await page.evaluate('''(() => {
              const base = window.fetch;
              window.__collabCalls = [];
              window.__taskPatchCalls = [];
              window.__listCalls = [];
              window.fetch = async (...args) => {
                const response = await base(...args);
                const url = new URL(String(args[0]), location.href);
                const method = args[1]?.method || 'GET';
                const entry = {method, path: url.pathname, body: typeof args[1]?.body === 'string' ? args[1].body : null, status: response.status};
                if (url.pathname.startsWith('/api/rooms/') || url.pathname.startsWith('/api/tasks/') || url.pathname.startsWith('/api/polls/')) window.__collabCalls.push(entry);
                if (method === 'GET' && url.pathname.startsWith('/api/rooms/') && url.pathname.endsWith('/tasks')) window.__listCalls.push(entry);
                if (method === 'PATCH' && url.pathname.startsWith('/api/tasks/')) window.__taskPatchCalls.push(entry);
                return response;
              };
            })()''')

            await click(page, '任务与投票')
            await wait_condition(page, 'document.querySelector("[role=dialog]")?.textContent.includes("当前房间协作")', 'collaboration panel')
            await input_value(page, 'input[aria-label="新任务标题"]', '原始任务标题')
            await input_value(page, 'input[aria-label="任务截止时间"]', '2026-12-01T10:00')
            await click(page, '创建任务')
            await wait_condition(page, 'document.querySelector(".task-list")?.textContent.includes("原始任务标题")', 'task created in UI')
            task_ulid = await page.evaluate('document.querySelector(".task-list [data-task-id]")?.dataset.taskId')
            task_uuid = ulid_uuid(task_ulid)
            evidence['task_id'] = task_ulid
            create_call = [call for call in await page.evaluate('window.__collabCalls') if call['method'] == 'POST' and call['path'].endswith('/tasks')]
            create_body = json.loads(create_call[0]['body'])
            evidence['create_client_id'] = create_body['client_create_id']
            before = row(BACKEND_DIR, task_uuid)
            evidence['rows']['after_create'] = before
            receipt_before = sql(BACKEND_DIR, "SELECT request_fingerprint, resource_id, created_at FROM collaboration_create_receipts "
                f"WHERE participant_id='{ulid_uuid(actor_id)}' AND resource_id='{task_uuid}'").stdout.strip()
            evidence['receipt_before'] = receipt_before
            evidence['checks'].append('task created via current Solid UI; creation receipt observed')

            # Cancel must send nothing and keep the row unchanged.
            await click(page, '编辑任务')
            await wait_condition(page, 'document.querySelector("input[aria-label^=\\"编辑任务标题\\"]")', 'edit draft opened')
            await input_value(page, 'input[aria-label="编辑任务标题：原始任务标题"]', '取消不应保存')
            await click(page, '取消编辑')
            await wait_condition(page, '!document.querySelector("input[aria-label^=\\"编辑任务标题\\"]")', 'edit draft cancelled')
            assert await page.evaluate('window.__taskPatchCalls.length') == 0, 'cancel sent a PATCH'
            assert row(BACKEND_DIR, task_uuid)['title'] == '原始任务标题', 'cancel changed the row'
            evidence['checks'].append('cancel sent no PATCH and left the row unchanged')

            # An existing due date with non-zero seconds must remain editable:
            # the native datetime-local input must not block a title-only save.
            # Set it through the real authenticated PATCH surface, then refresh
            # the list so the draft is seeded from the stored precision.
            seconds_due = '2026-12-01T10:00:17.123456Z'
            setup = await page.evaluate(call_js('PATCH', f'/api/tasks/{task_ulid}', {'due_at': seconds_due}))
            assert setup['status'] == 200, setup
            evidence['seconds_due'] = seconds_due
            evidence['seconds_setup_patch'] = {'request': {'due_at': seconds_due}, 'response': json.loads(setup['body'])}
            await page.evaluate('window.__collabCalls = []; window.__taskPatchCalls = []; window.__listCalls = []')
            list_before = await page.evaluate('window.__listCalls.length')
            await click(page, '刷新协作列表')
            await wait_condition(page, f'window.__listCalls.length > {list_before}', 'seconds due list refresh')
            await asyncio.sleep(0.4)
            await click(page, '编辑任务')
            await wait_condition(page, 'document.querySelector("input[aria-label^=\\"编辑任务截止时间\\"]")', 'seconds edit draft')
            step_state = await page.evaluate('''(() => {
              const input = document.querySelector('input[aria-label^="编辑任务截止时间"]');
              return {step: input.step, value: input.value, mismatch: input.validity.stepMismatch,
                valid: input.validity.valid, seconds: new Date(input.value).getSeconds()};
            })()''')
            evidence['seconds_step_state'] = step_state
            assert step_state['mismatch'] is False, f'native edit form rejects non-zero-second due: {step_state}'
            assert step_state['seconds'] == 17, step_state
            await input_value(page, 'input[aria-label="编辑任务标题：原始任务标题"]', '秒级截止标题')
            await click(page, '保存修改')
            await wait_condition(page, 'document.querySelector(".task-list")?.textContent.includes("秒级截止标题")', 'seconds title saved')
            seconds_calls = await page.evaluate('window.__taskPatchCalls')
            assert len(seconds_calls) == 1, f'expected one title-only PATCH, saw {seconds_calls}'
            seconds_body = json.loads(seconds_calls[0]['body'])
            assert set(seconds_body.keys()) == {'title'}, seconds_body
            assert seconds_body['title'] == '秒级截止标题', seconds_body
            seconds_row = row(BACKEND_DIR, task_uuid)
            assert seconds_row['title'] == '秒级截止标题', seconds_row
            assert instant(seconds_row['due_at']) == instant(seconds_due), (seconds_row['due_at'], seconds_due)
            for key in ('status', 'creator_id', 'source_message_id', 'created_at'):
                assert seconds_row[key] == before[key], f'{key} changed: {before[key]} -> {seconds_row[key]}'
            evidence['rows']['after_seconds_title_only'] = seconds_row
            evidence['checks'].append('non-zero-second existing due accepted; title-only PATCH omitted due and preserved microsecond precision')
            await page.evaluate('window.__collabCalls = []; window.__taskPatchCalls = []')

            # Real save: trimmed title + due date, whitelist-only PATCH body.
            await click(page, '编辑任务')
            await input_value(page, 'input[aria-label="编辑任务标题：秒级截止标题"]', '  第一轮标题  ')
            await input_value(page, 'input[aria-label="编辑任务截止时间：秒级截止标题"]', '2026-12-02T15:45')
            await click(page, '保存修改')
            await wait_condition(page, 'document.querySelector(".task-list")?.textContent.includes("第一轮标题")', 'saved title visible')
            await wait_condition(page, 'document.querySelector("[role=dialog]")?.textContent.includes("服务器已确认原编辑")', 'server confirmed edit')
            calls = await page.evaluate('window.__taskPatchCalls')
            assert len(calls) == 1, f'expected one PATCH, saw {len(calls)}'
            body = json.loads(calls[0]['body'])
            assert set(body.keys()) == {'title', 'due_at'}, body
            assert body['title'] == '第一轮标题', body
            assert 'client_create_id' not in calls[0]['body'], calls[0]['body']
            after_save = row(BACKEND_DIR, task_uuid)
            assert after_save['title'] == '第一轮标题'
            assert instant(after_save['due_at']) == instant(expected_save_due), after_save['due_at']
            for key in ('status', 'creator_id', 'source_message_id', 'created_at'):
                assert after_save[key] == before[key], f'{key} changed: {before[key]} -> {after_save[key]}'
            evidence['rows']['after_save'] = after_save
            evidence['patches'] = calls
            evidence['checks'].append('title/due-only PATCH; status/source/creator/created_at preserved')

            # Drop ONE real successful PATCH response, verify no auto resend and the refresh gate.
            await page.evaluate('''(() => {
              const original = window.fetch;
              window.__lostPatch = false; window.__lostPatchStatus = null;
              window.fetch = async (...args) => {
                const response = await original(...args);
                const url = new URL(String(args[0]), location.href);
                if (!window.__lostPatch && args[1]?.method === 'PATCH' && url.pathname.startsWith('/api/tasks/') && response.ok) {
                  window.__lostPatch = true; window.__lostPatchStatus = response.status;
                  throw new Error('C06: successful PATCH response deliberately dropped');
                }
                return response;
              };
            })()''')
            await click(page, '编辑任务')
            await input_value(page, 'input[aria-label="编辑任务标题：第一轮标题"]', '丢响应标题')
            await input_value(page, 'input[aria-label="编辑任务截止时间：第一轮标题"]', '2026-12-03T09:15')
            await click(page, '保存修改')
            await wait_condition(page, 'document.querySelector("[role=dialog]")?.textContent.includes("exactly-once")', 'unconfirmed edit becomes a fixed pending intent')
            await wait_condition(page, 'window.__lostPatch === true', 'real successful PATCH response really dropped')
            assert await page.evaluate('window.__lostPatchStatus') == 200, 'the dropped response was not a real 200'
            locked = await page.evaluate('[...document.querySelectorAll("[role=dialog] button")].find(el => el.textContent.trim() === "重试原写入")?.disabled')
            assert locked is True, 'retry was available before an authorized refresh'
            assert await page.evaluate('document.querySelector("[role=dialog]")?.textContent.includes("刷新成功前重试按钮不会发送请求")'), 'refresh gate hint missing'
            await asyncio.sleep(1.2)
            calls = await page.evaluate('window.__taskPatchCalls')
            assert len(calls) == 2, f'auto-resend happened: {len(calls)} PATCH calls'
            assert json.loads(calls[1]['body'])['title'] == '丢响应标题'
            committed = row(BACKEND_DIR, task_uuid)
            assert committed['title'] == '丢响应标题', 'server did not apply the committed edit before the response drop'
            evidence['checks'].append('one real PATCH response dropped; no automatic resend')

            # Close/reopen: the restored unknown edit must wait for a new
            # successful authorized list request. Make the next list request
            # fail once before reopening.
            await page.evaluate('''(() => {
              const original = window.fetch;
              window.__failNextList = true; window.__failedListOnce = false;
              window.fetch = async (...args) => {
                const url = new URL(String(args[0]), location.href);
                const method = args[1]?.method || 'GET';
                if (window.__failNextList && method === 'GET' && url.pathname.startsWith('/api/rooms/') && url.pathname.endsWith('/tasks')) {
                  window.__failNextList = false; window.__failedListOnce = true;
                  throw new Error('C06: authorized list refresh failure injected');
                }
                return original(...args);
              };
            })()''')
            await click(page, '关闭')
            await wait_condition(page, '!document.querySelector("[data-iris-dialog-backdrop]")', 'dialog closed before restore')
            await click(page, '任务与投票')
            await wait_condition(page, 'window.__failedListOnce === true', 'restored panel list refresh failed')
            await wait_condition(page, 'document.querySelector("[role=dialog]")?.textContent.includes("exactly-once")', 'pending edit restored after reopen')
            restored_locked = await page.evaluate('[...document.querySelectorAll("[role=dialog] button")].find(el => el.textContent.trim() === "重试原写入")?.disabled')
            assert restored_locked is True, 'restored edit retry was available after a failed list refresh'
            await page.evaluate('[...document.querySelectorAll("[role=dialog] button")].find(el => el.textContent.trim() === "重试原写入")?.click()')
            await asyncio.sleep(0.4)
            calls = await page.evaluate('window.__taskPatchCalls')
            assert len(calls) == 2, f'restored gated retry sent a PATCH: {len(calls)}'
            evidence['checks'].append('restored unknown edit stayed gated after reopen + failed authorized list refresh')

            await click(page, '刷新协作列表')
            await wait_condition(page, 'document.querySelector(".task-list")?.textContent.includes("丢响应标题")', 'committed edit visible after authorized refresh')
            await wait_condition(page, '[...document.querySelectorAll("[role=dialog] button")].some(el => el.textContent.trim() === "重试原写入" && !el.disabled)', 'manual retry unlocked after refresh')
            await click(page, '重试原写入')
            await wait_condition(page, '!document.querySelector("[role=dialog]")?.textContent.includes("exactly-once")', 'pending intent cleared by manual replay')
            calls = await page.evaluate('window.__taskPatchCalls')
            assert len(calls) == 3 and calls[2]['body'] == calls[1]['body'], 'manual retry did not replay the original target/input exactly once'
            final_row = row(BACKEND_DIR, task_uuid)
            assert final_row['title'] == '丢响应标题' and instant(final_row['due_at']) == instant(expected_final_due), final_row
            receipt_after = sql(BACKEND_DIR, "SELECT request_fingerprint, resource_id, created_at FROM collaboration_create_receipts "
                f"WHERE participant_id='{ulid_uuid(actor_id)}' AND resource_id='{task_uuid}'").stdout.strip()
            assert receipt_after == receipt_before, 'edit changed the creation receipt'
            evidence['rows']['after_lost_response_replay'] = final_row
            evidence['patches'] = calls
            evidence['checks'].append('refresh-gated manual retry replayed the identical body once')
            evidence['checks'].append('creation receipt untouched by edits')

            # Existing creation/batch/poll APIs stay intact on the fresh PG.
            batch = await page.evaluate(call_js('POST', f'/api/rooms/{room_id}/tasks/batch', {'titles': ['批次一', '批次二'], 'client_create_id': str(uuid.uuid4())}))
            assert batch['status'] == 200 and len(json.loads(batch['body'])['task_ids']) == 2, batch
            poll = await page.evaluate(call_js('POST', f'/api/rooms/{room_id}/polls', {'question': f'UI poll {nonce}', 'options': ['A', 'B'], 'multi': False, 'anonymous': False, 'client_create_id': str(uuid.uuid4())}))
            assert poll['status'] == 200, poll
            poll_id = json.loads(poll['body'])['id']
            vote = await page.evaluate(call_js('POST', f'/api/polls/{poll_id}/vote', {'option_idxs': [0]}))
            close = await page.evaluate(call_js('POST', f'/api/polls/{poll_id}/close', {}))
            assert vote['status'] == 200 and close['status'] == 200, (vote, close)
            evidence['checks'].append('fresh-PG creation/batch/poll/vote/close APIs still succeed')

            # Invalid replacement assignee must roll back the whole title/due update.
            outsider = uuid_to_ulid(uuid.uuid4())
            invalid = await page.evaluate(call_js('PATCH', f'/api/tasks/{task_ulid}', {'title': '不得提交的标题', 'due_at': '2027-01-01T00:00:00Z', 'assignee_id': outsider}))
            assert invalid['status'] == 400, f'invalid assignee status {invalid}'
            rolled_back = row(BACKEND_DIR, task_uuid)
            assert rolled_back['title'] == '丢响应标题' and instant(rolled_back['due_at']) == instant(expected_final_due), rolled_back
            evidence['checks'].append('invalid replacement assignee rolled back the whole title/due update (400)')

            # Actor revoked while the PATCH is blocked on the task row lock => 403, no write.
            pg_name = (BACKEND_DIR / 'pg-container.txt').read_text().strip()
            lock_writer = '锁内撤销后不得写入'
            holder = subprocess.Popen(['docker', 'exec', '-i', pg_name, 'psql', '-U', 'aero', '-d', 'aero_ui', '-v', 'ON_ERROR_STOP=1', '-q', '-At'],
                                      stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1)
            holder.stdin.write(f"BEGIN;\nSELECT id FROM tasks WHERE id='{task_uuid}' FOR UPDATE;\n")
            holder.stdin.flush()
            lock_held = False
            for _ in range(50):
                waiting = sql(BACKEND_DIR, "SELECT count(*) FROM pg_stat_activity WHERE state='idle in transaction' AND query LIKE '%FOR UPDATE%'", check=False).stdout.strip()
                if waiting == '1':
                    lock_held = True
                    break
                time.sleep(0.1)
            assert lock_held, 'row-lock holder did not acquire the task lock'
            await page.evaluate(f'''(() => {{
              window.__fenceResult = null;
              const r = fetch({json.dumps(f'/api/tasks/{task_ulid}')}, {{method:'PATCH', headers:{{'Content-Type':'application/json', Authorization:`Bearer ${{{AUTH}}}`}}, body: JSON.stringify({{title:{json.dumps(lock_writer)}}})}});
              r.then(async response => {{ window.__fenceResult = {{status: response.status, body: await response.text()}}; }}).catch(reason => {{ window.__fenceResult = {{status: 0, body: String(reason)}}; }});
            }})()''')
            blocked = False
            for _ in range(80):
                waiting = sql(BACKEND_DIR, "SELECT count(*) FROM pg_stat_activity WHERE query LIKE '%FROM tasks%FOR UPDATE%' AND wait_event_type='Lock'").stdout.strip()
                if waiting != '0':
                    blocked = True
                    break
                await asyncio.sleep(0.1)
            assert blocked, 'PATCH never blocked on the task row lock'
            sql(BACKEND_DIR, f"DELETE FROM room_members WHERE room_id='{ulid_uuid(room_id)}' AND participant_id='{ulid_uuid(actor_id)}'")
            holder.stdin.write('COMMIT;\n')
            holder.stdin.flush()
            result = None
            for _ in range(80):
                result = await page.evaluate('window.__fenceResult')
                if result:
                    break
                await asyncio.sleep(0.25)
            holder.stdin.close()
            holder.terminate()
            try:
                holder.wait(timeout=5)
            except subprocess.TimeoutExpired:
                holder.kill()
            assert result and result['status'] == 403, f'lock-time revocation status {result}'
            after_revoke = row(BACKEND_DIR, task_uuid)
            assert after_revoke['title'] == '丢响应标题', f'revoked actor still wrote: {after_revoke["title"]}'
            evidence['checks'].append('actor revocation under held row lock rejected with 403 and no write')
            evidence['rows']['after_lock_revocation'] = after_revoke

            exceptions = [event.get('params', {}).get('exceptionDetails', {}).get('text', '') for event in page.events if event.get('method') == 'Runtime.exceptionThrown']
            evidence['runtime_exceptions'] = exceptions
            assert not exceptions, exceptions
            return evidence
        finally:
            await page.close()
            if process is not None:
                terminate_chrome(process)


def main() -> int:
    result: dict = {'status': 'FAIL'}
    try:
        result = {'status': 'PASS', 'evidence': asyncio.run(run())}
        return 0
    except BaseException as reason:  # noqa: BLE001 - preserve every failure
        result = {'status': 'FAIL', 'error': f'{type(reason).__name__}: {reason}'}
        return 1
    finally:
        print('C06_CHROME_PASS' if result['status'] == 'PASS' else f"C06_CHROME_FAIL {result.get('error', '')}", flush=True)
        print(json.dumps(result, ensure_ascii=False, default=str), flush=True)


if __name__ == '__main__':
    sys.exit(main())
