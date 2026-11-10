#!/usr/bin/env python3
"""Real Solid cache recovery rejection using only owned disposable services.

Fail only the owned cache-ledger storage key, then invalidate that cache's hash
in this run's PG. The ORIGINAL WsClient receives the real gateway rejection;
native sockets, frames, clocks, ACKs and reliable delivery are never mocked.
Build current server/CLI and Web before running. This is a green acceptance
probe, not a claim that the unfixed browser baseline was run.
"""
import argparse
import asyncio
import contextlib
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
import uuid

from im_ui_backend import isolated_backend, run, stop
from im_ui_controls import condition, input_value, click, register, close_dialog
from im_connection_smoke import observe_transport
from im_cache_cursor_browser import choose_workspace, initialize_if_lost, scope, reached
from im_browser_smoke import fixture_sql, ulid_uuid, observe_delivery_cursor, observe_message_receipt
from sfu_browser_smoke import create_page, wait_for_devtools_port


# All secrets stay inside this page-only closure. Evidence contains booleans,
# bounded counters and fixed protocol labels, never credentials, JWTs or UUIDs.
OBSERVE_REJECTION = '''(() => {
  const Native=window.WebSocket;
  let credential=null, cache=null;
  const state=window.__cacheRejection={armed:false,resumes:0,registers:0,
    sameCredential:true,sameCache:true,acks:0,sends:0,ready:0,errors:[],closes:[],closeRequests:[]};
  window.__cacheCredentialPrivate=()=>credential!==null
    && !window.__imTransport.sockets.some(s=>s.url.includes(credential))
    && !Object.keys(localStorage).some(k=>localStorage.getItem(k)?.includes(credential));
  window.WebSocket=class extends Native {
    constructor(...args){super(...args);
      this.addEventListener('message',event=>{
        let frame;try{frame=JSON.parse(event.data)}catch{return}
        if(frame.type==='delivery_cache_scope')cache=frame.cache_id;
        if(!state.armed)return;
        if(frame.type==='delivery_ready')state.ready++;
        if(frame.type==='error'){
          if(state.errors.length>=16)throw Error('bounded rejection evidence exceeded');
          state.errors.push(['delivery_cache_rejected','delivery_cache_limit'].includes(frame.code)?frame.code:'other');
        }
      });
      this.addEventListener('close',event=>{
        if(state.armed){if(state.closes.length>=16)throw Error('bounded close evidence exceeded');state.closes.push(event.code);}
      });
    }
    send(raw){const frame=JSON.parse(raw);
      if(frame.type==='delivery_cache_register'){
        if(state.armed)state.registers++;
        else credential=frame.credential;
      }
      if(state.armed){
        if(frame.type==='delivery_cache_resume'){
          state.resumes++;state.sameCredential&&=frame.credential===credential;
          state.sameCache&&=frame.cache_id===cache;
        }
        if(frame.type==='delivery_ack')state.acks++;
        if(frame.type==='send_message')state.sends++;
      }
      return super.send(raw);
    }
    close(...args){const before=this.readyState;const result=super.close(...args);
      if(state.armed){
        if(state.closeRequests.length>=16)throw Error('bounded close request evidence exceeded');
        state.closeRequests.push({code:args[0]??1000,before,after:this.readyState});
      }
      return result;
    }
  };
})()'''


