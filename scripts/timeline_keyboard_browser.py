#!/usr/bin/env python3
"""Real Chrome keyboard/accessibility matrix for the room message timeline.

Runs only against a fresh, owned backend created by this process (unique
PostgreSQL/Redis/NATS containers, fresh migrations and RSA keys) and a short
private Chrome profile.  The matrix records native Tab/Shift+Tab/Enter/Escape,
loading older pages, refresh, an injected read failure with an explicit retry,
locating a message that is not part of the first 100 rows, and the real scroll
offset of the same visible message before/after prepend and refresh.

It is not a screen-reader or physical-device acceptance claim.  Accessibility
tree data is recorded only to correlate focus/live-region behaviour.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys
import time
import urllib.parse

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
sys.path.insert(0, str(SCRIPT_DIR))

from im_ui_backend import isolated_backend  # noqa: E402
from sfu_browser_smoke import CdpPage, create_page, wait_for, wait_for_devtools_port, SmokeFailure  # noqa: E402

MESSAGES = 320
HEAD = 100
CHROME = os.environ.get('A18_CHROME', '/usr/bin/google-chrome')
PG_IMAGE = 'aero-notification-prefs-pg16:local'
REDIS_IMAGE = 'aero-notification-prefs-redis:local'
NATS_IMAGE = 'nats:2.10-alpine'


def write_json(path: Path, value) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')
    os.chmod(path, 0o600)


async def press_key(page: CdpPage, key: str, modifiers: int = 0) -> None:
    code = {'Enter': 13, 'Tab': 9, 'Escape': 27}[key]
    for kind in ('keyDown', 'keyUp'):
        event = {'type': kind, 'key': key, 'code': key, 'windowsVirtualKeyCode': code, 'modifiers': modifiers}
        if key == 'Enter' and kind == 'keyDown':
            event.update(text='\r', unmodifiedText='\r')
        await page.command('Input.dispatchKeyEvent', event)


async def condition(page: CdpPage, expression: str, label: str, timeout: float = 30) -> None:
    try:
        await wait_for(label, time.monotonic() + timeout,
                       lambda: page.evaluate(f'Boolean({expression})'), bool)
    except Exception:
        snapshot = await page.evaluate('''(() => ({
          alerts:[...document.querySelectorAll('[role=alert]')].map(el=>el.textContent.slice(0,240)),
          status:[...document.querySelectorAll('[role=status]')].map(el=>el.textContent.slice(0,240)),
          body:document.body?.textContent?.slice(0,600),
          url:location.href,
          tokenPresent:Boolean(localStorage.getItem('aero_token')),
          pidPresent:Boolean(localStorage.getItem('aero_pid')),
          resources:performance.getEntriesByType('resource').map((entry)=>entry.name.split('?')[0]).slice(-30),
          errors:[...performance.getEntriesByType('resource')].filter((entry)=>entry.responseStatus>=400).map((entry)=>({name:entry.name.split('?')[0],status:entry.responseStatus})),
        }))()''')
        raise RuntimeError(f'{label} failed; snapshot={json.dumps(snapshot, ensure_ascii=False)}')


def ax_summary(tree: dict) -> list[dict]:
    rows = []
    for node in tree.get('nodes', []):
        role = (node.get('role') or {}).get('value') or ''
        name = (node.get('name') or {}).get('value') or ''
        if node.get('ignored'):
            continue
        props = {item.get('name'): item.get('value', {}).get('value')
                 for item in node.get('properties', []) if item.get('name')}
        interesting = role in {'log', 'status', 'alert', 'button', 'group', 'region', 'article'}
        if not interesting and '消息' not in name:
            continue
        rows.append({
            'role': role,
            'name': name,
            'live': props.get('live'),
            'atomic': props.get('atomic'),
            'busy': props.get('busy'),
            'relevant': props.get('relevant'),
            'level': props.get('level'),
        })
    return rows


async def accessibility(page: CdpPage) -> dict:
    tree = await page.command('Accessibility.getFullAXTree')
    return {'nodes': ax_summary(tree)}


FOCUS_JS = '''(() => {
  const active = document.activeElement;
  if (!active) return null;
  const rect = active.getBoundingClientRect();
  return {
    tag: active.tagName,
    text: (active.textContent || '').trim().slice(0, 80),
    ariaLabel: active.getAttribute('aria-label'),
    messageId: active.dataset?.messageId || null,
    ariaCurrent: active.getAttribute('aria-current'),
    role: active.getAttribute('role'),
    disabled: Boolean(active.disabled),
    ariaDisabled: active.getAttribute('aria-disabled'),
    tabIndex: active.tabIndex,
    insideTimeline: Boolean(active.closest('.message-scroll')),
    insideLog: Boolean(active.closest('[role=log]')),
    visible: rect.width > 0 && rect.height > 0,
    top: Math.round(rect.top),
    scrollTop: Math.round(active.closest('.message-scroll')?.scrollTop ?? -1),
  };
})()'''


ANCHOR_JS = '''(() => {
  const viewport = document.querySelector('.message-scroll');
  if (!viewport) return null;
  const root = document.scrollingElement;
  const scroller = viewport.scrollHeight > viewport.clientHeight + 1 ? viewport
    : (root && root.scrollHeight > root.clientHeight + 1 ? root : viewport);
  const viewportRect = viewport.getBoundingClientRect();
  const top = scroller === viewport ? viewportRect.top : Math.max(0, viewportRect.top);
  const bottom = scroller === viewport ? viewportRect.bottom : Math.min(window.innerHeight, viewportRect.bottom);
  const rows = [...viewport.querySelectorAll('[data-message-id]')];
  const visible = rows.filter((row) => {
    const rect = row.getBoundingClientRect();
    return rect.height > 0 && rect.bottom > top + 1 && rect.top < bottom - 1;
  });
  const wanted = __WANTED__;
  const chosen = wanted ? rows.find((row) => row.dataset.messageId === wanted)
    : visible.reduce((best, row) => {
        if (!best) return row;
        const centre = (top + bottom) / 2;
        const rowRect = row.getBoundingClientRect();
        const bestRect = best.getBoundingClientRect();
        return Math.abs((rowRect.top + rowRect.bottom) / 2 - centre)
          < Math.abs((bestRect.top + bestRect.bottom) / 2 - centre) ? row : best;
      }, null);
  const rect = chosen?.getBoundingClientRect();
  return {
    scroller: scroller === viewport ? 'timeline' : 'document',
    scrollTop: scroller.scrollTop,
    elementScrollTop: viewport.scrollTop,
    windowScrollY: window.scrollY,
    scrollHeight: scroller.scrollHeight,
    clientHeight: scroller.clientHeight,
    visibleRows: visible.length,
    anchorId: chosen?.dataset.messageId ?? null,
    anchorOffset: rect ? Math.round((rect.top - top) * 100) / 100 : null,
    anchorVisible: Boolean(chosen && rect.bottom > top + 1 && rect.top < bottom - 1),
    anchorText: (chosen?.textContent || '').trim().slice(0, 48),
  };
})()'''


def anchor_js(anchor_id: str | None = None) -> str:
    return ANCHOR_JS.replace('__WANTED__', 'null' if anchor_id is None else json.dumps(anchor_id))



ANNOUNCER_JS = "document.querySelector('[data-message-announcer]')?.textContent ?? ''"


LOG_JS = '''(() => {
  const log = document.querySelector('[role=log]');
  const controls = document.querySelector('.message-history-controls');
  return {
    sectionRole: document.querySelector('.message-scroll')?.getAttribute('role'),
    logLabel: log?.getAttribute('aria-label') ?? null,
    logLive: log?.getAttribute('aria-live') ?? null,
    logId: log?.id ?? null,
    controlsInsideLog: Boolean(controls && log && log.contains(controls)),
    statuses: [...document.querySelectorAll('[role=status]')].map((el) => ({
      text: (el.textContent || '').trim().slice(0, 160),
      live: el.getAttribute('aria-live'),
      hidden: el.classList.contains('visually-hidden') || el.getAttribute('aria-hidden') === 'true',
      insideLog: Boolean(el.closest('[role=log]')),
    })),
    alerts: [...document.querySelectorAll('[role=alert]')].map((el) => ({
      text: (el.textContent || '').trim().slice(0, 240),
      insideLog: Boolean(el.closest('[role=log]')),
    })),
    buttons: [...document.querySelectorAll('.message-history-controls button')].map((el) => ({
      text: (el.textContent || '').trim(),
      ariaDisabled: el.getAttribute('aria-disabled'),
      disabled: Boolean(el.disabled),
    })),
  };
})()'''


def button_js(label: str) -> str:
    return (f'[...document.querySelectorAll(".message-history-controls button")]'
            f'.find((el) => (el.textContent || "").trim().startsWith({json.dumps(label)}))')


async def focus_named_control(page: CdpPage, label: str) -> dict:
    return await page.evaluate(f'''(() => {{
      const button = {button_js(label)};
      if (!button) return {{found:false}};
      button.focus({{preventScroll:true}});
      return {{found:true, active: {FOCUS_JS}}};
    }})()''')


async def set_real_scroll(page: CdpPage, fraction: float = 0.5) -> dict:
    result = await page.evaluate(f'''(() => {{
      const viewport = document.querySelector('.message-scroll');
      if (!viewport) throw new Error('missing timeline viewport');
      const root = document.scrollingElement;
      const scroller = viewport.scrollHeight > viewport.clientHeight + 1 ? viewport
        : (root && root.scrollHeight > root.clientHeight + 1 ? root : viewport);
      const range = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
      scroller.scrollTop = Math.max(1, Math.round(range * {fraction}));
      return {{range, top: scroller.scrollTop, scroller: scroller === viewport ? 'timeline' : 'document'}};
    }})()''')
    await page.evaluate('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    return result


async def wait_rows(page: CdpPage, count: int, label: str, timeout: float = 30) -> None:
    await condition(page, f'document.querySelectorAll(".message-row").length === {count}', label, timeout)


async def tab_to(page: CdpPage, label: str, limit: int = 45) -> list[dict]:
    trail = []
    for _ in range(limit):
        await press_key(page, 'Tab')
        await asyncio.sleep(0.05)
        snapshot = await page.evaluate(FOCUS_JS)
        trail.append(snapshot)
        if (snapshot or {}).get('text', '').startswith(label):
            return trail
    raise RuntimeError(f'native Tab did not reach {label!r}; trail={json.dumps(trail[-8:], ensure_ascii=False)}')


async def continue_pause(page: CdpPage, request_id: str) -> None:
    try:
        await page.command('Fetch.continueRequest', {'requestId': request_id})
    except SmokeFailure as error:
        # A stale event from an earlier Fetch session can remain in CdpPage's
        # bounded event ring; its interception id is already gone.
        if 'Invalid InterceptionId' not in str(error):
            raise


async def pump_until_paused(page: CdpPage, deadline: float) -> dict:
    while time.monotonic() < deadline:
        for event in list(page.events):
            if event.get('method') == 'Fetch.requestPaused':
                page.events.remove(event)
                return event['params']
        await page.command('Runtime.evaluate', {'expression': '0', 'returnByValue': True})
        await asyncio.sleep(0.05)
    raise RuntimeError('injected history request did not pause')


async def wait_paused(page: CdpPage, deadline: float, match) -> dict:
    """Wait for one matching Fetch pause; continue unrelated pauses."""
    while time.monotonic() < deadline:
        for event in list(page.events):
            if event.get('method') != 'Fetch.requestPaused':
                continue
            page.events.remove(event)
            params = event.get('params', {})
            if match(params):
                return params
            await continue_pause(page, params['requestId'])
        await page.command('Runtime.evaluate', {'expression': '0', 'returnByValue': True})
        await asyncio.sleep(0.03)
    raise RuntimeError('expected Fetch pause did not arrive')


async def pump_until_js(page: CdpPage, deadline: float, expression: str, hold_id: str, label: str) -> None:
    """Continue every Fetch pause except hold_id until the page condition is true."""
    while time.monotonic() < deadline:
        for event in list(page.events):
            if event.get('method') != 'Fetch.requestPaused':
                continue
            page.events.remove(event)
            params = event.get('params', {})
            if params.get('requestId') == hold_id:
                continue
            await continue_pause(page, params['requestId'])
        if await page.evaluate(f'Boolean({expression})'):
            return
        await page.command('Runtime.evaluate', {'expression': '0', 'returnByValue': True})
        await asyncio.sleep(0.03)
    raise RuntimeError(f'{label} did not complete while a stale locate was held')


async def wait_optional(page: CdpPage, expression: str, label: str, timeout: float = 3.0) -> bool:
    """Bounded observation for the before phase; after-phase callers assert the result."""
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if await page.evaluate(f'Boolean({expression})'):
            return True
        await page.command('Runtime.evaluate', {'expression': '0', 'returnByValue': True})
        await asyncio.sleep(0.05)
    return False


async def open_research_search(page: CdpPage, needle: str) -> None:
    await page.evaluate('''(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '搜索与 AI');
      if (!button) throw new Error('missing research trigger');
      button.click();
    })()''')
    await condition(page, 'document.querySelector("[aria-label=搜索当前房间]")', 'research query input')
    await page.evaluate(f'''(() => {{
      const input = document.querySelector('[aria-label=搜索当前房间]');
      input.value = {json.dumps(needle)};
      input.dispatchEvent(new Event('input', {{bubbles:true}}));
    }})()''')
    await page.evaluate('''(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '搜索当前房间');
      if (!button) throw new Error('missing search button');
      button.click();
    })()''')
    await condition(page, f"[...document.querySelectorAll('.research-dialog .research-results li')].some((li) => (li.textContent || '').includes({json.dumps(needle)}))",
                    'research result for ' + needle, 40)


async def click_research_locate(page: CdpPage, needle: str) -> None:
    await page.evaluate(f'''(() => {{
      const item = [...document.querySelectorAll('.research-dialog .research-results li')]
        .find((li) => (li.textContent || '').includes({json.dumps(needle)}));
      if (!item) throw new Error('missing research result item');
      const button = [...item.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '定位原消息');
      if (!button) throw new Error('missing research locate button');
      button.click();
    }})()''')


async def close_dialog(page: CdpPage, selector: str) -> None:
    # A successful locate closes its own dialog after onLocate resolves; a
    # caller that only needs the dialog gone must not fail in that case.
    present = await page.evaluate(f'Boolean(document.querySelector({json.dumps(selector)}))')
    if not present:
        return
    await page.evaluate(f'''(() => {{
      const dialog = document.querySelector({json.dumps(selector)});
      const button = [...dialog.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '关闭');
      if (!button) throw new Error('missing dialog close button');
      button.click();
    }})()''')
    await condition(page, f'!document.querySelector({json.dumps(selector)})', 'dialog closed')


async def create_source_task(page: CdpPage, room_id: str, source_id: str, title: str) -> dict:
    return await page.evaluate(f'''(async () => {{
      const token = localStorage.getItem('aero_token');
      const response = await fetch('/api/rooms/{room_id}/tasks', {{method:'POST',
        headers:{{'content-type':'application/json', authorization:'Bearer ' + token}},
        body:JSON.stringify({{title:{json.dumps(title)}, source_message_id:{json.dumps(source_id)},
          client_create_id: crypto.randomUUID()}})}});
      let body = null;
      try {{ body = await response.json(); }} catch {{}}
      return {{status: response.status, body}};
    }})()''')


async def open_collaboration_task(page: CdpPage, title: str) -> None:
    await page.evaluate('''(() => {
      const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '任务与投票');
      if (!button) throw new Error('missing collaboration trigger');
      button.click();
    })()''')
    await condition(page, f"[...document.querySelectorAll('.collaboration-dialog [data-task-id]')].some((li) => (li.textContent || '').includes({json.dumps(title)}))",
                    'collaboration source task', 40)


async def click_task_locate(page: CdpPage, title: str) -> None:
    await page.evaluate(f'''(() => {{
      const item = [...document.querySelectorAll('.collaboration-dialog [data-task-id]')]
        .find((li) => (li.textContent || '').includes({json.dumps(title)}));
      if (!item) throw new Error('missing collaboration task');
      const button = [...item.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '定位任务来源');
      if (!button) throw new Error('missing task locate button');
      button.click();
    }})()''')


async def send_message(page: CdpPage, room_id: str, text: str) -> dict:
    return await page.evaluate(f'''(async () => {{
      const token = localStorage.getItem('aero_token');
      const response = await fetch('/api/rooms/{room_id}/messages', {{method:'POST',
        headers:{{'content-type':'application/json', authorization:'Bearer ' + token}},
        body:JSON.stringify({{blocks:[{{type:'text', content:{json.dumps(text)}}}]}})}});
      const value = await response.json();
      return {{status: response.status, id: value.id}};
    }})()''')


async def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument('--phase', choices=('before', 'after'), required=True)
    parser.add_argument('--evidence', type=Path, required=True)
    parser.add_argument('--profile-root', type=Path, required=True)
    args = parser.parse_args()

    evidence = args.evidence.resolve()
    evidence.mkdir(parents=True, exist_ok=True)
    os.chmod(evidence, 0o700)
    profile_root = args.profile_root.resolve()
    profile_root.mkdir(parents=True, exist_ok=True)
    os.chmod(profile_root, 0o700)
    profile = profile_root / f'chrome-{args.phase}'
    if profile.exists():
        raise SystemExit(f'refusing non-fresh Chrome profile: {profile}')
    profile.mkdir(mode=0o700)
    work = profile_root / f'work-{args.phase}'
    work.mkdir(mode=0o700)
    nonce = secrets.token_hex(6)
    results: dict = {'phase': args.phase, 'started_utc': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()),
                     'fixture_messages': MESSAGES, 'steps': {}}

    process = None
    page = None
    try:
        with isolated_backend(work, pg_image=PG_IMAGE, redis_image=REDIS_IMAGE) as base:
            results['base'] = base
            with (evidence / 'chrome.log').open('wb') as log:
                process = subprocess.Popen([CHROME, '--headless=new', '--no-sandbox', '--disable-gpu',
                    '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
                    '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*',
                    f'--user-data-dir={profile}', 'about:blank'],
                    stdout=subprocess.DEVNULL, stderr=log, start_new_session=True)
            port = await wait_for_devtools_port(profile, process, 20)
            page = await create_page(port, base + '/', 20)
            await page.command('Page.bringToFront')
            await page.command('Accessibility.enable')
            version = await page.command('Browser.getVersion')
            results['chrome'] = version.get('product')
            results['user_agent'] = version.get('userAgent')

            # A real registered session and real REST history; the token stays in
            # browser localStorage and is never written to evidence or stdout.
            session = await page.evaluate(f'''(async () => {{
              const response = await fetch('/api/auth/register', {{method:'POST',
                headers:{{'content-type':'application/json'}},
                body:JSON.stringify({{email:'timeline-{nonce}@example.test', password:'Timeline-{nonce}-A9!', display_name:'Timeline {args.phase}'}})}});
              if (!response.ok) throw new Error('register: ' + response.status + ' ' + (await response.text()).slice(0,200));
              const value = await response.json();
              localStorage.setItem('aero_token', value.access_token);
              if (value.refresh_token) localStorage.setItem('aero_refresh', value.refresh_token);
              localStorage.setItem('aero_pid', value.participant.id);
              return {{participant: value.participant.id}};
            }})()''')
            results['participant'] = session['participant']

            room = await page.evaluate('''(async () => {
              const token = localStorage.getItem('aero_token');
              const response = await fetch('/api/rooms', {method:'POST',
                headers:{'content-type':'application/json', authorization:'Bearer ' + token},
                body:JSON.stringify({kind:'group', name:'A18 timeline matrix'})});
              if (!response.ok) throw new Error('room: ' + response.status + ' ' + (await response.text()).slice(0,200));
              return await response.json();
            })()''')
            room_id = room['id']
            results['room'] = room_id
            seeded = await page.evaluate(f'''(async () => {{
              const token = localStorage.getItem('aero_token');
              const ids = [];
              for (let index = 0; index < {MESSAGES}; index += 1) {{
                const text = index === 7 ? 'A18 locate needle'
                  : index === 8 ? 'A18 successor needle'
                  : index === 9 ? 'A18 collaboration needle'
                  : index === 10 ? 'A18 final needle'
                  : `A18 history row ${{String(index).padStart(3, '0')}}`;
                const response = await fetch('/api/rooms/{room_id}/messages', {{method:'POST',
                  headers:{{'content-type':'application/json', authorization:'Bearer ' + token}},
                  body:JSON.stringify({{blocks:[{{type:'text', content:text}}]}})}});
                if (!response.ok) throw new Error('seed ' + index + ': ' + response.status + ' ' + (await response.text()).slice(0,200));
                ids.push((await response.json()).id);
              }}
              return {{count: ids.length, target: ids[7], successor: ids[8], collaboration: ids[9],
                final: ids[10], oldest: ids[0], newest: ids[ids.length - 1]}};
            }})()''')
            results['fixture'] = {'count': seeded['count'], 'target': seeded['target'],
                                  'successor': seeded['successor'], 'collaboration': seeded['collaboration'],
                                  'final': seeded['final'], 'oldest': seeded['oldest'], 'newest': seeded['newest']}
            await page.command('Page.reload')
            await condition(page, 'document.querySelector(".chat-page")', 'authenticated chat shell', 90)
            await condition(page, 'document.querySelectorAll(".message-row").length === 100', 'first 100 message rows', 40)
            await page.evaluate('''(() => {
              window.confirm = () => true;
              document.querySelector('.message-scroll').scrollTop = 0;
            })()''')

            results['steps']['initial'] = {
                'focus': await page.evaluate(FOCUS_JS),
                'scroll': await page.evaluate(anchor_js()),
                'log': await page.evaluate(LOG_JS),
                'ax': await accessibility(page),
            }

            # Native Tab reachability at the top; Enter starts the first older page.
            trail = await tab_to(page, '加载更早')
            results['steps']['tab-to-load-older'] = {'trail': trail, 'focus': await page.evaluate(FOCUS_JS)}
            await press_key(page, 'Enter')
            await asyncio.sleep(0.05)
            results['steps']['load-older-immediate'] = {
                'focus': await page.evaluate(FOCUS_JS),
                'log': await page.evaluate(LOG_JS),
            }
            await wait_rows(page, 200, 'first older page')
            results['steps']['load-older-done'] = {
                'focus': await page.evaluate(FOCUS_JS),
                'log': await page.evaluate(LOG_JS),
                'ax': await accessibility(page),
            }

            # Reverse keyboard order remains native.
            refresh_focus = await focus_named_control(page, '刷新当前消息')
            await press_key(page, 'Tab', modifiers=8)
            results['steps']['shift-tab'] = {'before': refresh_focus, 'after': await page.evaluate(FOCUS_JS)}

            # A real scroll position, then an injected transport failure for the
            # second backward page.  The request really fails at the network layer.
            await set_real_scroll(page, 0.55)
            results['steps']['scroll-before-failure'] = await page.evaluate(anchor_js())
            await page.command('Fetch.enable', {'patterns': [
                {'urlPattern': '*before=*', 'requestStage': 'Request'}]})
            await focus_named_control(page, '加载更早')
            await press_key(page, 'Enter')
            paused = await pump_until_paused(page, time.monotonic() + 20)
            await page.command('Fetch.failRequest', {'requestId': paused['requestId'], 'errorReason': 'ConnectionRefused'})
            await page.command('Fetch.disable')
            await condition(page, 'document.querySelector(".message-scroll [role=alert]")', 'older read failure alert', 20)
            results['steps']['history-failure'] = {
                'focus': await page.evaluate(FOCUS_JS),
                'scroll': await page.evaluate(anchor_js()),
                'log': await page.evaluate(LOG_JS),
                'ax': await accessibility(page),
            }

            # Explicit keyboard retry from the same real scroll position.
            await focus_named_control(page, '加载更早')
            await press_key(page, 'Enter')
            await wait_rows(page, 300, 'retried older page')
            results['steps']['history-retry'] = {
                'focus': await page.evaluate(FOCUS_JS),
                'scroll': await page.evaluate(anchor_js(results['steps']['scroll-before-failure']['anchorId'])),
                'log': await page.evaluate(LOG_JS),
            }

            # Locate a message from the remaining, not-yet-loaded oldest page.
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '搜索与 AI');
              if (!button) throw new Error('missing research trigger');
              button.click();
            })()''')
            await condition(page, 'document.querySelector("[aria-label=搜索当前房间]")', 'research query input')
            await page.evaluate('''(() => {
              const input = document.querySelector('[aria-label=搜索当前房间]');
              input.value = 'A18 locate needle';
              input.dispatchEvent(new Event('input', {bubbles:true}));
            })()''')
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '搜索当前房间');
              if (!button) throw new Error('missing search button');
              button.click();
            })()''')
            await condition(page, '[...document.querySelectorAll("button")].some((el) => (el.textContent || "").trim() === "定位原消息")',
                            'search result locate action', 40)
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('button')].find((el) => (el.textContent || '').trim() === '定位原消息');
              button.click();
            })()''')
            located_selector = f'.located-message[data-message-id="{seeded["target"]}"]'
            await condition(page, f'document.querySelector({json.dumps(located_selector)})',
                            'located target row', 40)
            results['steps']['locate'] = {
                'focus': await page.evaluate(FOCUS_JS),
                'rows': await page.evaluate('document.querySelectorAll(".message-row").length'),
                'row': await page.evaluate(f'''(() => {{
                  const row = document.querySelector('.located-message[data-message-id={json.dumps(seeded["target"])}]');
                  return {{ariaCurrent: row?.getAttribute('aria-current'), tabIndex: row?.tabIndex,
                    hasFocusControl: [...document.querySelectorAll('button')].some((el) => (el.textContent || '').trim() === '聚焦已定位消息')}};
                }})()'''),
                'scroll': await page.evaluate(anchor_js()),
                'ax': await accessibility(page),
                'tabTrail': await tab_to(page, '聚焦已定位消息', 60) if args.phase == 'after' else [],
            }
            if args.phase == 'after':
                await press_key(page, 'Enter')
                await asyncio.sleep(0.1)
                results['steps']['locate-enter'] = {'focus': await page.evaluate(FOCUS_JS)}
                await press_key(page, 'Escape')
                await asyncio.sleep(0.1)
                results['steps']['locate-escape'] = {'focus': await page.evaluate(FOCUS_JS)}
            else:
                # Record the native Escape result even when no row was focusable.
                await press_key(page, 'Escape')
                await asyncio.sleep(0.1)
                results['steps']['locate-escape'] = {'focus': await page.evaluate(FOCUS_JS)}

            # Exhaust the final 20 rows while the timeline is at a real scroll
            # position.  The button must not drop focus to <body>.
            await set_real_scroll(page, 0.6)
            before_last = await page.evaluate(anchor_js())
            await focus_named_control(page, '加载更早')
            await press_key(page, 'Enter')
            await wait_rows(page, 320, 'last older page including located row')
            await asyncio.sleep(0.1)
            results['steps']['last-page'] = {
                'before': before_last,
                'focus': await page.evaluate(FOCUS_JS),
                'after': await page.evaluate(anchor_js(before_last['anchorId'])),
                'log': await page.evaluate(LOG_JS),
                'ax': await accessibility(page),
            }

            # Refresh at the same real scroll location.
            await set_real_scroll(page, 0.35)
            before_refresh = await page.evaluate(anchor_js())
            await focus_named_control(page, '刷新当前消息')
            await press_key(page, 'Enter')
            await condition(page, '''!document.querySelector('.message-history-controls')?.querySelector('button')?.disabled
              && !document.querySelector('[data-history-state=loading]')''', 'refresh finished', 30)
            await asyncio.sleep(0.2)
            results['steps']['refresh'] = {
                'before': before_refresh,
                'focus': await page.evaluate(FOCUS_JS),
                'after': await page.evaluate(anchor_js(before_refresh['anchorId'])),
                'log': await page.evaluate(LOG_JS),
                'ax': await accessibility(page),
            }

            # Two identical live arrivals from the same real REST path.  They are
            # sent one at a time and observed after each so a preview-only
            # implementation that never re-announces cannot pass.
            for label in ('first', 'second'):
                live_start_rows = await page.evaluate('document.querySelectorAll(".message-row").length')
                sent = await page.evaluate(f'''(async () => {{
                  const token = localStorage.getItem('aero_token');
                  const response = await fetch('/api/rooms/{room_id}/messages', {{method:'POST',
                    headers:{{'content-type':'application/json', authorization:'Bearer ' + token}},
                    body:JSON.stringify({{blocks:[{{type:'text', content:'A18 identical live arrival'}}]}})}});
                  const value = await response.json();
                  return {{status: response.status, id: value.id}};
                }})()''')
                results['steps'][f'live-{label}-send'] = {'startRows': live_start_rows, 'sent': sent}
                await condition(page, f'document.querySelectorAll(".message-row").length > {live_start_rows}',
                                f'{label} live row', 40)
                await asyncio.sleep(0.15)
                results['steps'][f'live-{label}'] = {
                    'focus': await page.evaluate(FOCUS_JS),
                    'rows': await page.evaluate('document.querySelectorAll(".message-row").length'),
                    'log': await page.evaluate(LOG_JS),
                    'ax': await accessibility(page),
                }
                write_json(evidence / 'matrix-partial.json', results)
                if label == 'first':
                    await page.evaluate('''(async () => {
                      const token = localStorage.getItem('aero_token');
                      const rows = [...document.querySelectorAll('.message-row')];
                      const row = rows[rows.length - 1];
                      const response = await fetch('/api/messages/' + row.dataset.messageId, {method:'DELETE',
                        headers:{authorization:'Bearer ' + token}});
                      if (!response.ok) throw new Error('delete: ' + response.status);
                    })()''')
                    await asyncio.sleep(0.3)
                    results['steps']['live-deleted'] = {
                        'focus': await page.evaluate(FOCUS_JS),
                        'log': await page.evaluate(LOG_JS),
                        'ax': await accessibility(page),
                    }
                if label == 'second':
                    await page.evaluate('''(async () => {
                      const token = localStorage.getItem('aero_token');
                      const rows = [...document.querySelectorAll('.message-row')];
                      const row = rows[rows.length - 1];
                      const response = await fetch('/api/messages/' + row.dataset.messageId + '/recall', {method:'POST',
                        headers:{authorization:'Bearer ' + token}});
                      if (!response.ok) throw new Error('recall: ' + response.status);
                    })()''')
                    await asyncio.sleep(0.3)
                    results['steps']['live-recalled'] = {
                        'focus': await page.evaluate(FOCUS_JS),
                        'log': await page.evaluate(LOG_JS),
                        'ax': await accessibility(page),
                    }

            # --- A18 residual interleavings on a fresh first page ---------------
            # The earlier matrix loaded all pages. Reload so the locate targets
            # used below are genuinely outside the current 100-row DOM page.
            await page.command('Page.reload')
            await condition(page, 'document.querySelector(".chat-page")', 'reloaded chat shell', 90)
            await condition(page, 'document.querySelectorAll(".message-row").length === 100', 'reloaded first page', 40)
            await page.evaluate('''(() => {
              window.confirm = () => true;
              const viewport = document.querySelector('.message-scroll');
              if (viewport) viewport.scrollTop = 0;
            })()''')

            late_row_selector = f'[data-message-id="{seeded["target"]}"]'
            late_located_selector = f'.located-message{late_row_selector}'
            successor_located_selector = f'.located-message[data-message-id="{seeded["successor"]}"]'
            final_located_selector = f'.located-message[data-message-id="{seeded["final"]}"]'
            collaboration_row_selector = f'[data-message-id="{seeded["collaboration"]}"]'

            # 1. A pending locate must not merge, mark or scroll after its
            #    originating dialog is closed with native Escape and focus moves.
            await page.command('Fetch.enable', {'patterns': [
                {'urlPattern': '*api/messages/*', 'requestStage': 'Request'}]})
            await open_research_search(page, 'A18 locate needle')
            await click_research_locate(page, 'A18 locate needle')
            held_late = await wait_paused(page, time.monotonic() + 20,
                lambda params: params.get('request', {}).get('method') == 'GET'
                and seeded['target'] in params.get('request', {}).get('url', ''))
            await press_key(page, 'Escape')
            await condition(page, '!document.querySelector(".research-dialog")', 'research closed during locate', 20)
            late_tab_trail = await tab_to(page, '刷新当前消息', 60)
            late_focus_before = await page.evaluate(FOCUS_JS)
            late_scroll_before = await page.evaluate(anchor_js())
            await page.command('Fetch.continueRequest', {'requestId': held_late['requestId']})
            await page.command('Fetch.disable')
            await asyncio.sleep(0.6)
            results['steps']['late-locate-after-close'] = {
                'heldUrl': held_late.get('request', {}).get('url', ''),
                'tabTrail': late_tab_trail,
                'focusBeforeRelease': late_focus_before,
                'focusAfterRelease': await page.evaluate(FOCUS_JS),
                'scrollBeforeRelease': late_scroll_before,
                'scrollAfterRelease': await page.evaluate(anchor_js()),
                'rowPresent': await page.evaluate(
                    f'document.querySelector({json.dumps(late_row_selector)}) !== null'),
                'located': await page.evaluate(
                    f'document.querySelector({json.dumps(late_located_selector)}) !== null'),
                'announcer': await page.evaluate(ANNOUNCER_JS),
            }
            write_json(evidence / 'matrix-partial.json', results)

            # 2. A stale research locate must not overwrite a collaboration
            #    successor (the real task-source entry).
            task_a = await create_source_task(page, room_id, seeded['successor'], 'A18 collaboration successor')
            results['steps']['successor-task-a'] = {'create': task_a}
            await page.command('Fetch.enable', {'patterns': [
                {'urlPattern': '*api/messages/*', 'requestStage': 'Request'}]})
            await open_research_search(page, 'A18 locate needle')
            await click_research_locate(page, 'A18 locate needle')
            held_old_a = await wait_paused(page, time.monotonic() + 20,
                lambda params: params.get('request', {}).get('method') == 'GET'
                and seeded['target'] in params.get('request', {}).get('url', ''))
            await close_dialog(page, '.research-dialog')
            await open_collaboration_task(page, 'A18 collaboration successor')
            await click_task_locate(page, 'A18 collaboration successor')
            await pump_until_js(page, time.monotonic() + 30,
                f'document.querySelector({json.dumps(successor_located_selector)})',
                held_old_a['requestId'], 'collaboration successor locate')
            successor_before = await page.evaluate(FOCUS_JS)
            await page.command('Fetch.continueRequest', {'requestId': held_old_a['requestId']})
            await page.command('Fetch.disable')
            await asyncio.sleep(0.6)
            results['steps']['successor-collaboration-after-research'] = {
                'focusBeforeRelease': successor_before,
                'focusAfterRelease': await page.evaluate(FOCUS_JS),
                'successorLocated': await page.evaluate(
                    f'document.querySelector({json.dumps(successor_located_selector)}) !== null'),
                'locatedIdAfterRelease': await page.evaluate(
                    "document.querySelector('.located-message')?.getAttribute('data-message-id') ?? ''"),
                'oldRowPresent': await page.evaluate(
                    f'document.querySelector({json.dumps(late_row_selector)}) !== null'),
                'scrollAfterRelease': await page.evaluate(anchor_js()),
                'announcer': await page.evaluate(ANNOUNCER_JS),
            }
            await close_dialog(page, '.collaboration-dialog')

            # 3. A stale collaboration locate must not overwrite a research
            #    successor (reverse actual entry).
            task_b = await create_source_task(page, room_id, seeded['collaboration'], 'A18 stale collaboration target')
            results['steps']['successor-task-b'] = {'create': task_b}
            await page.command('Fetch.enable', {'patterns': [
                {'urlPattern': '*api/messages/*', 'requestStage': 'Request'}]})
            await open_collaboration_task(page, 'A18 stale collaboration target')
            await click_task_locate(page, 'A18 stale collaboration target')
            held_old_b = await wait_paused(page, time.monotonic() + 20,
                lambda params: params.get('request', {}).get('method') == 'GET'
                and seeded['collaboration'] in params.get('request', {}).get('url', ''))
            await close_dialog(page, '.collaboration-dialog')
            await open_research_search(page, 'A18 final needle')
            await click_research_locate(page, 'A18 final needle')
            await pump_until_js(page, time.monotonic() + 30,
                f'document.querySelector({json.dumps(final_located_selector)})',
                held_old_b['requestId'], 'research successor locate')
            successor_b_before = await page.evaluate(FOCUS_JS)
            await page.command('Fetch.continueRequest', {'requestId': held_old_b['requestId']})
            await page.command('Fetch.disable')
            await asyncio.sleep(0.6)
            results['steps']['successor-research-after-collaboration'] = {
                'focusBeforeRelease': successor_b_before,
                'focusAfterRelease': await page.evaluate(FOCUS_JS),
                'successorLocated': await page.evaluate(
                    f'document.querySelector({json.dumps(final_located_selector)}) !== null'),
                'locatedIdAfterRelease': await page.evaluate(
                    "document.querySelector('.located-message')?.getAttribute('data-message-id') ?? ''"),
                'oldRowPresent': await page.evaluate(
                    f'document.querySelector({json.dumps(collaboration_row_selector)}) !== null'),
                'scrollAfterRelease': await page.evaluate(anchor_js()),
                'announcer': await page.evaluate(ANNOUNCER_JS),
            }
            await close_dialog(page, '.research-dialog')

            # 4. A real WS arrival during a pending refresh must be announced
            #    once, and the history merge must not announce old rows.
            await page.command('Page.reload')
            await condition(page, 'document.querySelector(".chat-page")', 'refresh matrix chat shell', 90)
            await condition(page, 'document.querySelectorAll(".message-row").length === 100', 'refresh matrix first page', 40)
            await page.evaluate('window.confirm = () => true')
            await page.command('Fetch.enable', {'patterns': [
                {'urlPattern': '*messages?limit=*', 'requestStage': 'Request'}]})
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('.message-history-controls button')]
                .find((el) => (el.textContent || '').trim() === '刷新当前消息');
              if (!button) throw new Error('missing refresh button');
              button.focus(); button.click();
            })()''')
            held_refresh = await wait_paused(page, time.monotonic() + 20,
                lambda params: params.get('request', {}).get('method') == 'GET'
                and 'limit=100' in params.get('request', {}).get('url', '')
                and 'before=' not in params.get('request', {}).get('url', ''))
            refresh_start_rows = await page.evaluate('document.querySelectorAll(".message-row").length')
            sent_refresh_live = await send_message(page, room_id, 'A18 refresh live body 1')
            announced_success = await wait_optional(page,
                "document.querySelector('[data-message-announcer]')?.textContent?.includes('新到达 1 条消息')",
                'live announcement during pending refresh', 3.0)
            await page.command('Fetch.continueRequest', {'requestId': held_refresh['requestId']})
            await page.command('Fetch.disable')
            await condition(page, "document.querySelector('[data-history-status]')?.textContent === '当前消息已刷新。'",
                            'refresh after live arrival', 30)
            await asyncio.sleep(0.2)
            success_announcer = await page.evaluate(ANNOUNCER_JS)
            results['steps']['refresh-live-success'] = {
                'startRows': refresh_start_rows,
                'sent': sent_refresh_live,
                'announcedBeforeRelease': announced_success,
                'announcerAfter': success_announcer,
                'bodyInAnnouncement': 'A18 refresh live body 1' in success_announcer,
                'status': await page.evaluate("document.querySelector('[data-history-status]')?.textContent ?? ''"),
                'log': await page.evaluate(LOG_JS),
            }
            write_json(evidence / 'matrix-partial.json', results)

            await page.command('Fetch.enable', {'patterns': [
                {'urlPattern': '*messages?limit=*', 'requestStage': 'Request'}]})
            await page.evaluate('''(() => {
              const button = [...document.querySelectorAll('.message-history-controls button')]
                .find((el) => (el.textContent || '').trim() === '刷新当前消息');
              if (!button) throw new Error('missing refresh button');
              button.focus(); button.click();
            })()''')
            held_refresh_fail = await wait_paused(page, time.monotonic() + 20,
                lambda params: params.get('request', {}).get('method') == 'GET'
                and 'limit=100' in params.get('request', {}).get('url', '')
                and 'before=' not in params.get('request', {}).get('url', ''))
            sent_refresh_fail = await send_message(page, room_id, 'A18 refresh live body 2')
            announced_failure = await wait_optional(page,
                "document.querySelector('[data-message-announcer]')?.textContent?.includes('新到达 2 条消息')",
                'second live announcement during pending refresh', 3.0)
            await page.command('Fetch.failRequest', {'requestId': held_refresh_fail['requestId'],
                                                     'errorReason': 'ConnectionRefused'})
            await page.command('Fetch.disable')
            await condition(page, 'document.querySelector(".message-scroll [role=alert]")',
                            'refresh failure alert after live arrival', 20)
            await asyncio.sleep(0.2)
            failure_announcer = await page.evaluate(ANNOUNCER_JS)
            results['steps']['refresh-live-failure'] = {
                'sent': sent_refresh_fail,
                'announcedBeforeRelease': announced_failure,
                'announcerAfter': failure_announcer,
                'bodyInAnnouncement': 'A18 refresh live body 2' in failure_announcer,
                'alert': await page.evaluate(
                    "document.querySelector('.message-scroll [role=alert]')?.textContent ?? ''"),
                'log': await page.evaluate(LOG_JS),
            }
            write_json(evidence / 'matrix-partial.json', results)

            results['finished_utc'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
            write_json(evidence / 'matrix.json', results)
            write_json(evidence / 'run-result.json', {'phase': args.phase, 'ok': True,
                                                      'finished_utc': results['finished_utc']})

            if args.phase == 'after':
                failures = []
                log = results['steps']['initial']['log']
                if log['logLive'] != 'off':
                    failures.append('message log is not aria-live=off')
                if log['controlsInsideLog']:
                    failures.append('history controls remain inside the message log')
                load_done = results['steps']['load-older-done']
                if (load_done['focus'] or {}).get('tag') == 'BODY':
                    failures.append('focus fell to body after loading an older page')
                last_page = results['steps']['last-page']
                if (last_page['focus'] or {}).get('tag') == 'BODY':
                    failures.append('focus fell to body on the last older page')
                if not (last_page['log']['buttons'] and last_page['log']['buttons'][0].get('ariaDisabled') == 'true'):
                    failures.append('exhausted older-page control did not keep a stable landing point')
                locate = results['steps']['locate']
                if not locate['row'].get('hasFocusControl'):
                    failures.append('located row has no explicit keyboard focus control')
                if (results['steps']['locate-enter']['focus'] or {}).get('messageId') != results['fixture']['target']:
                    failures.append('native Enter did not focus the located row')
                if (results['steps']['locate-escape']['focus'] or {}).get('text') != '聚焦已定位消息':
                    failures.append('Escape did not return to the locate control')
                first_live = results['steps']['live-first']['log']['statuses']
                second_live = results['steps']['live-second']['log']['statuses']
                if not any('新' in item['text'] for item in first_live):
                    failures.append('first live arrival was not announced')
                if json.dumps(first_live, ensure_ascii=False) == json.dumps(second_live, ensure_ascii=False):
                    failures.append('identical second live arrival did not change the live projection')
                all_announcements = json.dumps([
                    results['steps']['live-first']['log']['statuses'],
                    results['steps']['live-second']['log']['statuses'],
                    results['steps']['live-deleted']['log']['statuses'],
                ], ensure_ascii=False)
                if 'A18 identical live arrival' in all_announcements:
                    failures.append('hidden announcement retained message body text')
                checks = (
                    ('older prepend after retry', results['steps']['scroll-before-failure'], results['steps']['history-retry']['scroll']),
                    ('last prepend', last_page['before'], last_page['after']),
                    ('refresh', before_refresh, results['steps']['refresh']['after']),
                )
                for label, before, after in checks:
                    if before.get('scrollTop', 0) <= 0:
                        failures.append(f'{label}: scroll position was not real (scrollTop=0)')
                    if before.get('anchorId') != after.get('anchorId') or before.get('anchorId') is None:
                        failures.append(f'{label}: visible anchor changed')
                    elif abs((before.get('anchorOffset') or 0) - (after.get('anchorOffset') or 0)) > 2:
                        failures.append(f'{label}: anchor moved {before.get("anchorOffset")} -> {after.get("anchorOffset")}')
                statuses = results['steps']['initial']['log']['statuses']
                if any(item.get('insideLog') for item in statuses):
                    failures.append('history/status projection remains inside the message log')
                alerts = results['steps']['history-failure']['log']['alerts']
                if not alerts or any(item.get('insideLog') for item in alerts):
                    failures.append('history read failure is not an alert outside the message log')
                if (results['steps']['history-failure']['focus'] or {}).get('text') != '加载更早消息':
                    failures.append('read failure moved focus away from the retry control')
                if (results['steps']['refresh']['focus'] or {}).get('text') != '刷新当前消息':
                    failures.append('refresh moved focus away from its control')
                late = results['steps']['late-locate-after-close']
                if late['rowPresent'] or late['located']:
                    failures.append('closed-dialog stale locate merged or marked after Escape')
                if (late['focusBeforeRelease'] or {}).get('text') != (late['focusAfterRelease'] or {}).get('text'):
                    failures.append('closed-dialog stale locate changed focus')
                if (late['focusAfterRelease'] or {}).get('tag') == 'BODY':
                    failures.append('closed-dialog stale locate dropped focus to body')
                if late['scrollBeforeRelease'].get('scrollTop') != late['scrollAfterRelease'].get('scrollTop'):
                    failures.append('closed-dialog stale locate scrolled the timeline')
                for key, target_key, label in (
                    ('successor-collaboration-after-research', 'successor', 'collaboration successor'),
                    ('successor-research-after-collaboration', 'final', 'research successor'),
                ):
                    step = results['steps'][key]
                    if not step['successorLocated']:
                        failures.append(f'{label}: successor was not located')
                    if step['locatedIdAfterRelease'] != results['fixture'][target_key]:
                        failures.append(f'{label}: stale locate replaced the successor')
                    if step['oldRowPresent']:
                        failures.append(f'{label}: stale locate merged the old target')
                refresh_success = results['steps']['refresh-live-success']
                if not refresh_success['announcedBeforeRelease']:
                    failures.append('live message during pending refresh was not announced')
                if '新到达 1 条消息' not in refresh_success['announcerAfter']:
                    failures.append('live announcement was lost after refresh success')
                if refresh_success['bodyInAnnouncement']:
                    failures.append('live announcement retained message body text')
                if refresh_success['status'] != '当前消息已刷新。':
                    failures.append('refresh success status missing after live arrival')
                refresh_failure = results['steps']['refresh-live-failure']
                if not refresh_failure['announcedBeforeRelease']:
                    failures.append('second live message during pending refresh was not announced')
                if '新到达 2 条消息' not in refresh_failure['announcerAfter']:
                    failures.append('live announcement was lost after refresh failure')
                if refresh_failure['bodyInAnnouncement']:
                    failures.append('failed-refresh announcement retained message body text')
                if not refresh_failure['alert']:
                    failures.append('refresh failure alert missing after live arrival')
                if failures:
                    write_json(evidence / 'failures.json', failures)
                    raise RuntimeError('after-matrix assertions failed: ' + '; '.join(failures))
            return 0
    finally:
        if page is not None:
            await page.close()
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


if __name__ == '__main__':
    try:
        raise SystemExit(asyncio.run(main()))
    except Exception as error:
        print(f'A18 timeline matrix FAILED: {type(error).__name__}: {error}', file=sys.stderr)
        raise
