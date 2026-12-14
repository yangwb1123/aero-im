"""Current group calling through two disposable gateways and native Chrome peers."""
import asyncio
import json
import time

import websockets

from im_browser_smoke import fixture_sql, ulid_uuid
from im_connection_smoke import pause_transport, resume_transport
from im_membership_epoch_browser import select_room
from im_ui_controls import click_when_available, close_dialog, condition, initialize_cache_if_lost, query
from sfu_browser_smoke import wait_for

PANEL = query('[data-group-call-state]')
OBSERVE = '''(() => {
  const log = window.__groupSmoke = {sent: [], received: [], peers: [], streams: [], failures: [], lifecycle: [], retainPeer: null};
  const note = (event, value) => {
    if (log.lifecycle.length < 150) log.lifecycle.push({event, value});
  };
  const failed = (method, error) => {
    if (log.failures.length < 12) log.failures.push({method, name: error?.name || 'Error'});
    throw error;
  };
  const NativePeer = window.RTCPeerConnection;
  window.RTCPeerConnection = class extends NativePeer {
    constructor(...args) {
      try { super(...args); } catch (error) { failed('constructor', error); }
      if (log.peers.length >= 6) throw Error('group smoke peer evidence exceeded');
      log.peers.push(this);
      let gathered = 0;
      const distinct = new Set();
      this.addEventListener('icecandidate', event => {
        if (event.candidate) {
          gathered++;
          if (distinct.size < 128) distinct.add(event.candidate.candidate);
        }
        if (gathered < 5 || gathered === 65 || gathered % 16 === 0 || !event.candidate) {
          note('local candidates', {gathered, distinct: distinct.size});
        }
      });
      this.addEventListener('connectionstatechange', () => note('peer state', this.connectionState));
    }
    addTransceiver(...args) {
      try { return super.addTransceiver(...args); } catch (error) { return failed('addTransceiver', error); }
    }
    createOffer(...args) {
      return super.createOffer(...args).catch(error => failed('createOffer', error));
    }
    setLocalDescription(...args) {
      return super.setLocalDescription(...args).catch(error => failed('setLocalDescription', error));
    }
    setRemoteDescription(...args) {
      note('begin remote description', args[0]?.type);
      return super.setRemoteDescription(...args)
        .then(value => { note('accepted remote description', args[0]?.type); return value; })
        .catch(error => failed('setRemoteDescription', error));
    }
    close() {
      if (log.retainPeer === this) { log.closeRequested = true; return; }
      super.close();
    }
  };
  log.releasePeer = () => {
    if (log.retainPeer) NativePeer.prototype.close.call(log.retainPeer);
    log.retainPeer = null;
  };
  const capture = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
  navigator.mediaDevices.getUserMedia = async constraints => {
    const stream = await capture(constraints);
    log.streams.push(stream);
    return stream;
  };
  const record = (target, data) => {
    let frame;
    try { frame = JSON.parse(data); } catch { return; }
    if (!frame?.type?.startsWith('group_call_') && !frame?.type?.startsWith('call_sfu_') && frame?.type !== 'error') return;
    if (target.length >= 160) return;
    const {type, call_id, room_id, leg_generation, request_id, session_generation, revision} = frame;
    const code = typeof frame.code === 'string' && /^[a-z0-9_]{1,64}$/.test(frame.code) ? frame.code : undefined;
    target.push({type, call_id, room_id, leg_generation, request_id, session_generation, revision, code});
    if (type === 'call_sfu_answer') note('received answer length', typeof frame.sdp === 'string' ? frame.sdp.length : -1);
  };
  const observe = socket => socket.addEventListener('message', event => record(log.received, event.data));
  for (const socket of window.__imTransport.sockets) observe(socket);
  const NativeSocket = window.WebSocket;
  const send = NativeSocket.prototype.send;
  NativeSocket.prototype.send = function(data) {
    if (new URL(this.url).pathname === '/ws') record(log.sent, data);
    return send.call(this, data);
  };
  window.WebSocket = class extends NativeSocket {
    constructor(...args) { super(...args); if (new URL(this.url).pathname === '/ws') observe(this); }
  };
})()'''


