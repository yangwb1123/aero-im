#!/usr/bin/env python3
"""Fresh isolated Chrome acceptance of the current Solid public live player."""
import argparse
import asyncio
import contextlib
import json
from pathlib import Path
import secrets
import subprocess
import tempfile
import time
from urllib.parse import urlsplit
from uuid import uuid4

from im_browser_smoke import fixture_sql, ulid_uuid
from im_membership_epoch_browser import request
from im_ui_backend import isolated_backend, stop
from im_ui_controls import click_when_available, condition, input_value, lose_committed_write_response, query, register
from sfu_browser_smoke import create_page, wait_for, wait_for_devtools_port
from whep_browser_smoke import publisher_command

PLAYER = query('video[data-live-player]')
TONE_HZ = 510


def hls_ingest_command(ffmpeg, url, muxer):
    return [ffmpeg, '-hide_banner', '-nostdin', '-loglevel', 'error',
            '-re', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30',
            '-re', '-f', 'lavfi', '-i', f'sine=frequency={TONE_HZ}:sample_rate=48000',
            '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-profile:v', 'baseline',
            '-pix_fmt', 'yuv420p', '-g', '30', '-keyint_min', '30', '-sc_threshold', '0',
            '-c:a', 'aac', '-b:a', '96k', '-f', muxer, url]


async def wait_for_live(owner, stream_id, child):
    async def status():
        if child.poll() is not None:
            raise RuntimeError('the owned FFmpeg publisher exited before the live transition')
        return (await request(owner, 'GET', f'/api/streams/{stream_id}'))['status']
    await wait_for('real publisher transitions its stream to live', time.monotonic() + 20, status, lambda state: state == 'live')


async def decoded_video(viewer):
    try:
        await condition(viewer, f'{PLAYER}?.videoWidth >= 320 && {PLAYER}.getVideoPlaybackQuality().totalVideoFrames > 0',
                        'the current Solid player decodes actual video frames', timeout=26)
    except RuntimeError as error:
        requests, failures = [], []
        for event in viewer.events:
            params = event.get('params', {})
            if event.get('method') == 'Network.responseReceived':
                response = params['response']
                path = urlsplit(response['url']).path
                if path.startswith(('/hls/', '/assets/hls', '/whep/')):
                    requests.append((path.split('/')[-1] if not path.startswith('/whep/') else 'whep', response['status'], response['mimeType']))
            elif event.get('method') == 'Network.loadingFailed':
                failures.append((params.get('type'), params['errorText'], params.get('blockedReason')))
        detail = await viewer.evaluate('({media:window.__liveSmoke.mediaErrors,webrtc:window.__liveSmoke.webrtc})')
        raise RuntimeError(f'{error}; requests={requests[-20:]}; network={failures[-10:]}; media={detail}') from error
    def sample():
        return viewer.evaluate(f'({{time:{PLAYER}.currentTime, frames:{PLAYER}.getVideoPlaybackQuality().totalVideoFrames}})')
    before = await sample()
    await wait_for('video time and decoded frames advance', time.monotonic() + 12, sample,
                   lambda current: current['time'] > before['time'] + .5 and current['frames'] > before['frames'] + 3)


async def verify_aac(viewer):
    await click_when_available(viewer, '打开直播声音')
    await viewer.evaluate(f'''(async () => {{
      const audio = new AudioContext();
      const source = audio.createMediaElementSource({PLAYER});
      const analyser = audio.createAnalyser(); analyser.fftSize = 8192;
      source.connect(analyser);
      window.__liveSmoke.audio = {{audio, analyser}};
      await audio.resume();
    }})()''')
    expression = f'''(() => {{
      const {{audio, analyser}} = window.__liveSmoke.audio;
      const spectrum = new Float32Array(analyser.frequencyBinCount);
      analyser.getFloatFrequencyData(spectrum);
      const bin = Math.round({TONE_HZ} * analyser.fftSize / audio.sampleRate);
      let peak = -Infinity, noise = -Infinity;
      for (let i = 1; i < spectrum.length; i++) {{
        if (Math.abs(bin-i) <= 2) peak = Math.max(peak, spectrum[i]);
        else if (Math.abs(bin-i) > 6 && Math.abs(i-2*bin) > 2) noise = Math.max(noise, spectrum[i]);
      }}
      return audio.state === 'running' && peak > -50 && peak > noise + 12;
    }})()'''
    try:
        await condition(viewer, expression, 'decoded AAC carries the actual FFmpeg test tone')
    finally:
        await viewer.evaluate('window.__liveSmoke.audio.audio.close()')


