"""Controlled real Chrome transport outage; server/queue/message ACKs are not mocked."""
import json
from im_ui_controls import condition, input_value, click

OBSERVE_TRANSPORT = '''(() => {
  if (window.__imTransport) return;
  const Native = window.WebSocket;
  const state = window.__imTransport = {sockets: [], created: 0, maxOpen: 0, sessionScope: null, cacheScope: null, initialRooms: [], scopedRooms: []};
  const sample = () => { state.maxOpen = Math.max(state.maxOpen, state.sockets.filter(s => s.readyState === Native.OPEN).length); };
  window.WebSocket = class ObservedSocket extends Native {
    constructor(...args) {
      super(...args);
      if (new URL(String(args[0]), location.href).pathname !== '/ws') return;
      state.created += 1; state.sockets.push(this);
      if (state.sockets.length > 8) state.sockets.shift();
      this.addEventListener('open', sample); this.addEventListener('close', sample);
      this.addEventListener('message', event => {
        if (state.sockets.at(-1) !== this) return;
        let frame; try { frame=JSON.parse(event.data); } catch { return; }
        if(frame.type === 'delivery_scope' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(frame.session_id)) state.sessionScope=frame.session_id;
        if(frame.type === 'delivery_cache_scope' && /^[0-9a-f-]{36}$/.test(frame.cache_id) && frame.session_id===state.sessionScope) state.cacheScope=frame.cache_id;
        if(frame.type === 'delivery_ready' && Array.isArray(frame.rooms)) state.initialRooms=frame.rooms.slice(0,512).map(room=>room.room_id);
        if(frame.type === 'delivery_room_ready' && typeof frame.room_id === 'string' && !state.scopedRooms.includes(frame.room_id)) {
          state.scopedRooms.push(frame.room_id); if(state.scopedRooms.length > 512) state.scopedRooms.shift();
        }
      });
    }
  };
})()'''


async def observe_transport(page):
    # Observation only: inherits the real native constructor, send and listeners.
    # Bounded to eight native sockets, never a production window hook or token log.
    await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': OBSERVE_TRANSPORT})
    await page.evaluate(OBSERVE_TRANSPORT)


async def pause_transport(page):
    await page.command('Network.enable')
    await page.command('Network.emulateNetworkConditions', {'offline': True, 'latency': 0, 'downloadThroughput': -1, 'uploadThroughput': -1})
    # Chromium may retain an already-open WebSocket during network emulation.
    # Close only this owned profile's recorded real /ws socket, no backend trick.
    await page.evaluate('''(() => {
      if (!window.__imTransport) throw new Error('native transport observation missing');
      for (const socket of window.__imTransport.sockets) {
        if (socket.readyState === 0 || socket.readyState === 1) socket.close(4000, 'owned UI smoke outage');
      }
    })()''')
    await condition(page, 'document.querySelector(".connection-banner") && document.querySelector(".connection-banner").dataset.connectionPhase !== "connected" && document.querySelector(".composer textarea")', 'real disconnected transport preserves conversation')


async def resume_transport(page):
    await page.command('Network.emulateNetworkConditions', {'offline': False, 'latency': 0, 'downloadThroughput': -1, 'uploadThroughput': -1})


async def server_rows(page, room):
    return await page.evaluate('''(async () => {
      const response = await fetch(''' + json.dumps(f'/api/rooms/{room}/messages?limit=100') + ''', {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if (!response.ok) throw new Error('authorized head read failed: '+response.status);
      return response.json();
    })()''')


