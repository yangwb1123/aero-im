#!/usr/bin/env python3
"""I19 real-Chrome lifecycle evidence for bounded invitation options.

Covers: default and chosen options, fixed-input confirmation, unknown create
outcome, server-driven expiry, redemption cap with idempotent repeat, real
revocation, and the late committed-response race: create committed but its
response held, list refresh, revoke the same invitation, release the response —
the plaintext must never appear.

Uses one owned fresh PostgreSQL + current rebuilt server, four isolated Chrome
profiles, and the task Docker wrapper via PATH. Never touches shared services.
"""
from __future__ import annotations

import argparse
import asyncio
import contextlib
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'scripts'))
from sfu_browser_smoke import create_page, wait_for_devtools_port  # noqa: E402
from im_ui_backend import isolated_backend, stop  # noqa: E402
from im_ui_controls import condition, click, input_value, close_dialog, register, lose_committed_write_response  # noqa: E402
from im_browser_smoke import fixture_sql, ulid_uuid  # noqa: E402

CONFIRM = 'window.__confirms=[];window.confirm=(message)=>{window.__confirms.push(String(message));return true;};'
COUNTER = '''(() => {
  window.__invitePosts = 0; window.__acceptPosts = 0;
  const original = window.fetch;
  window.fetch = async (...args) => {
    const response = await original(...args);
    const method = String(args[1]?.method || 'GET').toUpperCase();
    const path = new URL(String(args[0]), location.href).pathname;
    if (method === 'POST' && path.endsWith('/invitations')) window.__invitePosts += 1;
    if (method === 'POST' && path.endsWith('/api/invitations/accept')) window.__acceptPosts += 1;
    return response;
  };
})()'''
# Hold the next successful invitation POST after the server committed it, then
# release it on demand. The cloned body is kept only to prove the token never
# renders; it is never logged.
HOLD = '''(() => {
  const previous = window.fetch;
  window.__heldInviteBody = null;
  window.__releaseHeldInvite = null;
  window.__holdNextInvite = true;
  window.fetch = async (...args) => {
    const response = await previous(...args);
    const method = String(args[1]?.method || 'GET').toUpperCase();
    const path = new URL(String(args[0]), location.href).pathname;
    if (window.__holdNextInvite && method === 'POST' && path.endsWith('/invitations') && response.ok) {
      window.__holdNextInvite = false;
      window.fetch = previous;
      window.__heldInviteBody = await response.clone().json();
      await new Promise((resolve) => { window.__releaseHeldInvite = resolve; });
    }
    return response;
  };
})()'''
# Hold the next successful invitation GET after the server answered it, so a
# revocation page can be delivered in the same task as the late create response.
HOLD_LIST = '''(() => {
  const previous = window.fetch;
  window.__heldListResponse = null;
  window.__releaseHeldList = null;
  window.__holdNextList = false;
  window.fetch = async (...args) => {
    const response = await previous(...args);
    const method = String(args[1]?.method || 'GET').toUpperCase();
    const path = new URL(String(args[0]), location.href).pathname;
    if (window.__holdNextList && method === 'GET' && path.endsWith('/invitations') && response.ok) {
      window.__holdNextList = false;
      window.fetch = previous;
      window.__heldListResponse = await response.clone().json();
      await new Promise((resolve) => { window.__releaseHeldList = resolve; });
    }
    return response;
  };
})()'''
# Installed before a held response is released: records any transient insertion
# of the one-time textarea even if a later list refresh would clear it again.
LEAK_OBSERVER = '''(() => {
  const token = window.__heldInviteBody?.token || '';
  window.__inviteLeak = { appeared: false, detail: null, samples: 0 };
  const flag = (detail) => {
    if (!window.__inviteLeak.appeared) window.__inviteLeak.firstAt = performance.now();
    window.__inviteLeak.appeared = true; window.__inviteLeak.detail = detail;
  };
  const check = () => {
    window.__inviteLeak.samples += 1;
    const textarea = document.querySelector("textarea[aria-label=邀请链接]");
    const rendered = token ? document.body.textContent.includes(token) : false;
    const stored = token ? Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\\n').includes(token) : false;
    if ((textarea && token && String(textarea.value).includes(token)) || rendered || stored) {
      flag({textarea: !!textarea, rendered, stored, via: 'sample'});
    }
  };
  window.__inviteLeakCheck = check;
  check();
  window.__inviteLeakTimer = setInterval(check, 10);
  window.__inviteLeakObserver = new MutationObserver((records) => {
    for (const record of records) for (const node of record.addedNodes) {
      if (node.nodeType !== 1) continue;
      const el = node.matches('textarea[aria-label=邀请链接]') ? node : node.querySelector?.('textarea[aria-label=邀请链接]');
      if (el && token && String(el.value).includes(token)) {
        flag({textarea: true, rendered: true, stored: false, via: 'mutation'});
      }
    }
    check();
  });
  window.__inviteLeakObserver.observe(document.documentElement, {subtree: true, childList: true, characterData: true, attributes: true});
})()'''
STOP_LEAK_OBSERVER = '''(() => {
  clearInterval(window.__inviteLeakTimer);
  window.__inviteLeakObserver?.disconnect();
  const token = window.__heldInviteBody?.token || '';
  const textarea = document.querySelector("textarea[aria-label=邀请链接]");
  window.__inviteLeak.finalTextarea = !!(textarea && token && String(textarea.value).includes(token));
  window.__inviteLeak.stoppedAt = performance.now();
  return window.__inviteLeak;
})()'''