async def phase(page, state):
    try:
        await condition(page, f'{PANEL}?.dataset.groupCallState === {json.dumps(state)}', f'group call phase {state}')
    except RuntimeError as error:
        evidence = await page.evaluate(f'''({{
            state: {PANEL}?.dataset.groupCallState, text: {PANEL}?.textContent.slice(0, 280),
            sent: window.__groupSmoke?.sent.slice(-25), received: window.__groupSmoke?.received.slice(-25),
            failures: window.__groupSmoke?.failures, lifecycle: window.__groupSmoke?.lifecycle.slice(-70),
            peers: window.__groupSmoke?.peers.map(peer =>
                [peer.connectionState, peer.iceConnectionState, peer.signalingState])
        }})''')
        raise RuntimeError(f'{error}; group evidence={json.dumps(evidence, ensure_ascii=False)}') from error


async def joined(page):
    result = await page.evaluate('''(() => {
      const sent = window.__groupSmoke.sent.filter(frame => frame.type === 'group_call_join').at(-1);
      return window.__groupSmoke.received.find(frame => frame.type === 'group_call_joined'
        && frame.request_id === sent?.request_id && frame.room_id === sent?.room_id);
    })()''')
    assert result and result['leg_generation'] > 0, 'group join must have the original socket ACK'
    return result


async def media_packets(page, kind, direction='inbound', retained=False):
    return await page.evaluate(f'''(async () => {{
      const log = window.__groupSmoke;
      const peer = {'log.retainPeer' if retained else 'log.peers.at(-1)'};
      if (!peer || peer.signalingState === 'closed') return 0;
      let packets = 0;
      for (const report of (await peer.getStats()).values()) {{
        if (report.type === {json.dumps(direction + '-rtp')} && (report.kind || report.mediaType) === {json.dumps(kind)})
          packets += report.{ 'packetsReceived' if direction == 'inbound' else 'packetsSent' } || 0;
      }}
      return packets;
    }})()''')


async def media_grows(page, kind, direction='inbound', retained=False):
    before = await media_packets(page, kind, direction, retained)
    await wait_for(f'{direction} {kind} RTP packets grow', time.monotonic() + 15,
                   lambda: media_packets(page, kind, direction, retained), lambda packets: packets > before)


async def media_released(page):
    await condition(page, '''window.__groupSmoke.streams.at(-1).getTracks().every(track => track.readyState === 'ended') &&
        window.__groupSmoke.peers.at(-1).connectionState === 'closed' ''', 'group terminal state releases real local tracks and peer')


async def leg_left(directory, call, participant, timeout=15):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        state = fixture_sql(directory, f"SELECT left_at IS NOT NULL FROM call_participants WHERE call_id='{ulid_uuid(call)}' AND participant_id='{ulid_uuid(participant)}'")
        if state == 't':
            return
        await asyncio.sleep(.2)
    raise RuntimeError('exact group call leg did not persist its leave')


async def prove_legacy_control_cannot_touch_group(page, gateway, directory, call, room):
    token = await page.evaluate('localStorage.getItem("aero_token")')
    origin = gateway.replace('http://', 'ws://', 1) + '/ws'
    async with websockets.connect(origin, additional_headers={'Authorization': 'Bearer ' + token}) as socket:
        for frame in (
            {'type': 'call_caption', 'room_id': room, 'call_id': call, 'text': 'ineligible legacy caption', 'is_final': True},
            {'type': 'call_end', 'room_id': room, 'call_id': call},
            {'type': 'ping'},
        ):
            await socket.send(json.dumps(frame))
        for _ in range(64):
            reply = json.loads(await asyncio.wait_for(socket.recv(), timeout=5))
            if reply['type'] == 'pong':
                break
        else:
            raise RuntimeError('legacy sibling never reached its application barrier')
    key = ulid_uuid(call)
    assert fixture_sql(directory, f"SELECT ended_at IS NULL FROM call_sessions WHERE id='{key}'") == 't'
    assert fixture_sql(directory, f"SELECT count(*) FROM call_transcripts WHERE call_id='{key}'") == '0'


