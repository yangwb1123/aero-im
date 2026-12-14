"""Native direct call acceptance in three test-owned Chrome profiles."""
import asyncio
import json
import time

import websockets

from im_browser_smoke import fixture_sql, ulid_uuid
from im_connection_smoke import pause_transport, resume_transport
from im_ui_controls import (
    click,
    click_when_available,
    condition,
    initialize_cache_if_lost,
    open_navigation,
    query,
)
from sfu_browser_smoke import wait_for

PANEL = query('[data-direct-call-state]')
OBSERVE = '''(() => {
  const evidence = window.__directSmoke = {sent:[],received:[],peers:[],streams:[],captures:[],captureAttempts:0};
  const NativePeer = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePeer {
    constructor(...args) {
      super(...args);
      if (evidence.peers.length >= 8) throw Error('direct smoke peer evidence exceeded');
      evidence.peers.push(this);
    }
  };
  const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    evidence.captureAttempts++;
    const audio = constraints.audio?.deviceId?.exact;
    const video = constraints.video?.deviceId?.exact;
    const selected = {audioExact: !!audio, videoExact: !!video, requestsVideo: constraints.video !== false};
    evidence.captures.push(selected);
    const stream = await capture(constraints);
    selected.audioMatches = !!audio && stream.getAudioTracks().some(track => track.getSettings().deviceId === audio);
    selected.videoMatches = !!video && stream.getVideoTracks().some(track => track.getSettings().deviceId === video);
    evidence.streams.push(stream);
    return stream;
  };
  const record = (target, raw) => {
    let frame;
    try { frame = JSON.parse(raw); } catch { return; }
    if (!frame?.type?.startsWith('direct_call_')) return;
    if (target.length >= 256) throw Error('direct smoke signaling evidence exceeded');
    target.push({type:frame.type,call:frame.call_id,request:frame.request_id,room:frame.room_id});
  };
  const observe = socket => socket.addEventListener('message', event => record(evidence.received,event.data));
  for (const socket of window.__imTransport.sockets) observe(socket);
  const NativeSocket = window.WebSocket;
  const send = NativeSocket.prototype.send;
  NativeSocket.prototype.send = function(raw) {
    if (new URL(this.url).pathname === '/ws') record(evidence.sent,raw);
    return send.call(this,raw);
  };
  window.WebSocket = class extends NativeSocket {
    constructor(...args) { super(...args); if (new URL(this.url).pathname === '/ws') observe(this); }
  };
})()'''


async def phase(page, state):
    try:
        await condition(page, f'{PANEL}?.dataset.directCallState === {json.dumps(state)}', f'direct call phase {state}')
    except RuntimeError as error:
        data = await page.evaluate(f'''({{
          phase:{PANEL}?.dataset.directCallState,
          panel:{PANEL}?.textContent.slice(0,240),
          send:window.__directSmoke?.sent.map(frame=>frame.type),
          received:window.__directSmoke?.received.map(frame=>frame.type),
          captureAttempts:window.__directSmoke?.captureAttempts,
          peers:window.__directSmoke?.peers.map(peer=>peer.connectionState)
        }})''')
        raise RuntimeError(f'{error}; direct call evidence={json.dumps(data, ensure_ascii=False)}') from error


async def select_direct_room(page):
    await open_navigation(page)
    await page.evaluate('''(() => {
      const select = document.querySelector('select[aria-label=切换工作区]');
      select.value = '00000000000000000000000000';
      select.dispatchEvent(new Event('change',{bubbles:true}));
    })()''')
    direct = query('.room-list section[aria-label="私聊"] button')
    await condition(page, f'{direct}', 'authenticated default workspace exposes the direct room')
    await page.evaluate(f'{direct}.click()')
    await initialize_cache_if_lost(page)
    await condition(page, '''[...document.querySelectorAll('button')].some(button =>
      button.textContent.trim()==='语音通话'&&!button.disabled)''', 'current direct room offers audio call')


async def packets(page, kind):
    return await page.evaluate('''(async () => {
      const peer=window.__directSmoke.peers.find(pc=>pc.connectionState==='connected');
      if (!peer) return 0;
      let count=0;
      for (const report of (await peer.getStats()).values()) {
        if (report.type==='inbound-rtp' && (report.kind||report.mediaType)===''' + json.dumps(kind) + ''')
          count+=report.packetsReceived||0;
      }
      return count;
    })()''')


