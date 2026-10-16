"""Native browser application-rejection recovery on the ORIGINAL WsClient.

One valid, real NATS message is rejected once at the existing required application
boundary. No server JSON, send, ACK, refresh, credentials or wire guard is mocked.
An owned PG page-read lock makes the pre-barrier interval observable; transport
stays online and only production code requests native close/reconnect.
"""
import asyncio
import json
import uuid

from im_ui_controls import condition, input_value
from im_browser_smoke import fixture_sql, ulid_uuid, observe_delivery_cursor, observe_message_receipt
from im_cache_storage_recovery import seed_missing_history
from ws_room_cursor_smoke import held_messages, acquired, blocked_replay


# Same existing registry/application-boundary injection as the admitted native
# red. The Set and every non-target invocation retain original order/functions.
# Map.prototype.get is restored immediately after locating the bounded registry.
INJECTOR = r'''(() => {
  const target=__TARGET__,room=__ROOM__,key=__KEY__;
  const state=window.__applicationRecovery={captured:false,rejections:0,closeCalls:[],sends:[],sockets:[],statuses:[],cacheStates:[]};
  const Native=window.WebSocket,proto=Native.prototype;
  const originalClose=proto.close,originalSend=proto.send,originalGet=Map.prototype.get;
  const stats=new WeakMap();
  function track(socket){const item={index:state.sockets.length,open:false,closed:false,barrier:false,replay:[]};
    stats.set(socket,item);state.sockets.push(item);if(state.sockets.length>4)throw Error('bounded socket evidence exceeded');
    socket.addEventListener('open',()=>{item.open=true});socket.addEventListener('close',e=>{item.closed=true;item.closeCode=e.code});
    socket.addEventListener('message',e=>{let f;try{f=JSON.parse(e.data)}catch{return}
      if(f.type==='delivery_ready')item.barrier=true;
      if(f.type==='message'&&f.seq==null&&f.message?.room_id===room){item.replay.push(f.delivery_ordinal);if(item.replay.length>512)throw Error('bounded replay evidence exceeded')}
    });return item;
  }
  const previous=window.__imTransport.sockets.at(-1),previousStats=track(previous);
  previousStats.open=previous.readyState===1;
  previousStats.barrier=document.querySelector('.delivery-cache-banner')?.dataset.cacheState==='ready';
  window.WebSocket=class extends Native{constructor(...args){super(...args);track(this)}};
  proto.close=function(code,reason){const item={code,before:this.readyState};state.closeCalls.push(item);
    try{const result=originalClose.call(this,code,reason);item.after=this.readyState;return result}
    catch(error){item.error=error.name;item.after=this.readyState;throw error}
  };
  proto.send=function(raw){let f;try{f=JSON.parse(raw)}catch{}
    if(['delivery_ack','send_message','delivery_cache_register','delivery_cache_resume'].includes(f?.type)){
      const item=stats.get(this);const ledger=JSON.parse(localStorage.getItem(key)||'null');
      state.sends.push({type:f.type,socket:item?.index,barrier:item?.barrier,replayed:item?.replay.length,
        ordinal:f.delivery_ordinal,uuid:f.client_message_id,cache:f.cache_id,persisted:ledger?.rooms?.[room]?.delivery_ordinal});
      if(state.sends.length>256)throw Error('bounded sends exceeded');
    }return originalSend.call(this,raw);
  };
  Map.prototype.get=function(k){const result=originalGet.call(this,k);
    if(k==='message'&&result instanceof Set&&this.has('accepted_ready')&&this.has('cache_state')&&this.has('auth_expired')&&!state.captured){
      state.registrySize=result.size;if(result.size!==3){state.fixtureError='unexpected application registry';Map.prototype.get=originalGet;return result}
      const originals=[...result];let rejected=null;result.clear();
      for(const apply of originals)result.add(frame=>{
        if(state.rejections===0&&frame?.type==='message'&&frame.message?.blocks?.some(b=>b.content===target)){
          rejected=frame;state.rejections++;state.rejected={id:frame.message.id,ordinal:frame.delivery_ordinal,seq:frame.seq};
        }
        if(frame===rejected){state.skippedCallbacks=(state.skippedCallbacks||0)+1;return false}return apply(frame);
      });
      for(const [event,list]of [['status',state.statuses],['cache_state',state.cacheStates]]){
        const callbacks=originalGet.call(this,event)||new Set();this.set(event,callbacks);
        callbacks.add(v=>{list.push(v);if(list.length>128)throw Error('bounded state evidence exceeded')});
      }
      state.captured=true;Map.prototype.get=originalGet;
    }return result;
  };
  window.__restoreApplicationRecovery=()=>{Map.prototype.get=originalGet;proto.close=originalClose;proto.send=originalSend;window.WebSocket=Native};
})()'''


