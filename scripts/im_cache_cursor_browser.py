#!/usr/bin/env python3
"""Current Solid, two isolated Chrome profiles sharing ONE real JWT/session.

Only owned disposable services, explicit UI recovery, original native WsClient,
original reliable UUIDs. SQL seeds bounded missing history and observes this PG.
"""
import argparse
import asyncio
import contextlib
import json
from pathlib import Path
import secrets
import subprocess
import tempfile

from im_ui_backend import isolated_backend, stop
from im_ui_controls import condition, input_value, click, open_navigation, close_navigation, register, close_dialog
from im_connection_smoke import observe_transport, pause_transport, resume_transport
from im_cache_storage_recovery import exercise_storage_recovery, seed_missing_history
from im_cache_application_recovery import exercise_application_recovery
from im_browser_smoke import observe_delivery_cursor, observe_message_receipt
from sfu_browser_smoke import create_page, wait_for_devtools_port


async def initialize_if_lost(page):
    await close_navigation(page)
    lost = await page.evaluate('document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "lost"')
    if lost:
        await click(page, '初始化新消息缓存')
    await condition(page, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "ready"', 'explicit cache initialization accepted by original WS')
    return lost


async def scope(page):
    await condition(page, '!!window.__imTransport.cacheScope && document.querySelector(".delivery-cache-banner")?.dataset.cacheState === "ready"', 'server-confirmed live cache scope')
    return await page.evaluate('({session:window.__imTransport.sessionScope,cache:window.__imTransport.cacheScope,maxOpen:window.__imTransport.maxOpen})')


async def reached(directory, actor, room, binding, ordinal):
    for _ in range(100):
        value = observe_delivery_cursor(directory, actor, room, binding['session'], binding['cache'])
        if value == ordinal: return
        await asyncio.sleep(.05)
    raise RuntimeError('current Solid applied ACK did not reach its server-confirmed cache floor')


async def choose_workspace(page, workspace, name):
    await open_navigation(page)
    await condition(page, '[...document.querySelector("select[aria-label=切换工作区]").options].some(el=>el.value===' + json.dumps(workspace) + ')', 'owned workspace available')
    await page.evaluate('''(() => {const el=document.querySelector('select[aria-label=切换工作区]');el.value=''' + json.dumps(workspace) + ''';el.dispatchEvent(new Event('change',{bubbles:true}));})()''')
    await condition(page, 'document.querySelector(".conversation-header")?.textContent.includes(' + json.dumps(name) + ')', 'same-session profile selected owned room')
    await initialize_if_lost(page)


async def exercise(base, directory, chrome, *, initial_replay_only=False, page_gate=None):
    processes, pages = [], []
    nonce = secrets.token_hex(5)
    try:
        for index in range(2):
            profile = directory / f'cache-chrome-{index}'; profile.mkdir()
            with (directory / f'cache-chrome-{index}.log').open('wb') as output:
                process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run', '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*', f'--user-data-dir={profile}', 'about:blank'], stdout=output, stderr=output, start_new_session=True)
            processes.append(process)
            port = await wait_for_devtools_port(profile, process, 20)
            page = await create_page(port, base + '/', 15); pages.append(page)
            await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.confirm=()=>true'})
            await page.evaluate('window.confirm=()=>true'); await observe_transport(page)
        a, b = pages
        await register(a, 'UI-Cache', nonce)
        await condition(a, '!document.querySelector("select[aria-label=切换工作区]").disabled', 'workspace list loaded')
        await click(a, '工作区与成员')
        await a.evaluate('document.querySelector("details.workspace-section").open=true')
        await input_value(a, 'input[aria-label=工作区名称]', 'UI cache team')
        await input_value(a, 'input[aria-label=工作区标识]', 'cache-ui-' + nonce)
        await click(a, '创建工作区', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent==="UI cache team"', 'cache workspace created')
        workspace = await a.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
        await close_dialog(a)
        name = 'UI same JWT cache room'
        await a.evaluate('document.querySelector("button[aria-label=新建房间]").click()')
        await input_value(a, '.new-room-form input', name)
        await a.evaluate('document.querySelector(".new-room-form").requestSubmit()')
        await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes(' + json.dumps(name) + ')', 'cache room created')
        await initialize_if_lost(a)
        await input_value(a, '.composer textarea', 'Cache original baseline ' + nonce)
        await a.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(a, '[...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes("Cache original baseline")&&!el.querySelector(".message-delivery-status"))', 'baseline is server confirmed')
        actor = await a.evaluate('localStorage.getItem("aero_pid")')
        room = await a.evaluate('''(async()=>{const response=await fetch('/api/rooms?workspace_id=''' + workspace + '''',{headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});return (await response.json()).find(el=>el.name===''' + json.dumps(name) + ''').id;})()''')
        original = await scope(a); await reached(directory, actor, room, original, 1)
        if initial_replay_only or page_gate:
            from im_initial_replay_recovery import exercise_initial_replay_recovery
            return await exercise_initial_replay_recovery(a, directory, actor, room, original, nonce,
                                                          scope=scope, reached=reached, page_gate=page_gate)
        # Observe only ordinals on future real native sockets, never credentials.
        await a.evaluate('''(() => {window.__cacheReplay=[];const Native=window.WebSocket;window.WebSocket=class extends Native{constructor(...args){super(...args);this.addEventListener('message',e=>{let f;try{f=JSON.parse(e.data)}catch{return}if(f.type==='message'&&f.seq==null&&f.message?.room_id===''' + json.dumps(room) + '''){window.__cacheReplay.push(f.delivery_ordinal);if(window.__cacheReplay.length>1024)throw Error('replay evidence bound')}})}}})()''')
        auth = await a.evaluate('Object.fromEntries(["aero_token","aero_refresh","aero_pid"].map(key=>[key,localStorage.getItem(key)]))')
        await pause_transport(a)
        early = 'Early same-cache missing ' + nonce
        seed_missing_history(directory, actor, room, early, 'owned cache history ')
        # Same exact current access JWT/session, copied only inside these owned
        # profiles; no second login and no new WebSocket implementation.
        await b.evaluate('for(const [key,value] of Object.entries(' + json.dumps(auth) + '))localStorage.setItem(key,value)')
        await b.command('Page.reload')
        await condition(b, 'document.querySelector(".chat-page")', 'same real JWT restores second current Solid profile')
        await choose_workspace(b, workspace, name)
        second = await scope(b)
        assert second['session'] == original['session'] and second['cache'] != original['cache']
        await reached(directory, actor, room, second, 206)
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == 1
        await input_value(b, '.composer textarea', 'B real NATS live ' + nonce)
        await b.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(b, '[...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes("B real NATS live")&&!el.querySelector(".message-delivery-status"))', 'B live message actually confirmed')
        await reached(directory, actor, room, second, 207)
        await resume_transport(a)
        manual = await a.evaluate('[...document.querySelectorAll(".connection-banner button")].some(el=>el.textContent.trim()==="立即重连"&&!el.matches(":disabled"))')
        if manual: await click(a, '立即重连')
        await condition(a, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')', 'A early page200 gap really displayed, not latest100/50')
        recovered = await scope(a); assert recovered['session'] == original['session'] and recovered['cache'] == original['cache']
        replay = await a.evaluate('window.__cacheReplay')
        assert set(range(2, 208)).issubset(replay)
        await reached(directory, actor, room, recovered, 207)
        assert observe_delivery_cursor(directory, actor, room, second['session'], second['cache']) == 207
        storage_floor, storage_recovery = await exercise_storage_recovery(
            a, b, directory, actor, room, original, second, nonce, scope=scope, reached=reached)
        recovered_floor, application_recovery = await exercise_application_recovery(
            a, b, directory, actor, room, original, second, nonce, scope=scope, reached=reached)
        assert recovered_floor == storage_floor + 207
        # Reload loses the body owner. The stale disk ledger stays, but its
        # credential does not: a new explicit registration/namespace is required.
        old_key = f"aero_cache_delivery_cursors_v1:{actor}:{original['session']}:{original['cache']}"
        await a.evaluate('''(() => {const key=''' + json.dumps(old_key) + ''';const value=JSON.parse(localStorage.getItem(key));value.rooms[''' + json.dumps(room) + '''].delivery_ordinal=999;localStorage.setItem(key,JSON.stringify(value));})()''')
        await a.command('Page.reload')
        await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes(' + json.dumps(name) + ')', 'authorized selection restored after reload')
        await initialize_if_lost(a)
        reloaded = await scope(a)
        assert reloaded['session'] == original['session'] and reloaded['cache'] not in (original['cache'], second['cache'])
        await reached(directory, actor, room, reloaded, recovered_floor)
        assert not await a.evaluate('document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')')
        assert await a.evaluate('JSON.parse(localStorage.getItem(' + json.dumps(old_key) + ')).rooms[' + json.dumps(room) + '].delivery_ordinal') == 999
        # Destructive application-cache cleanup via real scope switch must hold
        # ACK/sends until the visible explicit initialization action.
        await open_navigation(a)
        await a.evaluate('''(() => {const el=document.querySelector('select[aria-label=切换工作区]');el.value='00000000000000000000000000';el.dispatchEvent(new Event('change',{bubbles:true}));})()''')
        await condition(a, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="lost"', 'cache clear visibly fences old scope')
        await close_navigation(a)
        await choose_workspace(a, workspace, name)
        final = await scope(a)
        assert final['cache'] != reloaded['cache'] and final['session'] == original['session']
        # Original queue UUID, then real server receipt/current message id.
        queued_text = 'Original cache recovery UUID ' + nonce
        await pause_transport(a)
        await input_value(a, '.composer textarea', queued_text)
        await a.evaluate('document.querySelector("form.composer").requestSubmit()')
        pending = await a.evaluate('''(() => {const prefix='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(!key.startsWith(prefix))continue;const item=JSON.parse(localStorage.getItem(key)).item;if(item.blocks?.some(b=>b.content===''' + json.dumps(queued_text) + '''))return item.client_message_id;}return null;})()''')
        assert pending and observe_message_receipt(directory, actor, pending, room) is None
        await resume_transport(a)
        if await a.evaluate('[...document.querySelectorAll(".connection-banner button")].some(el=>el.textContent.trim()==="立即重连"&&!el.matches(":disabled"))'): await click(a, '立即重连')
        await condition(a, '[...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes(' + json.dumps(queued_text) + ')&&!el.querySelector(".message-delivery-status"))', 'original reliable queue confirmed once after cache negotiation')
        canonical = observe_message_receipt(directory, actor, pending, room)
        assert canonical and canonical == await a.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(queued_text) + ')).dataset.messageId')
        assert (await scope(a))['cache'] == final['cache']
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == recovered_floor
        for page in pages:
            assert (await scope(page))['maxOpen'] <= 1
            if any(e.get('method') == 'Runtime.exceptionThrown' for e in page.events): raise RuntimeError('unhandled browser exception')
        return {'same_actual_JWT_session_two_profiles': True, 'independent_cache_floor': True, 'A_early_gap_displayed': True, 'A_complete_missing_replay_count': 206, 'normal_reconnect_preserves_cache': True, 'reload_does_not_import_poisoned_ledger': True, 'explicit_new_cache_notice_and_recovery': True, 'original_UUID_PG_receipt_verified': True, 'max_OPEN_per_profile': 1, 'storage_recovery': storage_recovery, 'application_recovery': application_recovery, 'environment': 'localhost/fresh-real-PG-Redis-NATS/Chrome/current-Solid', 'production_acceptance': False, 'device_authentication': False}
    finally:
        for page in pages:
            with contextlib.suppress(Exception): await page.close()
        for process in reversed(processes): stop(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17'); parser.add_argument('--redis-image', default='redis:7-alpine')
    parser.add_argument('--chrome', default='/usr/bin/google-chrome'); parser.add_argument('--evidence-dir', type=Path)
    scenarios = parser.add_mutually_exclusive_group()
    scenarios.add_argument('--initial-replay-only', action='store_true', help='Cancel the first real resume query and verify same-cache recovery')
    scenarios.add_argument('--second-replay-only', action='store_true', help='Cancel the second real resume query after the browser receives the first page')
    args = parser.parse_args()
    if args.evidence_dir: args.evidence_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    storage = contextlib.nullcontext(args.evidence_dir.resolve()) if args.evidence_dir else tempfile.TemporaryDirectory(prefix='aero-cache-chrome-')
    with storage as tmp:
        directory = Path(tmp)
        page_gate = None
        if args.second_replay_only:
            from im_pg_replay_gate import PgReplayGate
            page_gate = PgReplayGate()
        with isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image, postgres_replay_gate=page_gate) as base:
            print(json.dumps(asyncio.run(exercise(base, directory, args.chrome,
                                                  initial_replay_only=args.initial_replay_only, page_gate=page_gate))))


if __name__ == '__main__': main()