async def prove_media(a, b, kind):
    for page in (a, b):
        start = await packets(page, kind)
        await wait_for(f'real incoming {kind} packets grow', time.monotonic() + 15,
                       lambda: packets(page, kind), lambda count: count > max(0, start))


async def expect_end(directory, call_id, reason=None, timeout=12):
    value = ulid_uuid(call_id)
    stop_at = time.monotonic() + timeout
    while time.monotonic() < stop_at:
        row = fixture_sql(directory, f"SELECT end_reason FROM call_sessions WHERE id='{value}' AND ended_at IS NOT NULL")
        if row:
            assert reason is None or row == reason, f'expected terminal reason {reason}, received {row}'
            return
        await asyncio.sleep(.25)
    raise RuntimeError('managed direct call did not commit a terminal state')


async def original_call(page):
    signal = await page.evaluate('''(() => {
      const start=window.__directSmoke.sent.filter(frame=>frame.type==='direct_call_start').at(-1);
      const ack=window.__directSmoke.received.find(frame=>frame.type==='direct_call_started'
        && frame.request===start?.request && frame.room===start?.room);
      return ack?.call;
    })()''')
    assert signal, 'the original invitation needs a correlated gateway ACK'
    return signal


async def legacy_barrier(socket):
    await socket.send(json.dumps({'type': 'ping'}))
    for _ in range(64):
        frame = json.loads(await asyncio.wait_for(socket.recv(), timeout=5))
        assert not frame.get('type', '').startswith('direct_call_'), 'legacy socket received a new direct signal'
        if frame['type'] == 'welcome':
            assert 'direct_call_v1' not in (frame.get('capabilities') or [])
        if frame['type'] == 'pong':
            return
    raise RuntimeError('legacy socket did not reach the bounded ping barrier')


async def choose_native_input(page, label, scope='document'):
    before = await page.evaluate('window.__directSmoke.captureAttempts')
    await click_when_available(page, '通话设备', scope)
    choose = '''(() => {
      const select = [...document.querySelectorAll('[role=dialog] label')]
        .find(label => label.querySelector('span')?.textContent === ''' + json.dumps(label) + ''')?.control;
      const option = select && [...select.options].find(option => !option.disabled && /^\\d+$/.test(option.value));
      if (!option) return false;
      select.value = option.value;
      select.dispatchEvent(new Event('change', {bubbles: true}));
      return select.value === option.value;
    })()'''
    await wait_for(f'Chrome enumerates an explicit {label}', time.monotonic() + 15, lambda: page.evaluate(choose), bool)
    await click_when_available(page, '关闭设备选择')
    assert await page.evaluate('window.__directSmoke.captureAttempts') == before, 'device choice must never acquire media'