async def create_current_stream(owner, directory, protocol):
    await click_when_available(owner, '管理我的直播')
    await input_value(owner, '.creator-live-form input', f'Live {protocol} test')
    await owner.evaluate('''(() => {
      const select = document.querySelector('.creator-live-form select');
      select.value = ''' + json.dumps(protocol) + ''';
      select.dispatchEvent(new Event('change', {bubbles:true}));
    })()''')
    if protocol == 'whip':
        await owner.evaluate('''(() => {
          const fetch = window.__originalOwnerFetch = window.fetch;
          const intents = window.__ownedLiveIntents = [];
          window.fetch = (url, options) => {
            if (options?.method === 'POST' && new URL(String(url), location.href).pathname === '/api/live/my-streams') {
              if (intents.length >= 2) throw Error('unexpected extra create attempt');
              intents.push({key:new Headers(options.headers).get('Idempotency-Key'),body:options.body});
            }
            return fetch(url, options);
          };
        })()''')
        await lose_committed_write_response(owner, '/api/live/my-streams')
    await click_when_available(owner, '创建公开直播')

    if protocol == 'whip':
        await condition(owner, 'window.__lostWriteStatus === 201 && document.querySelector("[role=alert]")?.textContent.includes("创建结果未确认")',
                        'the first real create committed but its receipt was lost')
        await click_when_available(owner, '关闭创作者面板')
        await click_when_available(owner, '管理我的直播')
        await click_when_available(owner, '核对原创建结果')
        await condition(owner, 'document.querySelector("[data-creator-stream-detail]") && !document.querySelector("[data-creator-credentials]")',
                        'reconciliation selects the original stream without returning its original key')
        intent_ok = await owner.evaluate('''(() => {
          const [first, second] = window.__ownedLiveIntents;
          return !!first?.key && first.key === second?.key && first.body === second.body;
        })()''')
        assert intent_ok, 'reconciliation must use the exact original UUID and input'
        await owner.evaluate('window.fetch = window.__originalOwnerFetch; delete window.__originalOwnerFetch')
        actor = await owner.evaluate('localStorage.getItem("aero_pid")')
        assert fixture_sql(directory, f"SELECT count(*) FROM streams WHERE owner_id='{ulid_uuid(actor)}' AND protocol='whip'") == '1'
        await click_when_available(owner, '轮换推流密钥')
        await click_when_available(owner, '确认轮换推流密钥')

    credentials = query('[data-creator-credentials] input')
    await condition(owner, f'{credentials}?.value && document.querySelector("[data-creator-stream-detail]")?.dataset.creatorStatus === "idle"',
                    'only the current creator receives a usable external ingest endpoint')
    stream_id = await owner.evaluate('document.querySelector("[data-creator-stream-detail]").dataset.creatorStreamDetail')
    ingest = await owner.evaluate(credentials + '.value')
    await click_when_available(owner, '关闭创作者面板')
    assert await owner.evaluate('!document.querySelector("[data-creator-credentials]")'), 'closing clears credentials from the current Web view'
    return stream_id, ingest


async def send_chat(page, text):
    await input_value(page, '[data-public-chat-input]', text)
    await click_when_available(page, '发送聊天')


def chat_count(text):
    return '[...document.querySelectorAll("[data-public-chat-id]")].filter(row => row.textContent.includes(' + json.dumps(text) + ')).length'


