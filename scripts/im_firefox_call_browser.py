"""Exercise current Solid direct and group calls on disposable Firefox gateways.

Build the gateway, CLI, and current Web assets before running. All users,
browser profiles, databases, and gateway processes in this run are test-owned.
"""

import argparse
import asyncio
import contextlib
import json
import secrets
import shutil
import tempfile
from pathlib import Path

from im_browser_smoke import fixture_sql, ulid_uuid
from im_connection_smoke import OBSERVE_TRANSPORT
from im_direct_call_browser import (
    OBSERVE as DIRECT_OBSERVE, PANEL as DIRECT_PANEL, choose_native_input,
    expect_end, original_call, phase as direct_phase, prove_media, select_direct_room,
)
from im_group_call_browser import (
    OBSERVE as GROUP_OBSERVE, PANEL as GROUP_PANEL, joined, leg_left,
    media_grows, media_released, phase as group_phase,
)
from im_membership_epoch_browser import select_room
from im_ui_backend import isolated_backend
from im_ui_controls import click_when_available, close_dialog, condition, initialize_cache_if_lost, input_value, query, register, select_team
from sfu_firefox_smoke import FirefoxSession


class FirefoxPage:
    """Use WebDriver's content script evaluation with the shared UI probes."""

    def __init__(self, session):
        self.session = session
        self.events = []

    async def evaluate(self, expression):
        script = '''const done = arguments[arguments.length - 1];
        Promise.resolve().then(() => (''' + expression + '''
        )).then(value => done({value}), error => done({error: error?.name || 'Error'}));'''
        result = await asyncio.to_thread(self.session.execute_async, script, [])
        if not isinstance(result, dict) or 'error' in result:
            raise RuntimeError(f'Firefox {self.session.name} evaluation failed: {result}')
        return result.get('value')


