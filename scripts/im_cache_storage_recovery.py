"""Real current-entry storage-failure recovery, never a transport outage/mock.

Only the exact owned cache-ledger key fails. Reliable queue storage, HTTP,
WebSocket send/receive, PG/outbox/NATS and application callbacks stay real.
"""
import asyncio
import json
import time
import uuid

from im_ui_controls import condition, input_value, click
from im_browser_smoke import fixture_sql, ulid_uuid, observe_delivery_cursor, observe_message_receipt


def seed_missing_history(directory, actor, room, early, prefix, count=205):
    """Ordered ULID-shaped IDs, like real creates, not random UUID chronology.

    The REST head is id-ordered while delivery replay is ordinal-ordered. Random
    UUIDs could put the 'early' body in head100 and invalidate this proof.
    """
    assert 1 <= count <= 205
    previous = fixture_sql(directory, f"SELECT id FROM messages WHERE room_id='{ulid_uuid(room)}' ORDER BY id DESC LIMIT 1")
    previous_ms = uuid.UUID(previous).int >> 80 if previous else 0
    for _ in range(100):
        milliseconds = time.time_ns() // 1_000_000
        if milliseconds > previous_ms:
            break
        time.sleep(.002)
    else:
        raise RuntimeError('owned fixture clock did not pass previous message ID')
    rows = []
    for n in range(count):
        identity = uuid.UUID(int=(milliseconds << 80) | n)
        text = (early if n == 0 else prefix + str(n + 1)).replace("'", "''")
        rows.append(f"('{identity}','{ulid_uuid(room)}','{ulid_uuid(actor)}',jsonb_build_array(jsonb_build_object('type','text','content','{text}')))")
    fixture_sql(directory, 'INSERT INTO messages(id,room_id,sender_id,blocks) VALUES ' + ','.join(rows))