async def settings_request(page, method, path, body=None):
    encoded = json.dumps(json.dumps(body)) if body is not None else 'undefined'
    return await page.evaluate(f'''(async () => {{
      const response = await fetch({json.dumps(path)}, {{method:{json.dumps(method)},
        headers:{{Authorization:'Bearer '+localStorage.getItem('aero_token'), 'Content-Type':'application/json'}},
        body:{encoded}}});
      return {{status:response.status, body:await response.json(), cache:response.headers.get('cache-control')}};
    }})()''')


async def exercise_slow_mode(owner, viewer, stream, directory):
    policy = f'/api/live/my-streams/{stream}/chat-settings'
    legacy = f'/api/streams/{stream}/chat-settings'
    endpoint = f'/api/live/public-streams/{stream}/chat'
    baseline = {'slow_mode_secs': 0, 'follower_only': False, 'subscriber_only': False}
    requested = {'slow_mode_secs': 5, 'expected_slow_mode_secs': 0}
    assert (await settings_request(viewer, 'GET', policy))['status'] == 404
    assert (await settings_request(viewer, 'PUT', policy, requested))['status'] == 404
    assert (await settings_request(owner, 'PUT', policy, {**requested, 'slow_mode_secs': 86_401}))['status'] == 400
    assert (await settings_request(owner, 'PUT', legacy, {**baseline, 'follower_only': True, 'subscriber_only': True}))['status'] == 200
    applied = await settings_request(owner, 'PUT', policy, requested)
    assert applied == {'status': 200, 'cache': 'private, no-store',
                       'body': {'stream_id': stream, 'slow_mode_secs': 5, 'follower_only': True, 'subscriber_only': True}}
    assert await settings_request(owner, 'PUT', policy, requested) == applied
    assert (await settings_request(owner, 'PUT', policy, {**requested, 'slow_mode_secs': 1}))['status'] == 409
    follower_denial = await settings_request(viewer, 'POST', endpoint, {'request_id': str(uuid4()), 'body': 'Fixture follower restriction'})
    assert follower_denial['status'] == 403 and set(follower_denial['body']) == {'code', 'msg'}
    assert 'followers only' in follower_denial['body']['msg']
    assert (await settings_request(owner, 'PUT', legacy, baseline))['status'] == 200

    await click_when_available(owner, '管理我的直播')
    await click_when_available(owner, '管理', query(f'[data-creator-stream-id="{stream}"]'))
    await click_when_available(owner, '聊天慢速设置')
    interval = query('[data-creator-slow-seconds]') + '?.value'
    await condition(owner, f'{interval} === "0"', 'owner received the canonical stream setting')
    await owner.evaluate(f'''(() => {{
      const original = window.fetch;
      const requests = window.__slowModeRequests = {{get:0, put:0, original}};
      window.fetch = (url, options) => {{
        if (new URL(String(url), location.href).pathname === {json.dumps(policy)}) {{
          if (options?.method === 'GET') requests.get++;
          if (options?.method === 'PUT') requests.put++;
        }}
        return original(url, options);
      }};
    }})()''')
    await lose_committed_write_response(owner, policy, 'PUT')
    await input_value(owner, '[data-creator-slow-seconds]', '6')
    await click_when_available(owner, '保存聊天慢速')
    await condition(owner, '''window.__lostWriteStatus === 200 &&
      document.querySelector('[data-creator-chat-settings] [role=alert]')?.textContent.includes('未确认')''',
                    'server committed slow mode while Chrome lost the PUT response')
    await click_when_available(owner, '核对当前聊天设置')
    await condition(owner, f'''{interval} === "6" && window.__slowModeRequests.put === 1 && window.__slowModeRequests.get === 1 &&
      document.querySelector('[data-creator-chat-settings] [role=status]')?.textContent.includes('已确认')''',
                    'creator verifies the committed state with one GET and no repeated PUT')

    first = 'Viewer first slow message'
    blocked = 'Viewer second blocked message'
    await send_chat(viewer, first)
    await condition(viewer, f'{chat_count(first)} === 1', 'first non-owner chat committed')
    await viewer.evaluate(f'''(() => {{
      const original = window.fetch;
      const requests = window.__slowModeViewer = {{post:0, original}};
      window.fetch = async (url, options) => {{
        const isChatPost = options?.method === 'POST' && new URL(String(url), location.href).pathname === {json.dumps(endpoint)};
        if (isChatPost) requests.post++;
        const response = await original(url, options);
        if (isChatPost && requests.post === 1) {{
          requests.denial = {{status:response.status, body:await response.clone().json()}};
        }}
        return response;
      }};
    }})()''')
    await send_chat(viewer, blocked)
    await condition(viewer, f'''(() => {{
      const refusal = window.__slowModeViewer?.denial;
      const seconds = refusal?.body.retry_after_secs;
      return refusal?.status === 403 && refusal.body.reason === 'slow_mode' && Number.isInteger(seconds) && seconds >= 1 && seconds <= 6 &&
        document.querySelector('.public-live-chat [role=alert]')?.textContent.includes(`${{seconds}} 秒后可重试`) &&
        document.querySelector('[data-public-chat-input]')?.value === {json.dumps(blocked)} &&
        document.querySelector('.public-live-chat button[type=submit]')?.disabled;
    }})()''', 'server confirms a bounded slow-mode wait and the viewer retains the draft')
    assert fixture_sql(directory, f"SELECT count(*) FROM stream_chat WHERE stream_id='{ulid_uuid(stream)}' AND body='{blocked}'") == '0'
    await condition(viewer, '''!document.querySelector('.public-live-chat button[type=submit]')?.disabled &&
      window.__slowModeViewer.post === 1 && document.querySelector('.public-live-chat [role=alert]')?.textContent.includes('可以重试')''',
                    'the relative browser wait expires without resending the draft')
    await click_when_available(viewer, '发送聊天')
    await condition(viewer, f'{chat_count(blocked)} === 1 && window.__slowModeViewer.post === 2',
                    'an explicit retry after the wait sends and commits the draft once')
    await viewer.evaluate('window.fetch = window.__slowModeViewer.original; delete window.__slowModeViewer')

    await input_value(owner, '[data-creator-slow-seconds]', '0')
    await click_when_available(owner, '保存聊天慢速')
    await condition(owner, f'''{interval} === "0" && window.__slowModeRequests.put === 2 &&
      document.querySelector('[data-creator-chat-settings] [role=status]')?.textContent.includes('已保存')''',
                    'creator disables slow mode and receives the canonical receipt')
    assert (await settings_request(owner, 'GET', policy))['body']['slow_mode_secs'] == 0
    await owner.evaluate('window.fetch = window.__slowModeRequests.original; delete window.__slowModeRequests')
    await click_when_available(owner, '关闭创作者面板')


