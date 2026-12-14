"""Read genuine stored captions and recap through the current Solid history."""
import json
import uuid

from im_browser_smoke import fixture_sql, ulid_uuid
from im_membership_epoch_browser import request, select_room
from im_ui_controls import click_when_available, close_dialog, condition, initialize_cache_if_lost, query

CAPTIONS = '[data-call-caption-id]'


async def exercise_call_report(owner, viewer, directory, workspace):
    author = await owner.evaluate('localStorage.getItem("aero_pid")')
    rooms = await request(owner, 'GET', '/api/rooms?workspace_id=' + workspace)
    room = next(room['id'] for room in rooms if room.get('name') == 'UI smoke room')
    call = uuid.uuid4()
    fixture_sql(directory, f"""
       INSERT INTO call_sessions (id, room_id, initiator, kind, mode, started_at)
         VALUES ('{call}', '{ulid_uuid(room)}', '{ulid_uuid(author)}', 'video', 'sfu', now() - interval '2 minutes');
       INSERT INTO call_participants (call_id, participant_id, role) VALUES ('{call}', '{ulid_uuid(author)}', 'caller');
       INSERT INTO call_transcripts (id, call_id, speaker_id, text, created_at)
         SELECT (lpad(to_hex(n), 32, '0'))::uuid, '{call}', '{ulid_uuid(author)}',
                'Report caption ' || n || CASE WHEN n = 2 THEN ' <span>text</span>' ELSE '' END,
                '2026-12-08T00:00:00.123456Z'::timestamptz
         FROM generate_series(1, 42) AS n;
       UPDATE call_sessions SET ended_at = now(), end_reason = 'hangup', recap = 'Saved recap for current Web'
          WHERE id = '{call}';
    """)
    await select_room(viewer, 'UI smoke room')
    await initialize_cache_if_lost(viewer)
    await click_when_available(viewer, '通话记录')
    await condition(viewer, 'document.querySelectorAll("[data-call-history-id]").length === 1', 'the current room history reads the fixture call')
    call_id = await viewer.evaluate('document.querySelector("[data-call-history-id]").dataset.callHistoryId')
    assert ulid_uuid(call_id) == call
    await click_when_available(viewer, '字幕与复盘')
    await condition(viewer, f'document.querySelectorAll({json.dumps(CAPTIONS)}).length === 40 && document.querySelector("[data-call-report-id]")?.textContent.includes("Saved recap for current Web")',
                    'first report page shows actual persisted recap and 40 lines')
    second_line = f'document.querySelectorAll({json.dumps(CAPTIONS)})[1]'
    assert await viewer.evaluate(f'{second_line}.textContent.includes("<span>text</span>") && ![...{second_line}.querySelectorAll("span")].some(span => span.textContent === "text")')
    await click_when_available(viewer, '下一页字幕')
    await condition(viewer, f'document.querySelectorAll({json.dumps(CAPTIONS)}).length === 2 && {query(CAPTIONS)}?.textContent.includes("Report caption 41")',
                    'same-timestamp cursor opens the exact final two lines')
    await click_when_available(viewer, '上一页字幕')
    await condition(viewer, f'document.querySelectorAll({json.dumps(CAPTIONS)}).length === 40', 'returning restores the original bounded page')
    await click_when_available(viewer, '返回通话记录')
    await condition(viewer, '!document.querySelector("[data-call-report-id]") && document.activeElement?.textContent.trim() === "字幕与复盘"',
                    'return removes report content and restores the original action focus')
    await click_when_available(viewer, '字幕与复盘')
    await condition(viewer, query(CAPTIONS), 'revocation starts from a visibly loaded report')

    await click_when_available(owner, '工作区与成员')
    await click_when_available(owner, '成员角色与移除')
    member = '[...document.querySelectorAll(".member-list li")].find(el => el.textContent.includes("UI-Bob"))'
    await click_when_available(owner, '移除工作区成员', member)
    await condition(owner, 'document.querySelector(".member-panel")?.textContent.includes("服务器已确认成员变更") && !document.querySelector(".member-list")?.textContent.includes("UI-Bob")',
                    'the owner commits removal through the current workspace member editor')
    await close_dialog(owner)
    status = await viewer.evaluate('''(async () => (await fetch(''' + json.dumps(f'/api/rooms/{room}/calls/{call_id}/report') + ''',
      {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}})).status)()''')
    assert status == 403, f'committed room revocation must reject the report, received HTTP {status}'
    await viewer.evaluate('''(() => {
      const next = [...document.querySelectorAll('button')].find(el => el.textContent.trim() === '下一页字幕');
      if (next && !next.disabled && next.getClientRects().length) next.click();
    })()''')
    await condition(viewer, f'!{query(CAPTIONS)} && !document.querySelector("[role=dialog]")?.textContent.includes("Saved recap for current Web")',
                    'revocation removes loaded caption and recap content')
    return {'current_saved_call_report': True, 'exact_scoped_pagination_with_timestamp_ties': True,
            'explicit_back_restores_focus': True, 'committed_revocation_clears_report': True,
            'production_acceptance': False}
