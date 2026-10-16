"""Current Solid/unique WsClient eligibility-ABA journey, no alternate transport.

Uses the existing two owned Chrome profiles and real authorized governance APIs.
SQL is bounded missing history + observations in THIS disposable database only.
"""
import asyncio
import json

from im_ui_controls import condition, input_value, click_when_available, open_navigation, close_navigation


async def request(page, method, path, body=None):
    return await page.evaluate('''(async () => {
      const response=await fetch(''' + json.dumps(path) + ''', {method:''' + json.dumps(method) + ''',headers:{Authorization:'Bearer '+localStorage.getItem('aero_token'),'Content-Type':'application/json'},
      body:''' + ('undefined' if body is None else 'JSON.stringify(' + json.dumps(body) + ')') + '''});
      if(!response.ok) throw new Error('owned epoch governance HTTP '+response.status);
      return response.status===204 ? null : response.json();
    })()''')


async def select_room(page, name):
    await condition(page, '[...document.querySelectorAll("button")].some(el=>el.textContent.trim()==="刷新房间" && !el.matches(":disabled"))', 'owned room scope load settled')
    await open_navigation(page)
    await click_when_available(page, '刷新房间')
    await condition(page, '[...document.querySelectorAll(".room-list button")].some(el=>el.textContent.includes(' + json.dumps(name) + '))', 'owned epoch room available')
    await page.evaluate('''(() => {const button=[...document.querySelectorAll('.room-list button')].find(el=>el.textContent.includes(''' + json.dumps(name) + '''));
      if(!button || button.closest('[hidden],[inert]') || !button.getClientRects().length) throw new Error('owned epoch room is not visible'); button.click();})()''')
    await close_navigation(page)
    await condition(page, 'document.querySelector(".conversation-header")?.textContent.includes(' + json.dumps(name) + ')', 'owned epoch room selected')


