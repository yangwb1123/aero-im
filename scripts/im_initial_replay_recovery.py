"""Cancel one owned PG resume page and verify current Solid recovers its cache.

Only history fixtures and a query cancellation touch the disposable database.
All browser frames, ACKs, queued sends and subsequent replay remain native/real.
"""
import asyncio
import json

from im_browser_smoke import fixture_sql, observe_delivery_cursor, observe_message_receipt, ulid_uuid
from im_cache_storage_recovery import seed_missing_history
from im_connection_smoke import pause_transport, resume_transport
from im_ui_controls import condition, input_value, click
from ws_room_cursor_smoke import held_messages, acquired, blocked_replay


async def exercise_initial_replay_recovery(page, directory, actor, room, original, nonce, *, scope, reached, page_gate=None):
    floor = observe_delivery_cursor(directory, actor, room, original['session'], original['cache'])
    assert floor is not None
    key = f"aero_cache_delivery_cursors_v1:{actor}:{original['session']}:{original['cache']}"
    read_local_floor = f'JSON.parse(localStorage.getItem({json.dumps(key)}))?.rooms[{json.dumps(room)}]?.delivery_ordinal'
    assert await page.evaluate(read_local_floor) == floor
    await pause_transport(page)
    early = 'Initial resume early history ' + nonce
    seed_missing_history(directory, actor, room, early, 'owned initial resume history ')
    queued = 'Initial resume original queue ' + nonce
    await input_value(page, '.composer textarea', queued)
    await page.evaluate('document.querySelector("form.composer").requestSubmit()')
    pending = await page.evaluate('''(() => {
      const prefix='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';
      for(let i=0;i<localStorage.length;i++) {
        const key=localStorage.key(i); if(!key.startsWith(prefix))continue;
        const item=JSON.parse(localStorage.getItem(key)).item;
        if(item.blocks?.some(block=>block.content===''' + json.dumps(queued) + '''))return item.client_message_id;
      }return null;
    })()''')
    assert pending and observe_message_receipt(directory, actor, pending, room) is None
    draft = 'Unsent initial resume draft ' + nonce
    await input_value(page, '.composer textarea', draft)
    await page.evaluate('''(() => {
      const Native=window.WebSocket;window.__initialReplay=[];
      window.WebSocket=class extends Native {
        constructor(...args){super(...args);const s={ready:false,replayed:[],closed:false,code:null,writes:[]};
          this.resumeEvidence=s;window.__initialReplay.push(s);
          if(window.__initialReplay.length>8)throw Error('resume connection evidence bound');
          this.addEventListener('close',e=>{s.closed=true;s.code=e.code});
          this.addEventListener('message',e=>{let f;try{f=JSON.parse(e.data)}catch{return}
            if(f.type==='delivery_ready')s.ready=true;
            if(f.type==='message'&&f.seq==null&&f.message?.room_id===''' + json.dumps(room) + '''){
              s.replayed.push(f.delivery_ordinal);if(s.replayed.length>1024)throw Error('resume replay evidence bound');
            }
          });
        }
        send(raw){const f=JSON.parse(raw);if(['delivery_ack','send_message'].includes(f.type)){
          this.resumeEvidence.writes.push({type:f.type,ready:this.resumeEvidence.ready,count:this.resumeEvidence.replayed.length});
          if(this.resumeEvidence.writes.length>1024)throw Error('resume write evidence bound');
        }return super.send(raw)}
      };
    })()''')
    await condition(page, 'window.__imTransport.sockets.every(socket=>socket.readyState===3)',
                    'all pre-recovery native sockets fully closed')

    async def reconnect():
        await resume_transport(page)
        manual = await page.evaluate('[...document.querySelectorAll(".connection-banner button")].some(b=>b.textContent.trim()==="立即重连"&&!b.disabled)')
        if manual:
            await click(page, '立即重连')

    prefix_size = 200 if page_gate else 0
    if page_gate:
        page_gate.arm(ulid_uuid(room), floor + prefix_size, prefix_size)
        await reconnect()
        await asyncio.to_thread(page_gate.wait, 8)
        await condition(page, f'window.__initialReplay[0]?.replayed.length === {prefix_size}',
                        'browser received the entire real first page before the second query was released')
        assert await page.evaluate(read_local_floor) == floor
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == floor
        assert observe_message_receipt(directory, actor, pending, room) is None

    with held_messages(directory) as process:
        await acquired(process)
        if page_gate:
            page_gate.release()
        else:
            await reconnect()
        await blocked_replay(directory)
        # The backend is owned by this runner and exactly one blocked page must
        # match. Never cancel a PID from any other container/database.
        pid = fixture_sql(directory, "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%FROM messages%' AND query ILIKE '%ORDER BY delivery_ordinal%';")
        assert pid.isdigit(), 'expected exactly one owned initial resume page'
        assert fixture_sql(directory, f'SELECT pg_cancel_backend({int(pid)});') == 't'
        await condition(page, 'window.__initialReplay[0]?.closed===true', 'failed initial resume must retire its actual native socket', timeout=4)
        failed = await page.evaluate('window.__initialReplay[0]')
        assert failed['code'] == 1011 and not failed['ready'] and not failed['writes']
        assert failed['replayed'] == list(range(floor + 1, floor + prefix_size + 1))
        assert await page.evaluate(read_local_floor) == floor
        assert observe_delivery_cursor(directory, actor, room, original['session'], original['cache']) == floor
    await condition(page, 'document.querySelector(".delivery-cache-banner")?.dataset.cacheState==="ready" && document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')', 'same cache recovers complete initial replay beyond head100', timeout=20)
    await condition(page, '[...document.querySelectorAll(".message-row[data-message-id]")].some(row=>row.textContent.includes(' + json.dumps(queued) + ')&&!row.querySelector(".message-delivery-status"))', 'original queued message confirmed after complete replay')
    binding = await scope(page)
    assert binding['session'] == original['session'] and binding['cache'] == original['cache']
    await reached(directory, actor, room, binding, floor + 206)
    canonical = observe_message_receipt(directory, actor, pending, room)
    assert canonical and canonical == await page.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(row=>row.textContent.includes(' + json.dumps(queued) + ')).dataset.messageId')
    assert await page.evaluate('document.querySelector(".composer textarea").value') == draft
    evidence = await page.evaluate('window.__initialReplay')
    assert len(evidence) >= 2
    resumed = next(item for item in evidence[1:] if item['ready'])
    assert resumed['replayed'] == list(range(floor + 1, floor + 206))
    assert resumed['writes'] and all(item['ready'] and item['count'] == 205 for item in resumed['writes'])
    assert binding['maxOpen'] <= 1
    assert not await page.evaluate('''(async()=>{const response=await fetch(''' + json.dumps(f'/api/rooms/{room}/messages?limit=100') + ''',
      {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if(!response.ok)throw Error('authorized head100 proof failed');
      return (await response.json()).some(m=>m.blocks?.some(b=>b.content===''' + json.dumps(early) + '''))})()''')
    assert not any(event.get('method') == 'Runtime.exceptionThrown' for event in page.events)
    return {'initial_resume_query_cancelled': True, 'cancelled_page': 2 if page_gate else 1,
            'uncommitted_prefix_received': prefix_size, 'failed_socket_retired_without_ready_or_writes': True,
            'same_cache_full_205_replay': True, 'early_outside_real_REST_head100': True,
            'original_queue_receipt_and_draft_preserved': True,
            'max_open_sockets': binding['maxOpen'], 'production_acceptance': False}