async def exercise_chat(owner, viewer, stream, directory):
    await click_when_available(owner, '观看直播')
    row = query(f'[data-public-stream-id="{stream}"]')
    await click_when_available(owner, '观看', row)
    await condition(owner, query('[data-public-chat-input]'), 'owner can speak in the current public viewer')
    await condition(viewer, query('[data-public-chat-input]'), 'viewer can speak in the current public viewer')
    endpoint = f'/api/live/public-streams/{stream}/chat'
    await viewer.evaluate('''(() => {
      const nativeFetch = window.__liveOriginalChatFetch = window.fetch;
      const attempts = window.__liveChatAttempts = [];
      window.fetch = (url, options) => {
        if (options?.method === 'POST' && new URL(String(url), location.href).pathname === ''' + json.dumps(endpoint) + ''') {
          if (attempts.length >= 2) throw Error('extra public chat mutation');
          attempts.push(JSON.parse(options.body));
        }
        return nativeFetch(url, options);
      };
    })()''')
    await lose_committed_write_response(viewer, endpoint)
    original = 'Owned public chat committed once'
    intervening = 'Owner intervening public chat'
    await send_chat(viewer, original)
    await condition(viewer, 'window.__lostWriteStatus === 200', 'the original chat command commits and its successful response is lost')
    await send_chat(owner, intervening)
    await condition(viewer, f'{chat_count(original)} === 1 && {chat_count(intervening)} === 1',
                    'primary polling shows both committed rows without acknowledgement or a skipped cursor')
    await click_when_available(viewer, '核对原消息')
    await condition(viewer, 'window.__liveChatAttempts.length === 2 && document.querySelector("[data-public-chat-input]")?.value === ""',
                    'the original chat receipt settles the original draft')
    assert await viewer.evaluate('''(() => {
      const [original, reconciled] = window.__liveChatAttempts;
      return original.request_id === reconciled?.request_id && original.body === reconciled.body;
    })()''')
    await viewer.evaluate('window.fetch = window.__liveOriginalChatFetch; delete window.__liveOriginalChatFetch')
    assert fixture_sql(directory, f"SELECT count(*) FROM stream_chat WHERE stream_id='{ulid_uuid(stream)}' AND body='Owned public chat committed once'") == '1'

    offline = 'Owner public chat during viewer outage'
    await viewer.command('Network.emulateNetworkConditions', {'offline': True, 'latency': 0, 'downloadThroughput': -1, 'uploadThroughput': -1})
    try:
        await send_chat(owner, offline)
        await condition(owner, f'{chat_count(offline)} === 1', 'publisher-side browser has a real committed row during viewer outage')
        assert await viewer.evaluate(f'{chat_count(offline)} === 0')
    finally:
        await viewer.command('Network.emulateNetworkConditions', {'offline': False, 'latency': 0, 'downloadThroughput': -1, 'uploadThroughput': -1})
    await condition(viewer, f'{chat_count(offline)} === 1 && {chat_count(original)} === 1',
                    'reconnect resumes after the old approved ordinal without duplicating messages')
    await click_when_available(owner, '关闭直播面板')