async def attach_group_profiles(a, b, gateways):
    for page, origin in ((a, gateways.caller), (b, gateways.callee)):
        await select_room(page, 'UI smoke room')
        await initialize_cache_if_lost(page)
        await page.evaluate(OBSERVE)
        for name in ('microphone', 'camera'):
            await page.command('Browser.setPermission', {'permission': {'name': name}, 'setting': 'granted', 'origin': origin})
        await condition(page, '''new URL(window.__imTransport.sockets.at(-1).url).searchParams.get('group_call') === '1' ''',
                        'current Web negotiates group calling on its sole original socket')


async def exercise_group_crash(a, b, directory, gateways, survivor):
    await attach_group_profiles(a, b, gateways)
    await click_when_available(a, '发起群视频')
    await phase(a, 'active')
    owned = await joined(a)
    call = owned['call_id']
    if survivor:
        await click_when_available(b, '刷新活动群通话')
        await click_when_available(b, '加入群通话')
        await phase(b, 'active')
        assert (await joined(b))['call_id'] == call
        await media_grows(b, 'video')
    alice = await a.evaluate('localStorage.getItem("aero_pid")')
    gateways.crash_caller()
    await phase(a, 'interrupted')
    await media_released(a)
    await leg_left(directory, call, alice, timeout=90)

    def ended():
        return fixture_sql(directory, f"SELECT ended_at IS NOT NULL FROM call_sessions WHERE id='{ulid_uuid(call)}'")

    if survivor:
        assert ended() == 'f', 'an expired remote leg must not terminate a healthy surviving group'
        await phase(b, 'active')
        await media_grows(b, 'video', direction='outbound')
        await click_when_available(b, '离开群通话', PANEL)
        await phase(b, 'ended')
        await media_released(b)
    deadline = time.monotonic() + 15
    while time.monotonic() < deadline and ended() != 't':
        await asyncio.sleep(.25)
    assert ended() == 't', 'the last valid or expired leg must leave persistent group history'
    await click_when_available(b, '通话记录')
    row = query(f'[data-call-history-id="{call}"]')
    await condition(b, f'{row} && !{row}.textContent.includes("尚未结束") && {row}.textContent.includes("字幕与复盘")',
                    'surviving gateway serves the actual persisted call terminal history')
    return {'killed_owned_gateway': True, 'original_group_leg_expired_and_media_released': True,
            'managed_group_terminal_history': True, 'second_gateway_had_active_group_media': survivor,
            'production_acceptance': False}