async def exercise_connection(a, b, nonce, *, receipt_message=None, server_cursor=None):
    before_sockets = await b.evaluate('window.__imTransport.created')
    editable = f'UI reconnect editable {nonce}'
    queued_text = f'UI offline original message {nonce}'
    draft = f'UI unsent survives disconnect {nonce}'
    remote = f'UI remote while disconnected {nonce}'
    revised = f'UI revised while disconnected {nonce}'
    await input_value(a, '.composer textarea', editable)
    await a.evaluate('document.querySelector("form.composer").requestSubmit()')
    await condition(b, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(editable) + ')', 'pre-outage real editable message')
    source = await b.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(editable) + ')).dataset.messageId')
    source_row = await a.evaluate('''(async () => {
      const response=await fetch(''' + json.dumps(f'/api/messages/{source}') + ''',{headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if(!response.ok) throw new Error('source read failed'); return response.json();
    })()''')
    room = source_row['room_id']
    await condition(b, '!!window.__imTransport.sessionScope', 'gateway supplied authenticated login-session cursor scope')
    session_scope = await b.evaluate('window.__imTransport.sessionScope')
    await condition(b, '!!window.__imTransport.cacheScope', 'gateway confirmed independent cache scope')
    cache_scope = await b.evaluate('window.__imTransport.cacheScope')
    cursor_expression = '''(() => {
      const value=JSON.parse(localStorage.getItem('aero_cache_delivery_cursors_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':'+encodeURIComponent(window.__imTransport.sessionScope)+':'+encodeURIComponent(window.__imTransport.cacheScope)) || 'null');
      return value?.rooms?.[''' + json.dumps(room) + ''']?.delivery_ordinal ?? null;
    })()'''
    await condition(b, '(' + cursor_expression + ') !== null', 'dynamically joined room establishes a real cursor without reconnect')
    cursor = await b.evaluate(cursor_expression)
    evidence = await b.evaluate('({created:window.__imTransport.created,initial:window.__imTransport.initialRooms,scoped:window.__imTransport.scopedRooms})')
    if evidence['created'] != before_sockets or room in evidence['initial'] or room not in evidence['scoped']:
        raise RuntimeError('new room cursor was not certified by a scoped barrier on the original socket')
    actor = await b.evaluate('localStorage.getItem("aero_pid")')
    if server_cursor is not None:
        import asyncio
        for _ in range(80):
            floor = server_cursor(actor, room, session_scope, cache_scope)
            if floor is not None and floor >= cursor:
                break
            await asyncio.sleep(.1)
        else:
            raise RuntimeError('new room applied cursor did not reach the owned server ledger')
    await input_value(b, '.composer textarea', queued_text)
    await pause_transport(b)
    await condition(b, 'document.querySelector(".composer textarea")?.value === ' + json.dumps(queued_text), 'native outage did not clear draft')
    await b.evaluate('document.querySelector("form.composer").requestSubmit()')
    await condition(b, 'document.querySelector(".connection-pending-summary")?.textContent.includes("等待连接 1")', 'real offline queue is visibly unconfirmed')
    pending = await b.evaluate('''(() => {
      const prefix='aero_pending_delivery_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':item:';
      for(let i=0;i<localStorage.length;i++) {
        const key=localStorage.key(i); if(!key.startsWith(prefix)) continue;
        const item=JSON.parse(localStorage.getItem(key)).item;
        if(item?.blocks?.some(block=>block.content === ''' + json.dumps(queued_text) + ''')) return {id:item.client_message_id, room:item.room_id};
      }
      return null;
    })()''')
    if not pending or pending['room'] != room:
        raise RuntimeError('offline original room/UUID was not durably recorded')
    def is_original(row):
        return row.get('sender_id') == actor and any(block.get('type') == 'text' and block.get('content') == queued_text for block in row.get('blocks', []))
    if any(is_original(row) for row in await server_rows(a, room)):
        raise RuntimeError('offline local queue must not be presented as a committed server message')
    if receipt_message is not None and receipt_message(actor, pending['id'], room):
        raise RuntimeError('offline local UUID already has a server receipt')
    await input_value(b, '.composer textarea', draft)
    # Real authorized PATCH while B has no transport. A UI's normal send supplies
    # the missed new message; both must appear after replay + the bounded head read.
    await a.evaluate('''(async () => {
      const response=await fetch(''' + json.dumps(f'/api/messages/{source}') + ''',{method:'PATCH',headers:{Authorization:'Bearer '+localStorage.getItem('aero_token'),'Content-Type':'application/json'},body:JSON.stringify({blocks:[{type:'text',content:''' + json.dumps(revised) + '''}],expected_version:''' + json.dumps(source_row.get('version')) + '''})});
      if(!response.ok) throw new Error('authorized offline-window edit failed: '+response.status);
    })()''')
    await input_value(a, '.composer textarea', remote)
    await a.evaluate('document.querySelector("form.composer").requestSubmit()')
    await resume_transport(b)
    # Click only when still genuinely offered; the one automatic retry may have
    # already won. Neither branch constructs a new client or bypasses the queue.
    manual = await b.evaluate('[...document.querySelectorAll(".connection-banner button")].some(el=>el.textContent.trim()==="立即重连" && !el.matches(":disabled") && el.getClientRects().length)')
    if manual:
        await click(b, '立即重连')
    await condition(b, 'document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(revised) + ') && document.querySelector(".message-scroll")?.textContent.includes(' + json.dumps(remote) + ')', 'real reconnect replays new message and refreshes edited current head')
    await condition(b, '[...document.querySelectorAll(".message-row")].some(el=>el.textContent.includes(' + json.dumps(queued_text) + ') && !el.querySelector(".message-delivery-status"))', 'original offline send is actually server-confirmed')
    await condition(b, 'document.querySelector(".composer textarea")?.value === ' + json.dumps(draft), 'unsent draft survived recovery without being auto-sent')
    # History's canonical Message DTO deliberately has no client_message_id.
    # Count the exact sender/body in this bounded head, then bind its canonical
    # id to the original UUID through the OWNED isolated ledger when available.
    matches = [row for row in await server_rows(a, room) if is_original(row)]
    if len(matches) != 1:
        raise RuntimeError(f'offline original sender/body must identify one current message, got {len(matches)}')
    canonical = await b.evaluate('[...document.querySelectorAll(".message-row[data-message-id]")].find(el=>el.textContent.includes(' + json.dumps(queued_text) + ') && !el.querySelector(".message-delivery-status")).dataset.messageId')
    if canonical != matches[0]['id']:
        raise RuntimeError('confirmed UI and authorized current head disagree on canonical message')
    if receipt_message is not None and receipt_message(actor, pending['id'], room) != canonical:
        raise RuntimeError('isolated original UUID ledger does not point to the confirmed canonical message')
    await condition(b, '!document.querySelector(".connection-pending-summary")', 'confirmed message clears only its pending projection')
    after = await b.evaluate('''(() => {
      const value=JSON.parse(localStorage.getItem('aero_cache_delivery_cursors_v1:'+encodeURIComponent(localStorage.getItem('aero_pid'))+':'+encodeURIComponent(window.__imTransport.sessionScope)+':'+encodeURIComponent(window.__imTransport.cacheScope)) || 'null');
      return {session:window.__imTransport.sessionScope,cache:window.__imTransport.cacheScope,cursor:value?.rooms?.[''' + json.dumps(room) + ''']?.delivery_ordinal ?? null,maxOpen:window.__imTransport.maxOpen};
    })()''')
    if after['session'] != session_scope or after['cache'] != cache_scope or cursor is None or after['cursor'] is None or after['cursor'] < cursor or after['maxOpen'] > 1:
        raise RuntimeError(f'reconnect cursor/socket evidence invalid: before={cursor}, after={after}')
    # A visible explicit authorized refresh is independent from reconnect and
    # leaves the same scroll owner and unsent draft in place.
    await b.evaluate('window.__imHistory=document.querySelector(".message-scroll")')
    await click(b, '刷新当前消息')
    await condition(b, 'window.__imHistory === document.querySelector(".message-scroll") && window.__imHistory.getAttribute("aria-busy") === "false" && document.querySelector(".composer textarea")?.value === ' + json.dumps(draft), 'manual head refresh preserves scroll owner and draft')
    await input_value(b, '.composer textarea', '')
    return {'controlled_native_outage': True, 'authenticated_session_cursor': True, 'session_scope_preserved_on_reconnect': True, 'cursor_bootstrap_required': False, 'dynamic_scoped_barrier_original_socket': True, 'new_room_server_cursor_verified': server_cursor is not None, 'manual_native_retry': manual, 'current_server_matching_messages': len(matches), 'original_uuid_ledger_verified': receipt_message is not None, 'max_simultaneous_gateway_sockets': after['maxOpen']}