async def exercise(owner, viewer, ffmpeg, directory, local_whep, srt_ffmpeg, chat, slow_mode):
    await viewer.command('Network.enable')
    await viewer.evaluate('''(() => {
      const evidence = window.__liveSmoke = {deletes:[], peers:[], captureAttempts:0, mediaErrors:[], webrtc:[]};
      document.addEventListener('error', event => {
        if (event.target.matches?.('[data-live-player]') && evidence.mediaErrors.length < 10)
          evidence.mediaErrors.push({code:event.target.error?.code,message:event.target.error?.message});
      }, true);
      const fetch = window.fetch;
      window.fetch = async (url, options) => {
        const response = await fetch(url, options);
        const path = new URL(String(url), location.href).pathname;
        if (options?.method === 'DELETE' && path.startsWith('/whep/resource/')) {
          if (evidence.deletes.length >= 8) throw Error('WHEP deletion evidence exceeded');
          evidence.deletes.push({stream:path.split('/')[3],code:response.status});
        }
        return response;
      };
      const Native = window.RTCPeerConnection;
      window.RTCPeerConnection = class extends Native {
        constructor(...args) {
          super(...args);
          evidence.peers.push(this);
          const stats = {states: [], candidates: 0, tracks: [], packets: 0, frames: 0};
          evidence.webrtc.push(stats);
          const timer = setInterval(async () => {
            if (this.signalingState === 'closed') { clearInterval(timer); return; }
            for (const report of (await this.getStats()).values()) {
              if (report.type !== 'inbound-rtp') continue;
              stats.packets = Math.max(stats.packets, report.packetsReceived || 0);
              stats.frames = Math.max(stats.frames, report.framesDecoded || 0);
            }
          }, 500);
          this.addEventListener('connectionstatechange', () => stats.states.push(this.connectionState));
          this.addEventListener('icecandidate', event => { if (event.candidate) stats.candidates++; });
          this.addEventListener('track', event => stats.tracks.push(event.track.kind));
        }
      };
      const media = navigator.mediaDevices;
      const capture = media.getUserMedia.bind(media);
      media.getUserMedia = (...args) => { evidence.captureAttempts++; return capture(...args); };
    })()''')
    await click_when_available(viewer, '观看直播')
    await condition(viewer, 'document.querySelector("[role=dialog]")?.textContent.includes("暂无公开直播")', 'a fresh live directory has no fixture streams')
    protocols = ('rtmp', 'whip', 'srt') if srt_ffmpeg else ('rtmp', 'whip')
    for protocol in protocols:
        stream_id, ingest = await create_current_stream(owner, directory, protocol)
        parsed = urlsplit(ingest)
        if parsed.hostname != '127.0.0.1' or parsed.scheme != {'rtmp': 'rtmp', 'whip': 'http', 'srt': 'srt'}[protocol]:
            raise RuntimeError('the owned publisher did not receive the expected loopback ingest endpoint')
        if protocol == 'rtmp':
            command = hls_ingest_command(ffmpeg, ingest, 'flv')
        elif protocol == 'srt':
            command = hls_ingest_command(srt_ffmpeg, ingest, 'mpegts')
        else:
            command = publisher_command(ffmpeg, ingest)
        process = subprocess.Popen(command, start_new_session=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            await wait_for_live(owner, stream_id, process)
            await click_when_available(viewer, '刷新直播列表')
            row = query(f'[data-public-stream-id="{stream_id}"]')
            await click_when_available(viewer, '观看', row)
            await decoded_video(viewer)
            if protocol in ('rtmp', 'srt'):
                await verify_aac(viewer)
            if protocol == 'rtmp' and slow_mode:
                await exercise_slow_mode(owner, viewer, stream_id, directory)
            if protocol == 'rtmp' and chat:
                await exercise_chat(owner, viewer, stream_id, directory)
                stop(process)
                await condition(viewer, f'!{PLAYER} && !document.querySelector("[data-public-chat-input]") && {chat_count("Owned public chat committed once")} === 1',
                                'natural publisher stop releases viewing media and keeps ended chat read-only', timeout=25)
            if protocol == 'whip' and local_whep:
                await click_when_available(viewer, '切换低延迟播放')
                await condition(viewer, 'document.querySelector("[data-live-playback-mode]")?.dataset.livePlaybackMode === "whep" && ' + PLAYER + '?.srcObject?.getVideoTracks().length === 1',
                                'the optional low-latency mode attaches a native WHEP receiver')
                await decoded_video(viewer)
                assert await viewer.evaluate(f'{PLAYER}.srcObject?.getVideoTracks().length === 1 && {PLAYER}.srcObject.getAudioTracks().length === 0')
                await condition(viewer, 'document.querySelector("[role=dialog]")?.textContent.includes("当前只提供视频")', 'WHEP exposes the actual video-only capability')
            await click_when_available(viewer, '返回直播列表')
            assert await viewer.evaluate(f'!{PLAYER}')
            if protocol == 'whip' and local_whep:
                await condition(viewer, 'window.__liveSmoke.peers.at(-1)?.connectionState === "closed" && window.__liveSmoke.deletes.some(entry => entry.code === 204 && entry.stream === ' + json.dumps(stream_id) + ')',
                                'leaving closes the actual WHEP peer and deletes its exact gateway resource')
        finally:
            stop(process)
        await wait_for('publisher finish removes the stream from live state', time.monotonic() + 15,
                       lambda: request(owner, 'GET', f'/api/streams/{stream_id}'), lambda value: value['status'] == 'ended')
        await click_when_available(viewer, '刷新直播列表')
        await condition(viewer, 'document.querySelector("[role=dialog]")?.textContent.includes("暂无公开直播")', 'ended stream leaves the public live directory')
        await click_when_available(owner, '管理我的直播')
        mine = query(f'[data-creator-stream-id="{stream_id}"]')
        await condition(owner, f'{mine}?.dataset.creatorStatus === "ended" && !document.querySelector("[data-creator-credentials]")',
                        'owner sees ended status without automatically revealing credentials')
        await click_when_available(owner, '关闭创作者面板')
    await click_when_available(viewer, '关闭直播面板')
    assert await viewer.evaluate('window.__liveSmoke.captureAttempts === 0 && !document.querySelector("[role=dialog]")')
    result = {'current_creator_external_ingest': True, 'lost_create_receipt_reconciled_then_one_explicit_rotation': True,
              'solid_rtmp_hls_decoded_video_and_aac_tone': True, 'solid_whip_hls_decoded_video': True,
              'ended_stream_leaves_directory_and_creator_shows_end': True, 'strict_same_origin_csp': True, 'production_acceptance': False}
    if local_whep:
        result.update({'solid_whip_whep_video': True, 'whep_resource_deleted_on_return': True, 'local_chrome_mdns_disabled': True})
    if srt_ffmpeg:
        result['solid_srt_hls_decoded_video_and_aac_tone'] = True
    if chat:
        result.update({'public_chat_commit_reconciles_without_duplicate': True, 'public_chat_recovers_after_viewer_outage': True,
                       'natural_end_releases_media_and_preserves_read_only_chat': True})
    if slow_mode:
        result.update({'public_chat_slow_mode_readback_uses_get_only': True, 'public_chat_slow_mode_enforced_for_viewer': True,
                       'public_chat_slow_mode_owner_scope_and_compared_update': True,
                       'public_chat_slow_mode_wait_preserves_draft_for_manual_retry': True})
    print(json.dumps(result))


async def launch_browser(base, chrome, ffmpeg, directory, local_whep, srt_ffmpeg, chat, slow_mode=False):
    pages, processes = [], []
    try:
        for index in range(2):
            profile = directory / f'chrome-live-{index}'
            profile.mkdir()
            media_flags = ['--disable-features=WebRtcHideLocalIpsWithMdns'] if local_whep else []
            process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu',
                '--disable-dev-shm-usage', '--remote-debugging-port=0', '--remote-allow-origins=*',
                '--no-first-run', *media_flags,
                f'--user-data-dir={profile}', 'about:blank'], start_new_session=True,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            processes.append(process)
            port = await wait_for_devtools_port(profile, process, 15)
            pages.append(await create_page(port, base + '/', 15))
        nonce = secrets.token_hex(5)
        await register(pages[0], 'LiveOwner', nonce)
        await register(pages[1], 'LiveViewer', nonce)
        await exercise(*pages, ffmpeg, directory, local_whep, srt_ffmpeg, chat, slow_mode)
        assert all(not any(event.get('method') == 'Runtime.exceptionThrown' for event in page.events) for page in pages)
    finally:
        for page in pages:
            with contextlib.suppress(Exception):
                await page.close()
        for process in reversed(processes):
            stop(process)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    parser.add_argument('--ffmpeg', default='ffmpeg')
    parser.add_argument('--srt-ffmpeg', help='Also publish SRT using this FFmpeg binary built with libsrt')
    parser.add_argument('--chat', action='store_true', help='Also verify current public chat, including a native browser outage')
    parser.add_argument('--slow-mode', action='store_true', help='Also verify creator slow-mode readback and non-owner enforcement')
    parser.add_argument('--local-whep', action='store_true', help='Also exercise WHEP with loopback candidates and Chrome mDNS disabled')
    parser.add_argument('--evidence-dir', type=Path, help='Retain only this run’s privately owned fixtures')
    args = parser.parse_args()
    if args.evidence_dir:
        args.evidence_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    evidence = contextlib.nullcontext(args.evidence_dir.resolve()) if args.evidence_dir else tempfile.TemporaryDirectory(prefix='aero-public-live-')
    with evidence as owned:
        directory = Path(owned)
        with isolated_backend(directory, live_playback=True) as base:
            asyncio.run(launch_browser(base, args.chrome, args.ffmpeg, directory, args.local_whep, args.srt_ffmpeg, args.chat, args.slow_mode))


if __name__ == '__main__':
    main()
