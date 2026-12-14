"""Real Solid keyset browsing against 52 tied timestamps per room collection."""

import json

from im_membership_epoch_browser import request, select_room
from im_ui_controls import click_when_available, close_dialog, condition, query

ROOM_NAME = 'UI smoke room'
TIMESTAMP = '2026-12-01T00:00:00.123456Z'
TASK_ROW = '.task-list li[data-task-id]'
POLL_ROW = '.poll-list li'
DETAIL = query('.poll-ballot')


def seed_collaboration_history(directory, workspace, room, owner):
    from im_browser_smoke import fixture_sql, ulid_uuid

    workspace_uuid = ulid_uuid(workspace)
    room_uuid = ulid_uuid(room)
    owner_uuid = ulid_uuid(owner)
    if fixture_sql(directory, f'''SELECT EXISTS (SELECT 1 FROM rooms
      WHERE id = '{room_uuid}' AND workspace_id = '{workspace_uuid}' AND created_by = '{owner_uuid}')''') != 't':
        raise RuntimeError('fixture room does not belong to this owned browser workspace')

    untouched = fixture_sql(directory, f'''SELECT NOT EXISTS (SELECT 1 FROM tasks WHERE room_id = '{room_uuid}')
      AND NOT EXISTS (SELECT 1 FROM polls WHERE room_id = '{room_uuid}')''')
    if untouched != 't':
        raise RuntimeError('pagination fixture requires a new room')

    fixture_sql(directory, f'''BEGIN;
      INSERT INTO tasks (id, room_id, creator_id, title, created_at, updated_at)
      SELECT ('00000000-0000-0000-0001-' || lpad(to_hex(n), 12, '0'))::uuid,
        '{room_uuid}', '{owner_uuid}', 'Fixture task ' || lpad(n::text, 2, '0'), '{TIMESTAMP}', '{TIMESTAMP}'
        FROM generate_series(1, 52) AS n;
      INSERT INTO polls (id, room_id, created_by, question, options, closed_at, created_at)
      SELECT ('00000000-0000-0000-0002-' || lpad(to_hex(n), 12, '0'))::uuid,
        '{room_uuid}', '{owner_uuid}', 'Fixture poll ' || lpad(n::text, 2, '0'), '["Yes", "No"]'::jsonb,
        CASE WHEN n = 1 THEN '2026-12-01T00:00:01Z'::timestamptz ELSE NULL END, '{TIMESTAMP}'
        FROM generate_series(1, 52) AS n;
      COMMIT;''')


async def expect_positions(page, selector, kind, first, last):
    labels = [f'Fixture {kind} {index:02d}' for index in range(first, last - 1, -1)]
    rows = f'document.querySelectorAll({json.dumps(selector)})'
    await condition(page, f'JSON.stringify([...{rows}].map(row => row.querySelector("strong")?.textContent)) '
                    f'=== JSON.stringify({json.dumps(labels)})', f'{kind} page {first} through {last}')


async def exercise_collaboration_history(owner, member, directory, workspace):
    rooms = await request(owner, 'GET', '/api/rooms?workspace_id=' + workspace)
    room = next(row['id'] for row in rooms if row['name'] == ROOM_NAME)
    owner_id = await owner.evaluate('localStorage.getItem("aero_pid")')
    seed_collaboration_history(directory, workspace, room, owner_id)
    await select_room(member, ROOM_NAME)

    # Observe the exact full-precision continuation the real browser sends. The
    # wrapper does not replace or edit responses, headers, or pagination input.
    for page in (owner, member):
        await page.evaluate(f'''(() => {{
          const original = window.fetch;
          const paths = {json.dumps([f'/api/rooms/{room}/tasks/page', f'/api/rooms/{room}/polls/page'])};
          window.__collaborationReads = [];
          window.fetch = async (...args) => {{
            const response = await original(...args);
            const url = new URL(String(args[0]), location.href);
            if (paths.includes(url.pathname) && window.__collaborationReads.length < 40) {{
              window.__collaborationReads.push({{path: url.pathname, before: url.searchParams.get('before'), status: response.status}});
            }}
            return response;
          }};
          window.__restoreCollaborationFetch = () => {{window.fetch = original;}};
        }})()''')
    try:
        for page in (owner, member):
            await click_when_available(page, '任务与投票')
            await expect_positions(page, TASK_ROW, 'task', 52, 3)
            await expect_positions(page, POLL_ROW, 'poll', 52, 3)

        await click_when_available(owner, '查看投票', query(f'{POLL_ROW}:first-child'))
        await condition(owner, f'{DETAIL}?.textContent.includes("Fixture poll 52")', 'latest selection opened')
        await click_when_available(owner, '更早任务')
        await expect_positions(owner, TASK_ROW, 'task', 2, 1)
        await expect_positions(owner, POLL_ROW, 'poll', 52, 3)
        await condition(owner, f'{DETAIL}?.textContent.includes("Fixture poll 52")', 'task paging preserves selected poll')

        read_count = await owner.evaluate('window.__collaborationReads.length')
        await click_when_available(owner, '刷新协作列表')
        await condition(owner, f'window.__collaborationReads.slice({read_count}).some(row => '
                        f'row.path.endsWith("/tasks/page") && row.before?.startsWith("{TIMESTAMP}|") && row.status === 200)',
                        'refresh retains the precise task continuation')
        await expect_positions(owner, TASK_ROW, 'task', 2, 1)

        await click_when_available(member, '更早投票')
        await expect_positions(member, POLL_ROW, 'poll', 2, 1)
        await expect_positions(member, TASK_ROW, 'task', 52, 3)
        await condition(member, 'window.__collaborationReads.some(row => row.path.endsWith("/polls/page") && '
                        f'row.before?.startsWith("{TIMESTAMP}|") && row.status === 200)', 'poll page uses the precise continuation')
        await click_when_available(member, '查看投票', query(f'{POLL_ROW}:last-child'))
        await condition(member, f'{DETAIL}?.textContent.includes("Fixture poll 01") && '
                        f'{DETAIL}?.querySelector("fieldset")?.disabled', 'historical closed poll detail is readable and voting stays disabled')

        await click_when_available(owner, '返回最新任务')
        await expect_positions(owner, TASK_ROW, 'task', 52, 3)
        await condition(owner, f'{DETAIL}?.textContent.includes("Fixture poll 52")', 'returning the task head preserves poll detail')
        await click_when_available(member, '返回最新投票')
        await expect_positions(member, POLL_ROW, 'poll', 52, 3)
        await condition(member, f'!{DETAIL}', 'poll detail clears when outside the current poll page')
    finally:
        for page in (owner, member):
            await page.evaluate('window.__restoreCollaborationFetch(); delete window.__restoreCollaborationFetch')

    await close_dialog(owner)
    await close_dialog(member)
    return {'task_and_poll_history': True, 'items_in_each_collection': 52, 'timestamp_tie_preserved': True,
            'independent_pages_and_selected_poll': True, 'production_acceptance': False}