log_file = None


def out(value: str = '') -> None:
    print(value, flush=True)
    if log_file is not None:
        log_file.write(str(value) + '\n')
        log_file.flush()


async def start_chrome(directory: Path, chrome: str, index: int):
    profile = directory / f'chrome-{index}'
    profile.mkdir(mode=0o700)
    log = (directory / f'chrome-{index}.log').open('wb')
    process = subprocess.Popen([chrome, '--headless=new', '--no-sandbox', '--disable-gpu',
        '--disable-dev-shm-usage', '--disable-background-timer-throttling', '--no-first-run',
        '--no-default-browser-check', '--remote-debugging-port=0', '--remote-allow-origins=*',
        f'--user-data-dir={profile}', 'about:blank'], stdout=subprocess.DEVNULL,
        stderr=log, start_new_session=True)
    try:
        port = await wait_for_devtools_port(profile, process, 15)
    except Exception:
        diagnostics = (directory / f'chrome-{index}.log').read_text(errors='replace')[-4000:]
        stop(process)
        raise RuntimeError(f'Chrome {index} startup failed: {diagnostics}')
    return process, port


async def prepare(page):
    await page.command('Emulation.setDeviceMetricsOverride', {'width': 1280, 'height': 900, 'deviceScaleFactor': 1, 'mobile': False})
    await page.command('Page.addScriptToEvaluateOnNewDocument', {'source': CONFIRM})
    await page.evaluate(CONFIRM)
    await page.evaluate(COUNTER)


async def open_workspace(page):
    await click(page, '工作区与成员')
    await condition(page, 'document.querySelector("[role=dialog]")', 'workspace dialog opens')


async def create_team(page, name, slug):
    await open_workspace(page)
    await condition(page, 'document.querySelector("details.workspace-section")', 'create workspace form present')
    await page.evaluate('document.querySelector("details.workspace-section").open = true')
    await input_value(page, 'input[aria-label="工作区名称"]', name)
    await input_value(page, 'input[aria-label="工作区标识"]', slug)
    await click(page, '创建工作区', 'document.querySelector("[role=dialog]")')
    await condition(page, f'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === {json.dumps(name)}', 'created workspace selected')


async def select_options(page, uses: str, hours: str):
    await page.evaluate(f'''(() => {{
      for (const [label, value] of [['邀请使用次数', {json.dumps(uses)}], ['邀请有效期', {json.dumps(hours)}]]) {{
        const select = document.querySelector(`select[aria-label="${{label}}"]`);
        if (!select) throw new Error('missing invitation option: ' + label);
        select.value = value; select.dispatchEvent(new Event('change', {{bubbles: true}}));
      }}
    }})()''')


def pg(directory: Path, statement: str) -> str:
    return fixture_sql(directory, statement)


def pg_invitation(directory: Path, invitation_id: str, column: str) -> str:
    return pg(directory, f"SELECT {column} FROM invitations WHERE id='{ulid_uuid(invitation_id)}'")


async def accept(page, link: str):
    await open_workspace(page)
    await input_value(page, 'input[aria-label="邀请 token 或链接"]', link)
    before = await page.evaluate('window.__acceptPosts')
    await click(page, '接受邀请', 'document.querySelector("[role=dialog]")')
    return before