async def prepare_room(a, b):
    nonce = secrets.token_hex(6)
    for page, name in ((a, 'UI-Alice'), (b, 'UI-Bob')):
        await page.evaluate(OBSERVE_TRANSPORT)
        await page.evaluate('(() => { window.confirm = () => true; })()')
        await register(page, name, nonce)
        await initialize_cache_if_lost(page)
        await page.evaluate(DIRECT_OBSERVE)

    await click_when_available(a, '工作区与成员')
    await a.evaluate('(() => { document.querySelector("details.workspace-section").open = true; })()')
    await input_value(a, 'input[aria-label="工作区名称"]', 'UI smoke team')
    await input_value(a, 'input[aria-label="工作区标识"]', f'firefox-call-{nonce}')
    await click_when_available(a, '创建工作区', 'document.querySelector("[role=dialog]")')
    await condition(a, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'new workspace selected')
    await click_when_available(a, '生成邀请链接')
    invite = query('textarea[aria-label="邀请链接"]')
    await condition(a, f'{invite}?.value', 'workspace invitation generated')
    token = await a.evaluate(f'{invite}.value')
    await close_dialog(a)
    await click_when_available(b, '工作区与成员')
    await input_value(b, 'input[aria-label="邀请 token 或链接"]', token)
    await click_when_available(b, '接受邀请')
    await condition(b, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "UI smoke team"', 'workspace invitation accepted')
    await close_dialog(b)

    await a.evaluate('document.querySelector("button[aria-label=新建房间]").click()')
    await input_value(a, '.new-room-form input', 'UI smoke room')
    await a.evaluate('document.querySelector(".new-room-form").requestSubmit()')
    await condition(a, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")', 'call room created')
    await click_when_available(a, '工作区与成员')
    add = query('button[aria-label="添加 UI-Bob 至当前房间"]')
    await condition(a, add, 'workspace teammate offered for the room')
    await a.evaluate(f'{add}.click()')
    await condition(a, 'document.querySelector("[role=dialog]")?.textContent.includes("已将 UI-Bob 添加至当前房间")', 'room membership committed')
    await close_dialog(a)


async def prove_single_socket(page, flag):
    name = json.dumps(flag)
    await condition(page, f'''window.__imTransport.maxOpen === 1
      && window.__imTransport.sockets.at(-1)?.readyState === WebSocket.OPEN
      && new URL(window.__imTransport.sockets.at(-1).url).searchParams.get({name}) === '1' ''',
                    'native current app socket negotiated call control')


async def direct_call(a, b, directory):
    await click_when_available(b, '工作区与成员')
    private = query('button[aria-label="与 UI-Alice 私聊"]')
    await condition(b, private, 'real workspace directory exposes direct conversation')
    await b.evaluate(f'{private}.click()')
    await initialize_cache_if_lost(b)
    await select_direct_room(a)
    for page in (a, b):
        await prove_single_socket(page, 'direct_call')

    await click_when_available(a, '语音通话')
    await direct_phase(b, 'incoming')
    assert await b.evaluate('window.__directSmoke.captureAttempts === 0'), 'ringing must not acquire devices'
    declined = await original_call(a)
    await click_when_available(b, '拒绝通话', DIRECT_PANEL)
    await direct_phase(a, 'ended')
    await expect_end(directory, declined, reason='declined')
    for page in (a, b):
        await click_when_available(page, '关闭通话提示', DIRECT_PANEL)

    async def video_call(selected):
        before = await b.evaluate('window.__directSmoke.captureAttempts')
        await click_when_available(a, '视频通话')
        await direct_phase(b, 'incoming')
        assert await b.evaluate('window.__directSmoke.captureAttempts') == before
        if selected:
            await choose_native_input(b, '通话麦克风', DIRECT_PANEL)
        call = await original_call(a)
        await click_when_available(b, '接听通话', DIRECT_PANEL)
        for page in (a, b):
            await direct_phase(page, 'active')
        if selected:
            assert await a.evaluate('window.__directSmoke.captures.at(-1).videoMatches')
            assert await b.evaluate('window.__directSmoke.captures.at(-1).audioMatches')
        await prove_media(a, b, 'audio')
        await prove_media(a, b, 'video')
        await click_when_available(a, '将麦克风静音', DIRECT_PANEL)
        await condition(a, 'window.__directSmoke.streams.at(-1).getAudioTracks().every(track => !track.enabled)', 'Firefox mutes the actual local audio track')
        await click_when_available(a, '结束通话', DIRECT_PANEL)
        await expect_end(directory, call, reason='hangup')
        for page in (a, b):
            await direct_phase(page, 'ended')
            await condition(page, '''window.__directSmoke.streams.at(-1).getTracks().every(track => track.readyState === 'ended')
              && window.__directSmoke.peers.at(-1).connectionState === 'closed' ''', 'Firefox releases actual direct-call media')
            await click_when_available(page, '关闭通话提示', DIRECT_PANEL)
        return call

    default = await video_call(False)
    await choose_native_input(a, '通话摄像头')
    exact = await video_call(True)
    assert len({declined, default, exact}) == 3
    await click_when_available(b, '通话记录')
    record = query(f'[data-call-history-id="{exact}"]')
    await condition(b, f'{record}?.textContent.includes("已挂断")', 'second Firefox gateway shows the persisted direct hangup')
    await click_when_available(b, '关闭通话记录')
    return {'direct_default_and_selected_native_inputs': True, 'direct_bidirectional_audio_and_video': True,
            'direct_incoming_and_decline_without_capture': True, 'direct_hangup_releases_media_and_updates_history': True}


async def group_call(a, b, directory):
    for page in (a, b):
        await select_team(page)
        await select_room(page, 'UI smoke room')
        await initialize_cache_if_lost(page)
        await prove_single_socket(page, 'group_call')
        await page.evaluate(GROUP_OBSERVE)

    await click_when_available(a, '发起群视频')
    await group_phase(a, 'active')
    first = await joined(a)
    call = first['call_id']
    await click_when_available(b, '刷新活动群通话')
    assert await b.evaluate('window.__groupSmoke.streams.length === 0'), 'group discovery must not acquire devices'
    await click_when_available(b, '加入群通话')
    await group_phase(b, 'active')
    second = await joined(b)
    assert second['call_id'] == call
    for page in (a, b):
        assert await page.evaluate('window.__groupSmoke.streams.at(-1).getAudioTracks().every(track => !track.enabled)')
        await click_when_available(page, '取消群通话麦克风静音', GROUP_PANEL)
    for page in (a, b):
        await media_grows(page, 'audio')
        await media_grows(page, 'video')

    bob = await b.evaluate('localStorage.getItem("aero_pid")')
    before = await b.evaluate('window.__groupSmoke.sent.filter(frame => frame.type === "group_call_join").length')
    await b.evaluate('window.__imTransport.sockets.at(-1).close(4000, "owned Firefox call smoke")')
    await group_phase(b, 'interrupted')
    await media_released(b)
    await leg_left(directory, call, bob)
    await prove_single_socket(b, 'group_call')
    assert await b.evaluate('window.__groupSmoke.sent.filter(frame => frame.type === "group_call_join").length') == before
    await click_when_available(b, '重新加入群通话', GROUP_PANEL)
    await group_phase(b, 'active')
    rejoined = await joined(b)
    assert rejoined['call_id'] == call and rejoined['leg_generation'] > second['leg_generation']
    await media_grows(b, 'video')
    await click_when_available(b, '离开群通话', GROUP_PANEL)
    await group_phase(b, 'ended')
    await media_released(b)
    await group_phase(a, 'active')
    await click_when_available(a, '离开群通话', GROUP_PANEL)
    await group_phase(a, 'ended')
    await media_released(a)
    assert fixture_sql(directory, f"SELECT ended_at IS NOT NULL FROM call_sessions WHERE id='{ulid_uuid(call)}'") == 't'
    await click_when_available(a, '通话记录')
    record = query(f'[data-call-history-id="{call}"]')
    await condition(a, f'{record} && !{record}.textContent.includes("尚未结束")', 'Firefox history shows the persisted last group leave')
    return {'group_bidirectional_audio_and_video': True, 'group_discovery_without_capture_and_mic_starts_muted': True,
            'group_reconnect_is_explicit_and_owns_a_new_leg': True, 'last_group_leave_releases_tracks_and_updates_history': True}


async def exercise(a, b, directory, scope):
    try:
        await prepare_room(a, b)
        evidence = {}
        if scope in ('direct', 'both'):
            evidence.update(await direct_call(a, b, directory))
        if scope in ('group', 'both'):
            evidence.update(await group_call(a, b, directory))
        return evidence
    except Exception:
        for page in (a, b):
            with contextlib.suppress(Exception):
                diagnostics = await page.evaluate('''({
                  direct: document.querySelector('[data-direct-call-state]')?.textContent.slice(0, 220),
                  group: document.querySelector('[data-group-call-state]')?.textContent.slice(0, 220),
                  directCapture: window.__directSmoke?.captures.slice(-5),
                  directSent: window.__directSmoke?.sent.slice(-8).map(frame => frame.type),
                  directReceived: window.__directSmoke?.received.slice(-8).map(frame => frame.type),
                  directPeers: window.__directSmoke?.peers.map(peer => [peer.iceConnectionState, peer.connectionState]),
                  groupPeers: window.__groupSmoke?.peers.map(peer => [peer.iceConnectionState, peer.connectionState]),
                  maxOpen: window.__imTransport?.maxOpen,
                })''')
                print(f'Firefox {page.session.name} call state: {json.dumps(diagnostics, ensure_ascii=False)}', flush=True)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--web-dir', type=Path, default=Path(__file__).resolve().parents[1] / 'web/dist')
    parser.add_argument('--geckodriver', default=shutil.which('geckodriver'))
    parser.add_argument('--firefox', help='native Firefox executable if geckodriver cannot discover it')
    parser.add_argument('--case', choices=('direct', 'group', 'both'), default='both')
    parser.add_argument('--evidence-dir', type=Path, help='retain logs in a new private directory')
    args = parser.parse_args()
    if not args.geckodriver:
        parser.error('geckodriver is required')
    if not (args.web_dir / 'index.html').is_file():
        parser.error('--web-dir must contain the built current Solid frontend')
    if args.evidence_dir:
        args.evidence_dir.mkdir(mode=0o700, exist_ok=False)
    # Ubuntu's confined Snap can see its own common directory as TMPDIR.
    snap_common = Path.home() / 'snap/firefox/common'
    profile_parent = snap_common if str(args.geckodriver).startswith('/snap/') and snap_common.is_dir() else None
    with contextlib.ExitStack() as stack:
        logs = args.evidence_dir or Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='aero-im-firefox-call-')))
        profile = Path(stack.enter_context(tempfile.TemporaryDirectory(prefix='aero-im-firefox-profile-', dir=profile_parent)))
        gateways = stack.enter_context(isolated_backend(logs, direct_calls=True, group_calls=True, web_directory=args.web_dir.resolve()))
        sessions = []
        for name, origin in (('alice', gateways.caller), ('bob', gateways.callee)):
            session = FirefoxSession(name, geckodriver=args.geckodriver, firefox=args.firefox, temp_dir=profile, timeout=30)
            stack.callback(session.close)
            session.log_path = logs / f'geckodriver-{name}.log'
            session.start()
            session.navigate(origin + '/')
            sessions.append(session)
        evidence = asyncio.run(exercise(*(FirefoxPage(session) for session in sessions), logs, args.case))
        browser = sessions[0].execute_sync('return navigator.userAgent.match(/Firefox\\/[^ ]+/)?.[0];', [])
        print(json.dumps({'browser': browser, **evidence, 'same_current_solid_entry': True,
                          'production_acceptance': False}, ensure_ascii=False))


if __name__ == '__main__':
    main()