async def exercise_membership_epochs(a, b, nonce, directory, workspace):
    # Late import avoids a dependency cycle in the existing smoke's fixture helpers.
    from im_browser_smoke import fixture_sql, ulid_uuid, observe_delivery_cursor, observe_message_receipt
    if not (directory / 'pg-container.txt').exists():
        raise RuntimeError('epoch browser journey requires this run\'s owned isolated PostgreSQL')
    original = 'UI smoke room'
    name = 'UI epoch channel ' + nonce
    await open_navigation(a)
    await a.evaluate('document.querySelector("button[aria-label=新建房间]").click()')
    await input_value(a, '.new-room-form input', name)
    await a.evaluate('''(() => {const select=document.querySelector('select[aria-label=新房间类型]');select.value='channel';select.dispatchEvent(new Event('change',{bubbles:true}));document.querySelector('.new-room-form').requestSubmit();})()''')
    await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes(' + json.dumps(name) + ')', 'current UI creates actual channel')
    rooms = await request(a, 'GET', '/api/rooms?workspace_id=' + workspace)
    room = next(item['id'] for item in rooms if item.get('name') == name)
    actor = await b.evaluate('localStorage.getItem("aero_pid")')
    owner = await a.evaluate('localStorage.getItem("aero_pid")')
    await request(a, 'PATCH', f'/api/rooms/{room}/channel', {'is_private': False})
    await request(b, 'POST', f'/api/rooms/{room}/join')
    await select_room(b, name)
    await input_value(a, '.composer textarea', 'UI epoch start ' + nonce)
    await a.evaluate('document.querySelector("form.composer").requestSubmit()')
    await condition(b, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps('UI epoch start ' + nonce) + ')', 'epoch baseline applied by current Solid')
    await condition(b, '!!window.__imTransport.sessionScope', 'verified session scope observed')
    sid = await b.evaluate('window.__imTransport.sessionScope')
    await condition(b, '!!window.__imTransport.cacheScope', 'server confirmed cache scope')
    cache = await b.evaluate('window.__imTransport.cacheScope')
    for _ in range(80):
        before = observe_delivery_cursor(directory, actor, room, sid, cache)
        if before is not None:
            break
        await asyncio.sleep(.05)
    else:
        raise RuntimeError('current UI never established baseline PG floor')
    results = []
    for mode in ('membership', 'deactivation'):
        before = observe_delivery_cursor(directory, actor, room, sid, cache)
        created = await b.evaluate('window.__imTransport.created')
        early = f'UI early missing {mode} {nonce}'
        queued = f'UI original queued during epoch recovery {mode} {nonce}'
        await input_value(b, '.composer textarea', queued)
        # Observe actual native close and queue via the SAME visible composer
        # before its original one-second retry; this does not replace send/ACK.
        await b.evaluate('''(() => {
          const socket=window.__imTransport.sockets.at(-1);
          window.__epochJourney={queuedId:null,closed:false,room:''' + json.dumps(room) + ''',replay:[],socket:socket};
          socket.addEventListener('close',()=>queueMicrotask(()=>{
            window.__epochJourney.closed=true;
            document.querySelector('form.composer').requestSubmit();
            const prefix='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';
            for(let i=0;i<localStorage.length;i++) {const key=localStorage.key(i);if(!key.startsWith(prefix))continue;
              const item=JSON.parse(localStorage.getItem(key)).item;
              if(item?.blocks?.some(block=>block.content===''' + json.dumps(queued) + '''))window.__epochJourney.queuedId=item.client_message_id;
            }
          }),{once:true});
          const Native=window.__epochNative=window.WebSocket;
          // Observation inherits the existing observed native transport. No
          // replacement of the original WsClient, reliable queue or listeners.
          window.WebSocket=class EpochObservedSocket extends Native {
            constructor(...args){super(...args);this.addEventListener('message',event=>{
              let frame;try{frame=JSON.parse(event.data);}catch{return;}
              if(frame.type==='message' && frame.message?.room_id===window.__epochJourney.room && frame.seq==null){
                window.__epochJourney.replay.push(frame.delivery_ordinal);
                if(window.__epochJourney.replay.length>512)throw new Error('epoch evidence frame bound exceeded');
              }
            });}
          };
        })()''')
        if mode == 'membership':
            await request(b, 'POST', f'/api/rooms/{room}/leave')
        else:
            await request(a, 'POST', f'/api/workspaces/{workspace}/members/{actor}/deactivate')
        fixture_sql(directory, f"""INSERT INTO messages(id,room_id,sender_id,blocks)
            SELECT gen_random_uuid(),'{ulid_uuid(room)}','{ulid_uuid(owner)}',
              jsonb_build_array(jsonb_build_object('type','text','content',CASE WHEN n=1 THEN '{early}' ELSE 'owned epoch history '||n END))
            FROM generate_series(1,205) AS n;""")
        if mode == 'membership':
            await request(b, 'POST', f'/api/rooms/{room}/join')
        else:
            await request(a, 'POST', f'/api/workspaces/{workspace}/members/{actor}/reactivate')
        # The early gap is older than both head100 and cursorless latest50.
        # This real current-UI send reaches the old socket through outbox/NATS.
        await input_value(a, '.composer textarea', 'UI epoch live ' + mode + nonce)
        await a.evaluate('document.querySelector("form.composer").requestSubmit()')
        await condition(b, 'window.__epochJourney.closed && window.__imTransport.created > ' + str(created), 'server retired old socket and original client reconnected')
        await condition(b, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(early) + ')', 'early missing create applied, not just latest100/50')
        await condition(b, '!!window.__epochJourney.queuedId && [...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes(' + json.dumps(queued) + ') && !el.querySelector(".message-delivery-status"))', 'same original queue UUID actually confirmed after epoch reconnect')
        evidence = await b.evaluate('({session:window.__imTransport.sessionScope,cache:window.__imTransport.cacheScope,maxOpen:window.__imTransport.maxOpen,queuedId:window.__epochJourney.queuedId,replay:window.__epochJourney.replay})')
        if evidence['session'] != sid or evidence['cache'] != cache or evidence['maxOpen'] > 1:
            raise RuntimeError('epoch recovery changed authenticated session or opened parallel gateway sockets')
        # There may be a new queued create as well, but every missing prefix
        # ordinal must be present in the actual database-backfill frames.
        if not set(range(before + 1, before + 207)).issubset(evidence['replay']):
            raise RuntimeError('current UI transport did not replay complete missing prefix across page200')
        canonical = observe_message_receipt(directory, actor, evidence['queuedId'], room)
        if not canonical:
            raise RuntimeError('original queue UUID has no canonical server receipt')
        visible = await b.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(queued) + '))?.dataset.messageId')
        if visible != canonical:
            raise RuntimeError('original reliable UUID was rebuilt or maps to a different visible message')
        for _ in range(80):
            current = observe_delivery_cursor(directory, actor, room, sid, cache)
            if current is not None and current >= before + 206:
                break
            await asyncio.sleep(.05)
        else:
            raise RuntimeError('recovered application ACK never reached this session PG floor')
        await b.evaluate('window.WebSocket=window.__epochNative;delete window.__epochNative')
        results.append({'mode':mode,'early_gap_applied':True,'session_unchanged':True,'max_open':evidence['maxOpen'],
                        'replayed_missing_count':206,'original_queue_uuid_verified':True,'floor_before':before,'floor_after':current})
    await select_room(a, original)
    await select_room(b, original)
    return {'current_solid_membership_epochs': results, 'production_acceptance':False, 'device_sync_acceptance':False}