async def exercise_direct_call(caller, callee, sibling, directory, gateways):
    assert not await caller.evaluate('''[...document.querySelectorAll('button')]
      .some(button=>button.textContent.trim()==='语音通话')'''), 'group room must not expose P2P'
    await click(callee, '工作区与成员')
    action = query('button[aria-label="与 UI-Alice 私聊"]')
    await condition(callee, action, 'directory offers a real direct conversation')
    await callee.evaluate(action + '.click()')
    await condition(callee, '!document.querySelector("[role=dialog]")', 'callee opens canonical direct room')
    await initialize_cache_if_lost(callee)

    # Same real JWT and session in a second owned profile. The test requires
    # socket ownership even when the two authenticated login IDs are identical.
    session = await callee.evaluate('''Object.fromEntries(['aero_token','aero_refresh','aero_pid']
      .map(key=>[key,localStorage.getItem(key)]))''')
    assert all(session.values())
    await sibling.evaluate('for(const [key,value] of Object.entries(' + json.dumps(session) + '))localStorage.setItem(key,value)')
    await sibling.command('Page.reload')
    await condition(sibling, 'document.querySelector(".chat-page")', 'second profile restores the same authenticated callee session')
    await select_direct_room(caller)
    await select_direct_room(sibling)
    for page, origin in ((caller, gateways.caller), (callee, gateways.callee), (sibling, gateways.callee)):
        await page.evaluate(OBSERVE)
        await condition(page, '''new URL(window.__imTransport.sockets.at(-1).url).searchParams.get('direct_call')==='1' ''',
                        'the current application negotiated on its only original socket')
        for name in ('microphone', 'camera'):
            await page.command('Browser.setPermission', {'permission': {'name': name}, 'setting': 'granted', 'origin': origin})

    await caller.command('Browser.setPermission', {'permission': {'name': 'microphone'}, 'setting': 'denied', 'origin': gateways.caller})
    await click_when_available(caller, '语音通话')
    await phase(caller, 'failed')
    assert await caller.evaluate('window.__directSmoke.captures.length === 1 && !window.__directSmoke.captures[0].audioExact && !window.__directSmoke.captures[0].requestsVideo')
    assert await caller.evaluate('window.__directSmoke.sent.every(frame=>frame.type!=="direct_call_start")')
    await click_when_available(caller, '关闭通话提示', PANEL)
    await caller.command('Browser.setPermission', {'permission': {'name': 'microphone'}, 'setting': 'granted', 'origin': gateways.caller})

    legacy_url = gateways.callee.replace('http://', 'ws://', 1) + '/ws'
    async with websockets.connect(legacy_url, additional_headers={'Authorization': 'Bearer ' + session['aero_token']}) as legacy:
        await legacy_barrier(legacy)
        await click_when_available(caller, '语音通话')
        await phase(callee, 'incoming')
        await phase(sibling, 'incoming')
        # This socket shares the exact callee account and gateway with both
        # ringing profiles, and remains connected through an application pong.
        await legacy_barrier(legacy)
    assert await callee.evaluate('window.__directSmoke.captureAttempts===0')
    attempt = await original_call(caller)
    await click_when_available(callee, '拒绝通话', PANEL)
    await phase(caller, 'ended')
    await expect_end(directory, attempt)
    for page in (caller, callee, sibling):
        await click_when_available(page, '关闭通话提示', PANEL)

    await choose_native_input(caller, '通话摄像头')
    await caller.command('Browser.setPermission', {'permission': {'name': 'camera'}, 'setting': 'denied', 'origin': gateways.caller})
    before_denial = await caller.evaluate('window.__directSmoke.captureAttempts')
    await click_when_available(caller, '视频通话')
    await phase(caller, 'failed')
    assert await caller.evaluate('window.__directSmoke.captures.at(-1).videoExact')
    assert await caller.evaluate('window.__directSmoke.captureAttempts') == before_denial + 1
    assert await caller.evaluate('window.__directSmoke.sent.filter(frame=>frame.type==="direct_call_start").length===1')
    await click_when_available(caller, '关闭通话提示', PANEL)
    await caller.command('Browser.setPermission', {'permission': {'name': 'camera'}, 'setting': 'granted', 'origin': gateways.caller})
    await choose_native_input(caller, '通话摄像头')

    await click_when_available(caller, '视频通话')
    await phase(callee, 'incoming')
    await phase(sibling, 'incoming')
    assert await callee.evaluate('window.__directSmoke.captureAttempts===0')
    connected = await original_call(caller)
    assert connected != attempt
    await choose_native_input(callee, '通话麦克风', PANEL)
    await click_when_available(callee, '接听通话', PANEL)
    await phase(caller, 'active')
    await phase(callee, 'active')
    await phase(sibling, 'ended')
    assert await sibling.evaluate('window.__directSmoke.captureAttempts===0')
    assert await caller.evaluate('window.__directSmoke.captures.at(-1).videoMatches')
    assert await callee.evaluate('window.__directSmoke.captures.at(-1).audioMatches')
    await prove_media(caller, callee, 'audio')
    await prove_media(caller, callee, 'video')

    await click_when_available(caller, '将麦克风静音', PANEL)
    await condition(caller, 'window.__directSmoke.streams.at(-1).getAudioTracks().every(track=>!track.enabled)', 'real local audio track muted')
    await click_when_available(caller, '取消麦克风静音', PANEL)
    await condition(caller, 'window.__directSmoke.streams.at(-1).getAudioTracks().every(track=>track.enabled)', 'real local audio track unmuted')

    await pause_transport(sibling)
    assert fixture_sql(directory, f"SELECT ended_at IS NULL FROM call_sessions WHERE id='{ulid_uuid(connected)}'") == 't'
    await prove_media(caller, callee, 'video')
    await pause_transport(caller)
    await expect_end(directory, connected)
    await phase(callee, 'ended')
    for page in (caller, callee):
        await condition(page, 'window.__directSmoke.streams.every(stream=>stream.getTracks().every(track=>track.readyState==="ended")) && '
                        'window.__directSmoke.peers.every(peer=>peer.connectionState==="closed")',
                        'terminal state releases original RTCPeerConnection and media tracks')
    await resume_transport(caller)
    await condition(caller, 'window.__imTransport.maxOpen<=1 && window.__imTransport.sockets.at(-1)?.readyState===1',
                    'normal WebSocket resumes without parallel sockets')
    assert await caller.evaluate('window.__directSmoke.sent.filter(frame=>frame.type==="direct_call_start").length===2')
    for page in (caller, callee):
        await click_when_available(page, '关闭通话提示', PANEL)
    await click_when_available(caller, '语音通话')
    await phase(callee, 'incoming')
    assert await caller.evaluate('!window.__directSmoke.captures.at(-1).requestsVideo'), 'voice calls must ignore an explicit camera'
    hung_up = await original_call(caller)
    assert hung_up not in (attempt, connected)
    await click_when_available(callee, '接听通话', PANEL)
    await phase(caller, 'active')
    await phase(callee, 'active')
    await prove_media(caller, callee, 'audio')
    await click_when_available(caller, '结束通话', PANEL)
    await expect_end(directory, hung_up, reason='hangup')
    for page in (caller, callee):
        await phase(page, 'ended')
        await click_when_available(page, '关闭通话提示', PANEL)

    await click_when_available(caller, '语音通话')
    await phase(callee, 'incoming')
    crash_call = await original_call(caller)
    assert crash_call not in (attempt, connected, hung_up)
    await click_when_available(callee, '接听通话', PANEL)
    await phase(caller, 'active')
    await phase(callee, 'active')
    await prove_media(caller, callee, 'audio')

    # Freeze the other renderer so a peer-media failure cannot send a client
    # hangup on our behalf. Only the live gateway's lease worker can finalize.
    await callee.command('Page.setWebLifecycleState', {'state': 'frozen'})
    try:
        gateways.crash_caller()
        await expect_end(directory, crash_call, reason='timeout', timeout=120)
        claim = ulid_uuid(crash_call)
        for _ in range(80):
            if fixture_sql(directory, f"SELECT delivered_at IS NOT NULL FROM direct_call_terminal_outbox WHERE call_id='{claim}'") == 't':
                break
            await asyncio.sleep(.1)
        else:
            raise RuntimeError('surviving gateway did not relay the persisted timeout state')
    finally:
        await callee.command('Page.setWebLifecycleState', {'state': 'active'})
    await condition(callee, 'window.__directSmoke.streams.every(stream=>stream.getTracks().every(track=>track.readyState==="ended")) && '
                    'window.__directSmoke.peers.every(peer=>peer.connectionState==="closed")',
                    'surviving browser releases media after gateway crash')
    await click_when_available(callee, '通话记录')
    records = {attempt: '已拒绝', connected: '信令连接断开', hung_up: '已挂断', crash_call: '通话连接超时'}
    await condition(callee, '''Object.entries(''' + json.dumps(records, ensure_ascii=False) + ''').every(([id,reason]) =>
      [...document.querySelectorAll('[data-call-history-id]')].find(row=>row.dataset.callHistoryId===id)?.textContent.includes(reason))''',
                    'current direct-call history displays persisted results across the two gateways')
    await click_when_available(callee, '关闭通话记录')
    return {
        'permission_denial_does_not_send_invite': True,
        'explicit_native_devices_used_by_outgoing_and_incoming_calls': True,
        'chooser_does_not_capture_and_selected_camera_denial_does_not_retry': True,
        'incoming_does_not_capture_until_accepted': True,
        'decline_is_durable': True,
        'caller_ack_is_correlated': True,
        'legacy_socket_isolated_from_direct_signaling': True,
        'both_profiles_receive_actual_audio_and_video': True,
        'non_owner_callee_disconnect_does_not_end_call': True,
        'owner_disconnect_ends_call_and_releases_native_media': True,
        'manual_redial_creates_new_call': True,
        'explicit_hangup_is_durable_and_ends_both_panels': True,
        'other_gateway_finalizes_and_relays_crashed_owner_after_lease': True,
        'current_web_shows_all_persisted_call_results': True,
        'environment': 'localhost/two-disposable-gateways/Chrome-virtual-devices',
        'production_acceptance': False,
    }