async def exercise_application_recovery(a, b, directory, actor, room, original, second, nonce, *, scope, reached):
    floor = observe_delivery_cursor(directory, actor, room, original['session'], original['cache'])
    registrations = fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE session_id='{ulid_uuid(original['session'])}'")
    key = f"aero_cache_delivery_cursors_v1:{actor}:{original['session']}:{original['cache']}"
    created = await a.evaluate('window.__imTransport.created')
    early = 'Early application-retirement gap ' + nonce
    trigger = 'Real native required application rejection ' + nonce
    # Bounded ordered fixture, not purported UI/outbox writes. Early history is
    # absent from A and outside BOTH head100 and the cursorless latest50 seed.
    seed_missing_history(directory, actor, room, early, 'owned application recovery history ')
    assert not await a.evaluate('document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')')
    assert not await b.evaluate('''(async()=>{const r=await fetch(''' + json.dumps(f'/api/rooms/{room}/messages?limit=100') + ''',{headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if(!r.ok)throw Error('owned authorized head100 failed');const rows=await r.json();
      if(rows.length!==100)throw Error('owned head100 must actually contain 100 rows');return rows.some(m=>m.blocks?.some(b=>b.content===''' + json.dumps(early) + '''))})()''')
    await a.evaluate(INJECTOR.replace('__TARGET__', json.dumps(trigger)).replace('__ROOM__', json.dumps(room)).replace('__KEY__', json.dumps(key)))
    try:
        await input_value(b, '.composer textarea', trigger)
        await b.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(a, 'window.__applicationRecovery.rejections===1', 'one valid native message really rejected once')
        # No forced socket close, offline mode or scheduler replacement. Hold
        # only this owned page read after the real rejection, allowing the real
        # original automatic backoff/open/negotiation to reach a known barrier.
        with held_messages(directory) as lock:
            await acquired(lock)
            await blocked_replay(directory)
            await condition(a, 'window.__applicationRecovery.sockets[0].closed && window.__imTransport.created===' + str(created + 1), 'native old socket genuinely closed; ORIGINAL automatic retry opened one successor')
            fault = await a.evaluate('({state:window.__applicationRecovery,states:window.__imTransport.sockets.map(s=>s.readyState),phase:document.querySelector(".connection-banner")?.dataset.connectionPhase,cacheState:document.querySelector(".delivery-cache-banner")?.dataset.cacheState})')
            assert fault['state']['rejections'] == 1 and fault['state']['registrySize'] == 3
            assert fault['state']['sockets'][0]['closed'] and not fault['state']['sockets'][1]['barrier']
            assert fault['state']['closeCalls'] == [{'code': 4002, 'before': 1, 'after': 2}], 'must delegate browser-valid close to native API without exceptions'
            assert fault['phase'] != 'connected' and fault['cacheState'] != 'ready'
            assert not any(f['type'] in ('delivery_ack', 'send_message') for f in fault['state']['sends'])
            assert any(f['type'] == 'delivery_cache_resume' and f['cache'] == original['cache'] for f in fault['state']['sends'])
            assert not any(f['type'] == 'delivery_cache_register' for f in fault['state']['sends'])
            assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == floor
            assert await a.evaluate('JSON.parse(localStorage.getItem(' + json.dumps(key) + ')).rooms[' + json.dumps(room) + '].delivery_ordinal') == floor
            queued = 'Original UUID during application recovery ' + nonce
            await input_value(a, '.composer textarea', queued)
            await a.evaluate('document.querySelector("form.composer").requestSubmit()')
            pending = await a.evaluate('''(()=>{const p='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';
              for(let n=0;n<localStorage.length;n++){const k=localStorage.key(n);if(!k.startsWith(p))continue;const i=JSON.parse(localStorage.getItem(k)).item;
              if(i.blocks?.some(b=>b.content===''' + json.dumps(queued) + '''))return i.client_message_id}return null})()''')
            assert pending
            assert fixture_sql(directory, f"SELECT count(*) FROM message_send_keys WHERE sender_id='{ulid_uuid(actor)}' AND client_message_id='{uuid.UUID(pending)}'") == '0'
            draft = 'Unsent draft across application retirement ' + nonce
            await input_value(a, '.composer textarea', draft)
            # Exact phase/query diagnostics, only this disposable fixture DB.
            graph = json.loads(fixture_sql(directory, """SELECT coalesce(json_agg(json_build_object('pid',pid,'wait',wait_event,'query',left(query,600),
                'blockers',pg_blocking_pids(pid),'db_clock',clock_timestamp())), '[]')::text FROM pg_stat_activity
                WHERE wait_event_type='Lock' AND query ILIKE '%FROM messages%' AND query ILIKE '%ORDER BY delivery_ordinal%'"""))
            assert graph and all(row['blockers'] for row in graph)
            assert not await a.evaluate('window.__applicationRecovery.sends.some(f=>f.type==="delivery_ack"||f.type==="send_message")')
            print('APPLICATION RECOVERY BEFORE BARRIER: ' + json.dumps({'floor': floor, 'native': fault, 'page_read_wait': graph, 'original_UUID': pending}), flush=True)
        await condition(a, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="ready" && document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')', 'real full page200 replay applied early gap before accepted-ready recovery')
        await condition(a, '[...document.querySelectorAll(".message-row[data-message-id]")].some(el=>el.textContent.includes(' + json.dumps(queued) + ')&&!el.querySelector(".message-delivery-status"))', 'original reliable UUID confirmed only after new barrier')
        assert await a.evaluate('document.querySelector(".message-scroll").textContent.includes(' + json.dumps(trigger) + ')')
        restored = await scope(a)
        assert restored['session'] == original['session'] and restored['cache'] == original['cache']
        assert (await scope(b))['cache'] == second['cache']
        assert fixture_sql(directory, f"SELECT count(*) FROM delivery_cache_instances WHERE session_id='{ulid_uuid(original['session'])}'") == registrations
        after = await a.evaluate('window.__applicationRecovery')
        assert after['rejections'] == 1 and len(after['sockets']) == 2
        assert set(range(floor + 1, floor + 207)) == set(after['sockets'][1]['replay'])
        outbound = [f for f in after['sends'] if f['type'] in ('delivery_ack', 'send_message')]
        assert outbound and all(f['socket'] == 1 and f['barrier'] and f['replayed'] == 206 and f['persisted'] >= floor + 206 for f in outbound)
        assert [f['uuid'] for f in outbound if f['type'] == 'send_message'] == [pending]
        canonical = observe_message_receipt(directory, actor, pending, room)
        assert canonical and canonical == await a.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(queued) + ')).dataset.messageId')
        assert fixture_sql(directory, f"SELECT count(*) FROM message_send_keys WHERE sender_id='{ulid_uuid(actor)}' AND client_message_id='{uuid.UUID(pending)}'") == '1'
        assert await a.evaluate('document.querySelector(".composer textarea").value') == draft
        await reached(directory, actor, room, original, floor + 207)
        await reached(directory, actor, room, second, floor + 207)
        assert await a.evaluate('window.__imTransport.created') == created + 1
        for page in (a, b): assert (await scope(page))['maxOpen'] <= 1
        result = {'one_valid_native_application_rejection': True, 'native_client_close_4002': True,
                  'original_automatic_retry_only': True, 'same_session_cache_registrations': True,
                  'old_floor_until_new_barrier': floor, 'complete_replay_before_persist_ACK_original_send': 206,
                  'early_outside_real_head100_latest50_displayed': True, 'rejected_body_replayed_displayed': True,
                  'original_UUID': pending, 'canonical_PG_receipt': canonical, 'unsent_draft_retained': True,
                  'max_OPEN_per_profile': 1, 'no_offline_or_manual_close': True, 'floor_after': floor + 207}
        (directory / 'application-recovery.json').write_text(json.dumps({'result': result, 'native': after, 'page_read_wait': graph}, indent=2) + '\n')
        print('APPLICATION RECOVERY GREEN: ' + json.dumps(result), flush=True)
        await input_value(a, '.composer textarea', '')
        return floor + 207, result
    finally:
        await a.evaluate('window.__restoreApplicationRecovery?.()')