async def exercise_storage_recovery(a, b, directory, actor, room, original, second, nonce, *, scope, reached):
    floor = observe_delivery_cursor(directory, actor, room, original['session'], original['cache'])
    registrations = fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE session_id='{ulid_uuid(original['session'])}'")
    key = f"aero_cache_delivery_cursors_v1:{actor}:{original['session']}:{original['cache']}"
    # Observation delegates to the original native socket; no frames are changed.
    await a.evaluate('''(() => {
      const Native=window.WebSocket;
      window.__storageReplay=[]; window.__storageSends=[];
      window.WebSocket=class extends Native {
        constructor(...args){super(...args);this.barrierSeen=false;this.replayed=0;
          this.addEventListener('message',e=>{let f;try{f=JSON.parse(e.data)}catch{return}
            if(f.type==='delivery_ready')this.barrierSeen=true;
            if(f.type==='message'&&f.seq==null&&f.message?.room_id===''' + json.dumps(room) + '''){
              this.replayed++;window.__storageReplay.push(f.delivery_ordinal);
              if(window.__storageReplay.length>1024)throw Error('bounded storage replay evidence exceeded');
            }
          });
        }
        send(raw){const f=JSON.parse(raw);
          if(f.type==='delivery_ack'||f.type==='send_message'){
            window.__storageSends.push({type:f.type,ordinal:f.delivery_ordinal,ready:this.barrierSeen,replayed:this.replayed});
            if(window.__storageSends.length>1024)throw Error('bounded storage send evidence exceeded');
          }
          return super.send(raw);
        }
      };
      const nativeSet=Storage.prototype.setItem;
      window.__cacheStorageFault={enabled:true,failures:0,saved:localStorage.getItem(''' + json.dumps(key) + ''')};
      Storage.prototype.setItem=function(k,v){
        if(window.__cacheStorageFault.enabled&&k===''' + json.dumps(key) + '''){
          window.__cacheStorageFault.failures++;throw new DOMException('owned cache ledger write unavailable','QuotaExceededError');
        }
        return nativeSet.call(this,k,v);
      };
      window.__restoreCacheStorage=()=>{Storage.prototype.setItem=nativeSet};
    })()''')
    try:
        trigger = 'Live ledger storage failure ' + nonce
        await input_value(b, '.composer textarea', trigger)
        await b.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(a, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(trigger) + ') && window.__cacheStorageFault.failures>0', 'live body applied, exact cache ledger write really failed')
        await reached(directory, actor, room, second, floor + 1)
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == floor
        assert await a.evaluate('localStorage.getItem(' + json.dumps(key) + ')===window.__cacheStorageFault.saved')
        diagnostic = await a.evaluate('({state:document.querySelector(".delivery-cache-banner")?.dataset.cacheState,open:window.__imTransport.sockets.filter(s=>s.readyState===1).length,failures:window.__cacheStorageFault.failures})')
        print('REAL STORAGE FAILURE (before visible recovery): ' + json.dumps(diagnostic), flush=True)
        # This is deliberately the red-first assertion on the unmodified client:
        # storage is healthy again, but the page must expose same-cache recovery.
        await a.evaluate('window.__cacheStorageFault.enabled=false')
        await condition(a, '[...document.querySelectorAll(".delivery-cache-banner button")].some(el=>el.textContent.trim()==="存储恢复后重连"&&!el.matches(":disabled")&&el.getClientRects().length)', 'storage restored: visible SAME-cache recovery action', timeout=4)
        assert await a.evaluate('document.querySelector(".delivery-cache-banner").dataset.cacheState') == 'storage_blocked'
        assert not await a.evaluate('[...document.querySelectorAll(".connection-banner button")].some(el=>el.textContent.trim()==="立即重连")')
        assert await a.evaluate('document.querySelector(".connection-banner")?.dataset.connectionPhase') != 'connected'
        await condition(a, 'window.__imTransport.sockets.every(s=>s.readyState===3)', 'failed original socket fully closed before explicit retry')
        created = await a.evaluate('window.__imTransport.created')
        await asyncio.sleep(1.2)
        assert await a.evaluate('window.__imTransport.created') == created
        # One explicit failed attempt, double activation cannot create a second
        # socket; sustained storage failure must not cause an automatic loop.
        await a.evaluate('window.__cacheStorageFault.enabled=true')
        await a.evaluate('''(() => {const b=[...document.querySelectorAll('.delivery-cache-banner button')].find(el=>el.textContent.trim()==='存储恢复后重连');b.click();b.click()})()''')
        await condition(a, 'window.__imTransport.created===' + str(created + 1) + ' && document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="storage_blocked" && window.__imTransport.sockets.every(s=>s.readyState===3)', 'one attempted recovery reblocks on persistent write failure')
        await asyncio.sleep(1.2)
        assert await a.evaluate('window.__imTransport.created') == created + 1
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == floor
        assert not await a.evaluate('window.__storageSends.some(f=>f.type==="delivery_ack"||f.type==="send_message")')
        early = 'Early storage-blocked missing ' + nonce
        seed_missing_history(directory, actor, room, early, 'owned blocked storage history ')
        assert not await a.evaluate('document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')')
        remote = 'B unaffected storage-blocked live ' + nonce
        await input_value(b, '.composer textarea', remote)
        await b.evaluate('document.querySelector("form.composer").requestSubmit()')
        await reached(directory, actor, room, second, floor + 207)
        assert not await b.evaluate('''(async()=>{const response=await fetch(''' + json.dumps(f'/api/rooms/{room}/messages?limit=100') + ''',{headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
          if(!response.ok)throw Error('authorized head100 proof failed');return (await response.json()).some(m=>m.blocks?.some(b=>b.content===''' + json.dumps(early) + '''))})()''')
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == floor
        queued = 'Original UUID while ledger blocked ' + nonce
        await input_value(a, '.composer textarea', queued)
        await a.evaluate('document.querySelector("form.composer").requestSubmit()')
        pending = await a.evaluate('''(() => {const p='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';
          for(let n=0;n<localStorage.length;n++){const k=localStorage.key(n);if(!k.startsWith(p))continue;const i=JSON.parse(localStorage.getItem(k)).item;
          if(i.blocks?.some(b=>b.content===''' + json.dumps(queued) + '''))return i.client_message_id}return null})()''')
        assert pending and observe_message_receipt(directory, actor, pending, room) is None
        draft = 'Unsent draft through storage recovery ' + nonce
        await input_value(a, '.composer textarea', draft)
        await a.evaluate('window.__cacheStorageFault.enabled=false;window.__storageReplay=[];window.__storageSends=[]')
        await click(a, '存储恢复后重连')
        await condition(a, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="ready" && document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')', 'same cache complete page200 replay really displays early missing body')
        await condition(a, '[...document.querySelectorAll(".message-row[data-message-id]")].some(el=>el.textContent.includes(' + json.dumps(queued) + ')&&!el.querySelector(".message-delivery-status"))', 'original queued UUID is truly server confirmed after full barrier')
        restored = await scope(a)
        assert restored['session'] == original['session'] and restored['cache'] == original['cache']
        assert (await scope(b))['cache'] == second['cache']
        assert fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE session_id='{ulid_uuid(original['session'])}'") == registrations
        assert await a.evaluate('window.__imTransport.created') == created + 2
        replay = await a.evaluate('window.__storageReplay')
        assert set(range(floor + 1, floor + 208)).issubset(replay)
        sends = await a.evaluate('window.__storageSends')
        assert sends and all(item['ready'] and item['replayed'] >= 207 for item in sends)
        canonical = observe_message_receipt(directory, actor, pending, room)
        assert canonical and canonical == await a.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(queued) + ')).dataset.messageId')
        assert await a.evaluate('document.querySelector(".composer textarea").value') == draft
        await reached(directory, actor, room, original, floor + 208)
        await reached(directory, actor, room, second, floor + 208)
        for page in (a, b):
            assert (await scope(page))['maxOpen'] <= 1
        await input_value(a, '.composer textarea', '')
        result = {'live_exact_ledger_failure': True, 'same_cache_session_preserved': True, 'registrations_unchanged': True,
                  'no_auto_retry_loop': True, 'persistent_failure_explicit_single_attempt': True,
                  'complete_replay_before_ACK_and_original_send': 207, 'early_body_displayed': True, 'early_outside_real_REST_head100': True,
                  'original_UUID_PG_receipt_verified': True, 'unsent_draft_preserved': True,
                  'B_floor_independent': True, 'max_OPEN_per_profile': 1, 'floor_before': floor, 'floor_after': floor + 208}
        print('STORAGE RECOVERY GREEN: ' + json.dumps(result), flush=True)
        return floor + 208, result
    finally:
        await a.evaluate('window.__restoreCacheStorage?.()')