async def create_owned_room(page, nonce):
    await register(page, 'UI-Rejection', nonce)
    await condition(page, '!document.querySelector("select[aria-label=切换工作区]").disabled', 'workspace list loaded')
    await click(page, '工作区与成员')
    await page.evaluate('document.querySelector("details.workspace-section").open=true')
    await input_value(page, 'input[aria-label=工作区名称]', 'UI rejection team')
    await input_value(page, 'input[aria-label=工作区标识]', 'rejection-ui-' + nonce)
    await click(page, '创建工作区', 'document.querySelector("[role=dialog]")')
    await condition(page, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent==="UI rejection team"', 'owned workspace created')
    workspace = await page.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
    await close_dialog(page)
    name = 'UI cache rejection room'
    await page.evaluate('document.querySelector("button[aria-label=新建房间]").click()')
    await input_value(page, '.new-room-form input', name)
    await page.evaluate('document.querySelector(".new-room-form").requestSubmit()')
    await condition(page, 'document.querySelector(".conversation-header")?.textContent.includes(' + json.dumps(name) + ')', 'owned room created')
    await initialize_if_lost(page)
    await input_value(page, '.composer textarea', 'Rejection baseline ' + nonce)
    await page.evaluate('document.querySelector("form.composer").requestSubmit()')
    await condition(page, '[...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes("Rejection baseline")&&!el.querySelector(".message-delivery-status"))', 'baseline server confirmed')
    actor = await page.evaluate('localStorage.getItem("aero_pid")')
    room = await page.evaluate('''(async()=>{const r=await fetch(''' + json.dumps('/api/rooms?workspace_id=' + workspace) + ''',
      {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if(!r.ok)throw Error('owned room lookup failed');return (await r.json()).find(el=>el.name===''' + json.dumps(name) + ''').id})()''')
    return actor, workspace, room, name


async def pending_id(page, text):
    return await page.evaluate('''(() => {
      const prefix='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';
      for(let i=0;i<localStorage.length;i++){
        const key=localStorage.key(i);if(!key.startsWith(prefix))continue;
        const item=JSON.parse(localStorage.getItem(key)).item;
        if(item.blocks?.some(b=>b.content===''' + json.dumps(text) + '''))return item.client_message_id;
      }return null;
    })()''')


async def exercise(base, directory, chrome):
    processes, pages = [], []
    nonce = secrets.token_hex(5)
    # Chrome SingletonSocket needs a short profile path, independent of the
    # evidence path. Only these profile directories/process groups are cleaned.
    with tempfile.TemporaryDirectory(prefix='acr-') as profile_root:
        try:
            for index in range(2):
                profile = Path(profile_root) / str(index); profile.mkdir()
                with (directory / f'chrome-{index}.log').open('wb') as output:
                    process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu',
                        '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
                        '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*',
                        f'--user-data-dir={profile}', 'about:blank'], stdout=output, stderr=output, start_new_session=True)
                processes.append(process)
                port = await wait_for_devtools_port(profile, process, 20)
                page = await create_page(port, base + '/', 15); pages.append(page)
                await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': 'window.confirm=()=>true'})
                await page.evaluate('window.confirm=()=>true'); await observe_transport(page)
            a, b = pages
            await a.evaluate(OBSERVE_REJECTION)
            actor, workspace, room, name = await create_owned_room(a, nonce)
            original = await scope(a); await reached(directory, actor, room, original, 1)
            auth = await a.evaluate('Object.fromEntries(["aero_token","aero_refresh","aero_pid"].map(k=>[k,localStorage.getItem(k)]))')
            await b.evaluate('for(const [key,value] of Object.entries(' + json.dumps(auth) + '))localStorage.setItem(key,value)')
            del auth
            await b.command('Page.reload')
            await condition(b, 'document.querySelector(".chat-page")', 'second current Solid profile restored same JWT')
            await choose_workspace(b, workspace, name)
            second = await scope(b); await reached(directory, actor, room, second, 1)
            assert second['session'] == original['session'] and second['cache'] != original['cache']
            key = f"aero_cache_delivery_cursors_v1:{actor}:{original['session']}:{original['cache']}"
            await a.evaluate('''(() => {
              const key=''' + json.dumps(key) + ''';const set=Storage.prototype.setItem;
              window.__cacheStorageFault={enabled:true,failures:0,saved:localStorage.getItem(key)};
              Storage.prototype.setItem=function(k,v){
                if(window.__cacheStorageFault.enabled&&k===key){window.__cacheStorageFault.failures++;
                  throw new DOMException('owned cache ledger unavailable','QuotaExceededError')}
                return set.call(this,k,v);
              };
              window.__restoreCacheStorage=()=>{Storage.prototype.setItem=set};
            })()''')
            trigger = 'Live rejection storage trigger ' + nonce
            await input_value(b, '.composer textarea', trigger)
            await b.evaluate('document.querySelector("form.composer").requestSubmit()')
            await condition(a, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(trigger) + ')&&window.__cacheStorageFault.failures>0', 'real live body applied before exact storage failure')
            await condition(a, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="storage_blocked"&&window.__imTransport.sockets.every(s=>s.readyState===3)', 'original native socket retired after cache storage failure')
            await reached(directory, actor, room, second, 2)
            assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == 1
            await a.evaluate('window.__cacheStorageFault.enabled=false')
            created = await a.evaluate('window.__imTransport.created')
            await asyncio.sleep(1.2)
            assert await a.evaluate('window.__imTransport.created') == created
            queued = 'Original pending rejection UUID ' + nonce
            await input_value(a, '.composer textarea', queued)
            await a.evaluate('document.querySelector("form.composer").requestSubmit()')
            await condition(a, 'document.querySelector(".connection-pending-summary")?.textContent.includes("等待连接 1")', 'one original queued message while blocked')
            pending = await pending_id(a, queued)
            assert pending and observe_message_receipt(directory, actor, pending, room) is None
            draft = 'Unsent draft survives rejection ' + nonce
            await input_value(a, '.composer textarea', draft)
            # Exact, owned participant/session/cache row only. The fixed hash is
            # an invalid fixture, not a real secret. No shared database access.
            predicate = (f"participant_id='{ulid_uuid(actor)}' AND session_id='{ulid_uuid(original['session'])}' "
                         f"AND id='{uuid.UUID(original['cache'])}'")
            registrations = fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE session_id='{ulid_uuid(original['session'])}'")
            changed = fixture_sql(directory, "WITH changed AS (UPDATE delivery_cache_instances SET credential_sha256=decode(repeat('00',32),'hex') "
                f"WHERE {predicate} AND credential_sha256<>decode(repeat('00',32),'hex') RETURNING 1) SELECT count(*) FROM changed")
            assert changed == '1', 'exactly one owned cache hash must be invalidated'
            assert await a.evaluate('window.__cacheCredentialPrivate()')
            await a.evaluate('window.__cacheRejection.armed=true')
            await click(a, '存储恢复后重连')
            await condition(a, 'window.__cacheRejection.errors.includes("delivery_cache_rejected")', 'real PG credential check caused real gateway rejection')
            await condition(a, 'window.__imTransport.created===' + str(created + 1) + '&&document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="blocked"&&window.__imTransport.sockets.every(s=>s.readyState===3)', 'explicit attempt reaches terminal negotiation block after native close')
            # More than the original 1s backoff; no timer manipulation or offline
            # mode. Also prove a healthy second profile still reaches PG/NATS.
            started = time.monotonic()
            await input_value(b, '.composer textarea', 'Other cache still healthy ' + nonce)
            await b.evaluate('document.querySelector("form.composer").requestSubmit()')
            await reached(directory, actor, room, second, 3)
            await asyncio.sleep(max(0, 2.5 - (time.monotonic() - started)))
            elapsed = time.monotonic() - started
            assert await a.evaluate('window.__imTransport.created') == created + 1, 'unexpected automatic connection after explicit rejected attempt'
            evidence = await a.evaluate('window.__cacheRejection')
            assert evidence['resumes'] == 1 and evidence['registers'] == 0
            assert evidence['sameCredential'] and evidence['sameCache']
            assert evidence['errors'] == ['delivery_cache_rejected'] and len(evidence['closes']) == 1
            assert evidence['acks'] == evidence['sends'] == evidence['ready'] == 0
            assert await a.evaluate('document.querySelector(".delivery-cache-banner").dataset.cacheState') == 'blocked'
            assert not await a.evaluate('[...document.querySelectorAll(".delivery-cache-banner button")].some(el=>el.textContent.includes("存储恢复"))')
            assert await a.evaluate('document.querySelector(".connection-banner")?.dataset.connectionPhase') not in ('connected', 'storage_blocked')
            assert await pending_id(a, queued) == pending
            assert observe_message_receipt(directory, actor, pending, room) is None
            assert await a.evaluate('document.querySelector(".composer textarea").value') == draft
            assert await a.evaluate('localStorage.getItem(' + json.dumps(key) + ')===window.__cacheStorageFault.saved')
            assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == 1
            assert fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE session_id='{ulid_uuid(original['session'])}'") == registrations
            assert await a.evaluate('window.__cacheCredentialPrivate()')
            for page in pages:
                assert await page.evaluate('window.__imTransport.maxOpen') <= 1
                if any(e.get('method') == 'Runtime.exceptionThrown' for e in page.events):
                    raise RuntimeError('unhandled browser exception')
            return {'environment': 'localhost/fresh-PG-Redis-NATS/Chrome/current-Solid',
                'exact_cache_ledger_storage_failure': True, 'real_PG_credential_rejection': True,
                'explicit_recovery_native_sockets': 1, 'automatic_extra_sockets': 0,
                'same_cache_and_credential_resumed': True, 'native_close_codes': evidence['closes'],
                'native_close_requests': evidence['closeRequests'], 'wait_after_close_seconds': round(elapsed, 3),
                'recovery_ACKs': 0, 'recovery_business_sends': 0, 'false_ready_barriers': 0,
                'visible_state': 'blocked', 'original_UUID_preserved_without_PG_receipt': True,
                'unsent_draft_preserved': True, 'original_cursor_floor_unchanged': 1,
                'registrations_unchanged': True, 'other_profile_live_floor': 3,
                'max_OPEN_per_profile': 1, 'credentials_not_in_URL_or_localStorage': True,
                'real_browser_baseline_red_executed': False, 'production_acceptance': False}
        finally:
            for page in pages:
                with contextlib.suppress(Exception): await page.evaluate('window.__restoreCacheStorage?.()')
                with contextlib.suppress(Exception): await page.close()
            for process in reversed(processes): stop(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--redis-image', default='redis:7-alpine')
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    parser.add_argument('--evidence-dir', type=Path)
    args = parser.parse_args()
    if args.evidence_dir: args.evidence_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    storage = contextlib.nullcontext(args.evidence_dir.resolve()) if args.evidence_dir else tempfile.TemporaryDirectory(prefix='aero-cache-rejection-')
    with storage as tmp:
        directory = Path(tmp)
        with isolated_backend(directory, pg_image=args.pg_image, redis_image=args.redis_image) as base:
            result = asyncio.run(exercise(base, directory, args.chrome))
            result['chrome_version'] = run(args.chrome, '--version').stdout.strip()
            result['postgres_version'] = fixture_sql(directory, 'SHOW server_version')
            result['completed_migrations'] = int(fixture_sql(directory, 'SELECT count(*) FROM _sqlx_migrations WHERE success'))
            (directory / 'result.json').write_text(json.dumps(result, indent=2) + '\n')
            print(json.dumps(result), flush=True)


if __name__ == '__main__': main()