async def exercise_group_call(a, b, directory, workspace, gateways):
    await attach_group_profiles(a, b, gateways)
    await click_when_available(a, '发起群视频')
    await phase(a, 'active')
    first = await joined(a)
    await click_when_available(b, '刷新活动群通话')
    assert await b.evaluate('window.__groupSmoke.streams.length === 0'), 'discovery must not capture media'
    await click_when_available(b, '加入群通话')
    await phase(b, 'active')
    initial = await joined(b)
    assert (first['call_id'], first['room_id']) == (initial['call_id'], initial['room_id'])
    call = first['call_id']
    await prove_legacy_control_cannot_touch_group(a, gateways.caller, directory, call, first['room_id'])
    for page in (a, b):
        assert await page.evaluate('window.__groupSmoke.streams.at(-1).getAudioTracks().every(track => !track.enabled)')
        await click_when_available(page, '取消群通话麦克风静音', PANEL)
    for page, other in ((a, b), (b, a)):
        participant = await other.evaluate('localStorage.getItem("aero_pid")')
        remote = query(f'[data-group-call-media="remote"][data-group-call-participant="{participant}"]')
        await condition(page, f'{remote}?.srcObject?.getTracks().length > 0', 'current panel binds native media to the precise remote publisher')
        for kind in ('audio', 'video'):
            await media_grows(page, kind)

    bob = await b.evaluate('localStorage.getItem("aero_pid")')
    await click_when_available(b, '离开群通话', PANEL)
    await phase(b, 'ended')
    await media_released(b)
    await leg_left(directory, call, bob)
    await phase(a, 'active')
    await click_when_available(b, '刷新活动群通话')
    await click_when_available(b, '加入群通话')
    await phase(b, 'active')
    next_leg = await joined(b)
    assert next_leg['call_id'] == call and next_leg['leg_generation'] > initial['leg_generation']
    await media_grows(b, 'video')

    await pause_transport(b)
    await phase(b, 'interrupted')
    await media_released(b)
    await leg_left(directory, call, bob)
    before = await b.evaluate('window.__groupSmoke.sent.filter(frame => frame.type === "group_call_join").length')
    await resume_transport(b)
    await condition(b, 'window.__imTransport.maxOpen <= 1 && window.__imTransport.sockets.at(-1)?.readyState === 1', 'original client reconnects with one socket')
    await phase(b, 'interrupted')
    assert await b.evaluate(f'window.__groupSmoke.sent.filter(frame => frame.type === "group_call_join").length === {before}')
    await click_when_available(b, '重新加入群通话', PANEL)
    await phase(b, 'active')
    latest = await joined(b)
    assert latest['call_id'] == call and latest['leg_generation'] > next_leg['leg_generation']
    await media_grows(b, 'video')

    # Temporarily keep the real, previously receiving network peer open even
    # if the application correctly disposes it. The authorized publisher on A
    # remains connected, so stopping B's packet count tests server media cutoff.
    await b.evaluate('window.__groupSmoke.retainPeer = window.__groupSmoke.peers.at(-1)')
    try:
        await media_grows(b, 'video', retained=True)
        await click_when_available(a, '工作区与成员')
        await click_when_available(a, '成员角色与移除')
        member = '[...document.querySelectorAll(".member-list li")].find(el => el.textContent.includes("UI-Bob"))'
        await click_when_available(a, '移除工作区成员', member)
        await condition(a, '!document.querySelector(".member-list")?.textContent.includes("UI-Bob") && document.querySelector(".member-panel")?.textContent.includes("服务器已确认成员变更")', 'real owner commits membership revocation')
        await close_dialog(a)
        await leg_left(directory, call, bob)
        # Wait for the bounded server revalidation and for in-flight media to drain.
        async def settled_packets():
            prior = await media_packets(b, 'video', retained=True)
            await asyncio.sleep(2.0)
            return prior > 0 and prior == await media_packets(b, 'video', retained=True)
        await wait_for('revoked original peer stops receiving real RTP', time.monotonic() + 18, settled_packets, bool)
        await phase(a, 'active')
        await media_grows(a, 'video', direction='outbound')
        await condition(b, f'document.querySelector("select[aria-label=切换工作区]")?.value !== {json.dumps(workspace)} && window.__groupSmoke.closeRequested', 'current Web drops revoked scope and requests native peer disposal')
    finally:
        await b.evaluate('window.__groupSmoke.releasePeer()')
    await media_released(b)
    await click_when_available(a, '离开群通话', PANEL)
    await phase(a, 'ended')
    await media_released(a)
    assert fixture_sql(directory, f"SELECT ended_at IS NOT NULL FROM call_sessions WHERE id='{ulid_uuid(call)}'") == 't'
    await click_when_available(a, '通话记录')
    entry = query(f'[data-call-history-id="{call}"]')
    await condition(a, f'{entry} && !{entry}.textContent.includes("尚未结束") && {entry}.textContent.includes("字幕与复盘")',
                    'the last exact leave persists a terminal history record')
    return {
        'group_discovery_does_not_capture': True,
        'two_gateway_current_web_audio_and_video': True,
        'explicit_leave_keeps_other_owner_active': True,
        'reconnect_requires_explicit_new_leg_for_same_call': True,
        'legacy_sibling_cannot_end_or_caption_managed_group': True,
        'last_owner_leave_has_persisted_terminal_history': True,
        'member_revocation_stops_media_with_native_receiver_retained': True,
        'environment': 'localhost/two-disposable-gateways/Chrome-virtual-devices',
        'production_acceptance': False,
    }