async def run_flow(base: str, directory: Path, chrome: str):
    evidence = {'base': base, 'utc_start': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime()), 'steps': []}
    processes = []
    pages = []
    nonce = secrets.token_hex(5)
    try:
        for index in range(4):
            process, port = await start_chrome(directory, chrome, index)
            processes.append(process)
            pages.append(await create_page(port, base + '/', 15))
        a, b, c, d = pages
        for page in pages:
            await prepare(page)
        await register(a, 'I19-Alice', nonce)
        await register(b, 'I19-Bob', nonce)
        await register(c, 'I19-Carol', nonce)
        await register(d, 'I19-Dave', nonce)
        out('registered=4')
        await create_team(a, 'I19 team', f'i19-{nonce}')
        team = await a.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
        team_uuid = str(ulid_uuid(team))
        out(f'team={team}')
        evidence['team'] = team
        await close_dialog(a)

        # Defaults visible and preserved.
        await open_workspace(a)
        await condition(a, '[...document.querySelectorAll("button")].some(el => el.textContent.trim() === "生成邀请链接")', 'owner invitation controls')
        defaults = await a.evaluate('''({uses:document.querySelector('select[aria-label="邀请使用次数"]').value,
          hours:document.querySelector('select[aria-label="邀请有效期"]').value})''')
        if defaults != {'uses': '1', 'hours': '72'}:
            raise RuntimeError(f'defaults changed: {defaults}')
        evidence['steps'].append({'defaults': defaults})

        # Ambiguous create: server commits, the browser loses the response.
        await select_options(a, '2', '24')
        await lose_committed_write_response(a, '/invitations')
        await click(a, '生成邀请链接', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector("[role=alert]")?.textContent.includes("未确认")', 'unknown create outcome is reported')
        await asyncio.sleep(1.2)
        posts = await a.evaluate('window.__invitePosts')
        count = int(pg(directory, f"SELECT count(*) FROM invitations WHERE workspace_id='{team_uuid}'"))
        if posts != 1 or count != 1:
            raise RuntimeError(f'unknown-outcome create auto-retried or did not persist: posts={posts} rows={count}')
        await condition(a, 'document.querySelector(".invitation-list li")?.textContent.includes("已使用 0/2")', 'ambiguous create appears in the list')
        ambiguous_first = await a.evaluate('document.querySelector(".invitation-list li")?.dataset.invitationId || ""')
        if await a.evaluate('!!document.querySelector("textarea[aria-label=邀请链接]")'):
            raise RuntimeError('lost response rendered a plaintext token')
        summary = await a.evaluate('window.__confirms.at(-1) || ""')
        for text in ('member', '2 次', '24 小时'):
            if text not in summary:
                raise RuntimeError(f'confirmation summary missing {text}')
        evidence['steps'].append({'unknown_outcome': {'posts_after_wait': posts, 'pg_rows': count}})

        # Explicit retry must warn about a possible duplicate, and only then create.
        await click(a, '生成邀请链接', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector("textarea[aria-label=邀请链接]")?.value', 'explicit retry creates a link')
        duplicate_summary = await a.evaluate('window.__confirms.at(-1) || ""')
        if '上次创建结果未确认' not in duplicate_summary or '可能重复' not in duplicate_summary:
            raise RuntimeError('duplicate risk not explicit')
        posts = await a.evaluate('window.__invitePosts')
        count = int(pg(directory, f"SELECT count(*) FROM invitations WHERE workspace_id='{team_uuid}'"))
        if posts != 2 or count != 2:
            raise RuntimeError(f'retry count mismatch: posts={posts} rows={count}')
        await condition(a, f'document.querySelector(".invitation-list li")?.dataset.invitationId && document.querySelector(".invitation-list li")?.dataset.invitationId !== {json.dumps(ambiguous_first)}', 'retried invitation is listed')
        link2 = await a.evaluate('document.querySelector("textarea[aria-label=邀请链接]").value')
        invite2 = await a.evaluate('document.querySelector(".invitation-list li")?.dataset.invitationId')
        display_expiry = await a.evaluate('document.querySelector("time")?.textContent || ""')
        pg_epoch = int(pg_invitation(directory, invite2, 'extract(epoch from expires_at)::bigint'))
        parsed = await a.evaluate(f'Date.parse({json.dumps(display_expiry)})')
        if not isinstance(parsed, (int, float)) or abs(parsed / 1000 - pg_epoch) > 5:
            raise RuntimeError(f'server expiry not displayed: parsed={parsed!r} pg={pg_epoch}')
        evidence['steps'].append({'explicit_retry': {'posts': posts, 'pg_rows': count,
                                                      'expiry_display_matches_pg': True, 'pg_epoch': pg_epoch}})

        # Two redemptions consume the cap; a third non-member is refused.
        before_b = await accept(b, link2)
        await condition(b, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "I19 team"', 'first redemption joins')
        await close_dialog(b)
        before_c = await accept(c, link2)
        await condition(c, 'document.querySelector("select[aria-label=切换工作区]").selectedOptions[0]?.textContent === "I19 team"', 'second redemption joins')
        await close_dialog(c)
        use_count = pg_invitation(directory, invite2, 'use_count')
        if use_count != '2':
            raise RuntimeError(f'redemption cap not consumed exactly twice: {use_count}')
        before_d = await accept(d, link2)
        await condition(d, 'document.querySelector("[role=alert]")?.textContent.includes("expired, revoked, or already used")', 'exhausted invitation refused')
        if await d.evaluate('window.__acceptPosts') <= before_d:
            raise RuntimeError('exhausted redemption did not reach the server')
        before_b2 = await accept(b, link2)
        await condition(b, 'document.querySelector("[role=dialog] [role=status]")?.textContent.includes("邀请已兑换")', 'same-participant repeat is idempotent')
        if await b.evaluate('window.__acceptPosts') <= before_b2:
            raise RuntimeError('idempotent repeat did not reach the server')
        await close_dialog(b)
        use_count = pg_invitation(directory, invite2, 'use_count')
        if use_count != '2':
            raise RuntimeError(f'idempotent repeat consumed another use: {use_count}')
        evidence['steps'].append({'redemption_cap': {'use_count': use_count, 'accepted': ['bob', 'carol'], 'refused': 'dave', 'repeat': 'bob'}})
        await close_dialog(d)

        # Fresh list refresh shows exhaustion without token.
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        row2 = f'document.querySelector(\'.invitation-list li[data-invitation-id="{invite2}"]\')'
        await condition(a, f'{row2}?.textContent.includes("已用尽") && {row2}?.textContent.includes("已使用 2/2")', 'exhausted row is attributed server-side')
        if await a.evaluate(f'{row2}?.textContent.includes("secret") || {row2}?.textContent.includes("token")'):
            raise RuntimeError('list leaked a token field')

        # Short-TTL API fixture proves real expiry; it is not presented as a UI-option duration.
        short = await a.evaluate('''(async () => {
          const team = document.querySelector('select[aria-label=切换工作区]').value;
          const response = await fetch(`/api/workspaces/${team}/invitations`, {method:'POST',
            headers:{'Content-Type':'application/json', Authorization:`Bearer ${localStorage.getItem('aero_token')}`},
            body: JSON.stringify({role:'member', max_uses:1, expires_in_secs:2})});
          return {status: response.status, body: await response.json()};
        })()''')
        if short.get('status') != 200:
            raise RuntimeError(f'short-TTL fixture rejected: {short.get("status")}')
        short_id = short['body']['id']; short_token = short['body']['token']
        await asyncio.sleep(2.6)
        expired = pg_invitation(directory, short_id, 'expires_at < now()')
        if expired != 't':
            raise RuntimeError('short-TTL fixture did not expire in PostgreSQL')
        before_d = await accept(d, short_token)
        await condition(d, 'document.querySelector("[role=alert]")?.textContent.includes("expired, revoked, or already used")', 'expired invitation refused')
        if await d.evaluate('window.__acceptPosts') <= before_d:
            raise RuntimeError('expired redemption did not reach the server')
        if pg_invitation(directory, short_id, 'use_count') != '0':
            raise RuntimeError('expired invitation consumed a use')
        await close_dialog(d)
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        row_short = f'document.querySelector(\'.invitation-list li[data-invitation-id="{short_id}"]\')'
        await condition(a, f'{row_short}?.textContent.includes("已过期")', 'expired row shown in current UI')
        evidence['steps'].append({'expiry': {'invitation': short_id, 'pg_expired': expired, 'use_count': '0'}})

        # Default options (1/72) plus revocation in the list.
        await select_options(a, '1', '72')
        await click(a, '生成邀请链接', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelector("textarea[aria-label=邀请链接]")?.value', 'default invitation created')
        default_summary = await a.evaluate('window.__confirms.at(-1) || ""')
        for text in ('1 次', '72 小时'):
            if text not in default_summary:
                raise RuntimeError(f'default summary missing {text}')
        await condition(a, f'document.querySelector(".invitation-list li")?.dataset.invitationId && document.querySelector(".invitation-list li")?.dataset.invitationId !== {json.dumps(short_id)}', 'default invitation is listed')
        default_link = await a.evaluate('document.querySelector("textarea[aria-label=邀请链接]").value')
        default_id = await a.evaluate('document.querySelector(".invitation-list li")?.dataset.invitationId')
        row_default = f'document.querySelector(\'.invitation-list li[data-invitation-id="{default_id}"]\')'
        await click(a, '撤销此邀请', row_default)
        await condition(a, f'{row_default}?.textContent.includes("已撤销") && !document.querySelector("textarea[aria-label=邀请链接]")', 'revocation clears the plaintext and shows revoked')
        before_d = await accept(d, default_link)
        await condition(d, 'document.querySelector("[role=alert]")?.textContent.includes("expired, revoked, or already used")', 'revoked invitation refused')
        if await d.evaluate('window.__acceptPosts') <= before_d:
            raise RuntimeError('revoked redemption did not reach the server')
        dave_id = await d.evaluate('localStorage.getItem("aero_pid")')
        membership = pg(directory, f"SELECT count(*) FROM workspace_members WHERE workspace_id='{team_uuid}' AND participant_id='{ulid_uuid(dave_id)}'")
        if membership != '0':
            raise RuntimeError('revoked invitation created a membership')
        evidence['steps'].append({'default_and_revoke': {'default_use_hours': '1/72', 'revoked': default_id, 'dave_membership': membership}})
        await close_dialog(d)

        # Late committed response: hold the real POST response, refresh, revoke
        # the same invitation, then deliver the response. The plaintext must not
        # reappear and no second create may happen.
        await select_options(a, '2', '24')
        posts_before_race = await a.evaluate('window.__invitePosts')
        await a.evaluate(HOLD)
        await click(a, '生成邀请链接', 'document.querySelector("[role=dialog]")')
        await condition(a, 'window.__holdNextInvite === false && !!window.__heldInviteBody', 'committed invitation response is held')
        previous_first = await a.evaluate('document.querySelector(".invitation-list li")?.dataset.invitationId || ""')
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        await condition(a, f'document.querySelector(".invitation-list li")?.dataset.invitationId && document.querySelector(".invitation-list li")?.dataset.invitationId !== {json.dumps(previous_first)}', 'refreshed list shows the held invitation')
        held_id = await a.evaluate('document.querySelector(".invitation-list li").dataset.invitationId')
        if held_id in (invite2, default_id, short_id):
            raise RuntimeError('held invitation was not the newest row')
        row_held = f'document.querySelector(\'.invitation-list li[data-invitation-id="{held_id}"]\')'
        await condition(a, f'{row_held}?.textContent.includes("已使用 0/2")', 'held invitation is visible before its response')
        await click(a, '撤销此邀请', row_held)
        await condition(a, f'{row_held}?.textContent.includes("已撤销") && !document.querySelector("textarea[aria-label=邀请链接]")', 'held invitation revoked before its response was delivered')
        if pg_invitation(directory, held_id, 'revoked_at is not null') != 't':
            raise RuntimeError('held invitation was not revoked in PostgreSQL')
        await a.evaluate('window.__releaseHeldInvite()')
        await condition(a, 'document.querySelector("[role=status]")?.textContent.includes("明文链接不再展示") || [...document.querySelectorAll("[role=status]")].some(el => el.textContent.includes("明文链接不再展示"))', 'late response is fenced')
        await asyncio.sleep(0.5)
        leaked = await a.evaluate('''(() => {
          const token = window.__heldInviteBody?.token || '';
          const textarea = !!document.querySelector("textarea[aria-label=邀请链接]");
          const rendered = token ? document.body.textContent.includes(token) : false;
          const stored = token ? Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\\n').includes(token) : false;
          return {textarea, rendered, stored, hasToken: !!token};
        })()''')
        if leaked['textarea'] or leaked['rendered'] or leaked['stored'] or not leaked['hasToken']:
            raise RuntimeError(f'late response leaked its plaintext: {leaked}')
        posts_after_race = await a.evaluate('window.__invitePosts')
        if posts_after_race != posts_before_race + 1:
            raise RuntimeError(f'late response race created extra requests: before={posts_before_race} after={posts_after_race}')
        evidence['steps'].append({'late_response_race': {'held_revoked': held_id, 'posts': posts_after_race,
                                                          'plaintext_hidden': True, 'second_create': False}})

        # Capacity boundary: 32 historical revocations become visible only on the
        # post-revoke refresh, exactly the interleaving where a 32-entry fence drops
        # the in-flight invitation. The held response must still never reveal plaintext.
        seeded = await a.evaluate('''(async () => {
          const team = document.querySelector('select[aria-label=切换工作区]').value;
          const headers = {'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('aero_token')}`};
          const ids = [];
          for (let index = 0; index < 32; index += 1) {
            const response = await fetch(`/api/workspaces/${team}/invitations`, {method: 'POST', headers,
              body: JSON.stringify({role: 'member', max_uses: 1, expires_in_secs: 86400})});
            if (!response.ok) throw new Error('historical invitation fixture failed: ' + response.status);
            ids.push((await response.json()).id);
          }
          return ids;
        })()''')
        if not isinstance(seeded, list) or len(seeded) != 32:
            raise RuntimeError('historical invitation fixture incomplete')
        # The list's 15s background refresh would otherwise observe the historical
        # revocations before the held invitation, which is a different interleaving.
        await a.evaluate('''(() => {
          window.__restoreVisibility = () => { delete document.visibilityState; };
          Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'hidden'});
        })()''')
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelectorAll(".invitation-list li").length >= 32', 'historical invitations listed')
        posts_before_overflow = await a.evaluate('window.__invitePosts')
        await a.evaluate(HOLD)
        await click(a, '生成邀请链接', 'document.querySelector("[role=dialog]")')
        await condition(a, 'window.__holdNextInvite === false && !!window.__heldInviteBody', 'overflow invitation response is held')
        newest_before_overflow = await a.evaluate('document.querySelector(".invitation-list li")?.dataset.invitationId || ""')
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        await condition(a, f'document.querySelector(".invitation-list li")?.dataset.invitationId && document.querySelector(".invitation-list li")?.dataset.invitationId !== {json.dumps(newest_before_overflow)}', 'held invitation listed before its revoke')
        overflow_id = await a.evaluate('document.querySelector(".invitation-list li").dataset.invitationId')
        revoked_seed = await a.evaluate(f'''(async () => {{
          const headers = {{Authorization: `Bearer ${{localStorage.getItem('aero_token')}}`}};
          for (const id of {json.dumps(seeded)}) {{
            const response = await fetch(`/api/invitations/${{id}}`, {{method: 'DELETE', headers}});
            if (!response.ok) throw new Error('historical revoke failed: ' + response.status);
          }}
          return {len(seeded)};
        }})()''')
        if revoked_seed != 32:
            raise RuntimeError(f'historical revocations incomplete: {revoked_seed}')
        row_overflow = f'document.querySelector(\'.invitation-list li[data-invitation-id="{overflow_id}"]\')'
        await click(a, '撤销此邀请', row_overflow)
        await condition(a, f'{row_overflow}?.textContent.includes("已撤销")', 'held invitation revoked from the UI')
        revoked_rows = int(pg(directory, f"SELECT count(*) FROM invitations WHERE workspace_id='{team_uuid}' AND revoked_at IS NOT NULL"))
        if revoked_rows < 33:
            raise RuntimeError(f'fence overflow precondition not met: revoked_rows={revoked_rows}')
        # Install the DOM observer before releasing: a transient insertion followed by a
        # later refresh-driven clear must still be recorded.
        await a.evaluate(LEAK_OBSERVER)
        await a.evaluate('window.__releaseHeldInvite()')
        # Observe immediately: a brief re-display must not be maskable by a later refresh
        # (the list's background poll would clear it only after 15s).
        observed = await a.evaluate('''(async () => {
          const token = window.__heldInviteBody?.token || '';
          const deadline = Date.now() + 3000;
          let appeared = false;
          while (Date.now() < deadline) {
            const textarea = document.querySelector("textarea[aria-label=邀请链接]");
            const rendered = token ? document.body.textContent.includes(token) : false;
            if ((textarea && token && textarea.value.includes(token)) || rendered) { appeared = true; break; }
            await new Promise((resolve) => setTimeout(resolve, 50));
          }
          const textarea = !!document.querySelector("textarea[aria-label=邀请链接]");
          const stored = token ? Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\\n').includes(token) : false;
          return {appeared, textarea, stored, hasToken: !!token};
        })()''')
        observed_leak = await a.evaluate(STOP_LEAK_OBSERVER)
        if observed['appeared'] or observed_leak['appeared']:
            out('overflow_red_diagnostics=' + json.dumps(
                {key: observed[key] for key in ('appeared', 'textarea', 'stored', 'hasToken')}
                | {'observer': observed_leak}, ensure_ascii=False))
            raise RuntimeError('overflowed late response re-displayed its plaintext')
        if observed['textarea'] or observed['stored'] or not observed['hasToken']:
            raise RuntimeError(f'overflowed late response left plaintext accessible: {observed}')
        await condition(a, '[...document.querySelectorAll("[role=status]")].some(el => el.textContent.includes("明文链接不再展示"))', 'overflowed late response is fenced')
        await asyncio.sleep(0.5)
        overflow_leak = await a.evaluate('''(() => {
          const token = window.__heldInviteBody?.token || '';
          const textarea = !!document.querySelector("textarea[aria-label=邀请链接]");
          const rendered = token ? document.body.textContent.includes(token) : false;
          const stored = token ? Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\\n').includes(token) : false;
          return {textarea, rendered, stored, hasToken: !!token};
        })()''')
        if overflow_leak['textarea'] or overflow_leak['rendered'] or overflow_leak['stored'] or not overflow_leak['hasToken']:
            raise RuntimeError(f'overflowed late response leaked its plaintext: {overflow_leak}')
        posts_after_overflow = await a.evaluate('window.__invitePosts')
        if posts_after_overflow != posts_before_overflow + 1:
            raise RuntimeError(f'fence overflow created extra requests: before={posts_before_overflow} after={posts_after_overflow}')
        await a.evaluate('window.__restoreVisibility()')
        evidence['steps'].append({'fence_overflow': {'historical_revoked': 32, 'revoked_rows_in_workspace': revoked_rows,
                                                      'held_revoked': overflow_id, 'plaintext_hidden': True, 'second_create': False,
                                                      'observer_samples': observed_leak['samples']}})

        # Out-of-band revocation: the target and 32 new rows are revoked without this UI observing
        # them, then the held list page that first observes them evicts the target. The observer is
        # armed before that page and the late create response are released.
        await a.evaluate('''(() => {
          window.__restoreVisibility2 = () => { delete document.visibilityState; };
          Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => 'hidden'});
        })()''')
        seeded_b = await a.evaluate('''(async () => {
          const team = document.querySelector('select[aria-label=切换工作区]').value;
          const headers = {'Content-Type': 'application/json', Authorization: `Bearer ${localStorage.getItem('aero_token')}`};
          const ids = [];
          for (let index = 0; index < 32; index += 1) {
            const response = await fetch(`/api/workspaces/${team}/invitations`, {method: 'POST', headers,
              body: JSON.stringify({role: 'member', max_uses: 1, expires_in_secs: 86400})});
            if (!response.ok) throw new Error('out-of-band fixture failed: ' + response.status);
            ids.push((await response.json()).id);
          }
          return ids;
        })()''')
        if not isinstance(seeded_b, list) or len(seeded_b) != 32:
            raise RuntimeError('out-of-band fixture incomplete')
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        await condition(a, 'document.querySelectorAll(".invitation-list li").length >= 32', 'out-of-band fixtures listed')
        posts_before_pin = await a.evaluate('window.__invitePosts')
        await a.evaluate(HOLD)
        await click(a, '生成邀请链接', 'document.querySelector("[role=dialog]")')
        await condition(a, 'window.__holdNextInvite === false && !!window.__heldInviteBody', 'out-of-band invitation response is held')
        newest_before_pin = await a.evaluate('document.querySelector(".invitation-list li")?.dataset.invitationId || ""')
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        await condition(a, f'document.querySelector(".invitation-list li")?.dataset.invitationId && document.querySelector(".invitation-list li")?.dataset.invitationId !== {json.dumps(newest_before_pin)}', 'out-of-band invitation listed before its revoke')
        pin_id = await a.evaluate('document.querySelector(".invitation-list li").dataset.invitationId')
        row_pin = f'document.querySelector(\'.invitation-list li[data-invitation-id="{pin_id}"]\')'
        # Revoke the 32 fixtures and the target out-of-band: this UI has not observed any of them.
        await a.evaluate(f'''(async () => {{
          const headers = {{Authorization: `Bearer ${{localStorage.getItem('aero_token')}}`}};
          for (const id of {json.dumps(seeded_b)}) {{
            const response = await fetch(`/api/invitations/${{id}}`, {{method: 'DELETE', headers}});
            if (!response.ok) throw new Error('out-of-band revoke failed: ' + response.status);
          }}
          const target = await fetch(`/api/invitations/{pin_id}`, {{method: 'DELETE', headers}});
          if (!target.ok) throw new Error('out-of-band target revoke failed: ' + target.status);
        }})()''')
        await a.evaluate(HOLD_LIST)
        await a.evaluate('window.__holdNextList = true')
        await click(a, '刷新邀请 / 最新页', 'document.querySelector("[role=dialog]")')
        await condition(a, '!!window.__heldListResponse', 'revocation page is held')
        held_rows = await a.evaluate('window.__heldListResponse.length')
        if held_rows < 33:
            raise RuntimeError(f'revocation page is too small to evict the target: {held_rows}')
        held_target = await a.evaluate(f'window.__heldListResponse.some(row => row.id === {json.dumps(pin_id)} && row.revoked_at)')
        if not held_target:
            raise RuntimeError('held revocation page does not contain the target as revoked')
        await a.evaluate(LEAK_OBSERVER)
        # Apply the revocation page first so the target is observed and evicted before the late
        # create response is delivered; the observer stays armed through the release.
        await a.evaluate('window.__releaseHeldList()')
        await condition(a, f'{row_pin}?.textContent.includes("已撤销")', 'held revocation page applied before the create response')
        await a.evaluate('window.__releaseHeldInvite()')
        await asyncio.sleep(1.0)
        pin_leak = await a.evaluate(STOP_LEAK_OBSERVER)
        if pin_leak['appeared']:
            out('out_of_band_red_diagnostics=' + json.dumps(pin_leak, ensure_ascii=False))
            raise RuntimeError('out-of-band revocation observed before the late create response leaked its plaintext')
        await condition(a, '[...document.querySelectorAll("[role=status]")].some(el => el.textContent.includes("明文链接不再展示"))', 'out-of-band late response is fenced')
        posts_after_pin = await a.evaluate('window.__invitePosts')
        if posts_after_pin != posts_before_pin + 1:
            raise RuntimeError(f'out-of-band response race created extra requests: before={posts_before_pin} after={posts_after_pin}')
        if pg_invitation(directory, pin_id, 'revoked_at is not null') != 't':
            raise RuntimeError('out-of-band target was not revoked in PostgreSQL')
        await a.evaluate('window.__restoreVisibility2()')
        evidence['steps'].append({'out_of_band_revocation': {'held_revoked': pin_id, 'revocation_rows': held_rows,
                                                             'plaintext_hidden': True, 'second_create': False,
                                                             'observer_samples': pin_leak['samples']}})

        # The plaintext token never entered browser preference storage.
        leaks = await a.evaluate(f'''(() => {{
          const secrets = [{json.dumps(link2)}, {json.dumps(default_link)}, {json.dumps(short_token)}]
          const stored = Object.keys(localStorage).map(key => key + '=' + localStorage.getItem(key)).join('\\n')
          return secrets.filter(value => stored.includes(value))
        }})()''')
        if leaks:
            raise RuntimeError(f'invitation plaintext persisted in localStorage: {len(leaks)} values')
        evidence['steps'].append({'token_storage': 'absent from localStorage'})

        exceptions = [event.get('params', {}).get('exceptionDetails', {}).get('text', '')
                      for page in pages for event in page.events if event.get('method') == 'Runtime.exceptionThrown']
        if exceptions:
            raise RuntimeError(f'browser runtime exceptions: {exceptions}')
        evidence['utc_end'] = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        evidence['browser'] = await a.evaluate('navigator.userAgent')
        evidence['ok'] = True
        return evidence
    finally:
        for page in pages:
            with contextlib.suppress(Exception):
                await page.close()
        for process in reversed(processes):
            stop(process)


def parse_args(argv):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--pg-image', default='pgvector/pgvector:pg17')
    parser.add_argument('--redis-image', default='redis:7-alpine')
    parser.add_argument('--chrome', default='/usr/bin/google-chrome')
    parser.add_argument('--evidence-dir', default=None)
    return parser.parse_args(argv)


async def main(argv=None):
    global log_file
    args = parse_args(argv)
    job_dir = os.environ.get('AERO_JOB_DIR')
    evidence_dir = Path(args.evidence_dir) if args.evidence_dir else Path(job_dir or ROOT) / 'agent-evidence' / 'chrome'
    evidence_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    run_dir = Path(tempfile.mkdtemp(prefix='i19-', dir=os.environ.get('TMPDIR') or None))
    os.chmod(run_dir, 0o700)
    log_file = (evidence_dir / 'i19-chrome.log').open('w')
    result_path = evidence_dir / 'i19-chrome-result.json'
    with isolated_backend(run_dir, pg_image=args.pg_image, redis_image=args.redis_image) as base:
        container = (run_dir / 'pg-container.txt').read_text().strip()
        version = subprocess.run(['docker', 'exec', container, 'psql', '-U', 'aero', '-d', 'aero_ui', '-Atc', 'select version()'], capture_output=True, text=True, check=True).stdout.strip()
        out(f'UTC={time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())}')
        out(f'postgres={version}')
        out(f'base={base}')
        evidence = await run_flow(base, run_dir, args.chrome)
        evidence['postgres'] = version
        result_path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2))
        out('RESULT=' + json.dumps(evidence, ensure_ascii=False))


if __name__ == '__main__':
    try:
        asyncio.run(main())
    except Exception as reason:
        out(f'FAIL: {type(reason).__name__}: {reason}')
        import traceback
        out(traceback.format_exc())
        raise
