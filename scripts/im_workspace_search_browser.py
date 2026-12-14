"""Verify the real current workspace search stays in scope and records a click after locating."""
import json
import time
import uuid

from im_browser_smoke import fixture_sql, ulid_uuid
from im_membership_epoch_browser import request
from im_ui_controls import click_when_available, condition, initialize_cache_if_lost, input_value, query
from sfu_browser_smoke import wait_for


async def message(page, room, text):
    return await request(page, 'POST', f'/api/rooms/{room}/messages',
                         {'blocks': [{'type': 'text', 'content': text}], 'client_message_id': str(uuid.uuid4())})


async def exercise_workspace_search(page, directory, workspace, nonce):
    current_rooms = await request(page, 'GET', f'/api/rooms?workspace_id={workspace}')
    origin = next(room['id'] for room in current_rooms if room.get('name') == 'UI smoke room')
    target = await request(page, 'POST', '/api/rooms', {'kind': 'group', 'name': 'Search result room', 'workspace_id': workspace})
    alternate = await request(page, 'POST', '/api/workspaces', {'name': 'Search other tenant', 'slug': 'search-scope-' + nonce})
    other_room = await request(page, 'POST', '/api/rooms', {'kind': 'group', 'name': 'Other search scope', 'workspace_id': alternate['id']})
    needle = 'fireflies'
    text = f'{needle} canonical cross room result'
    opened = await message(page, target['id'], text)
    expired = await message(page, target['id'], f'{needle} retired match')
    stray = await message(page, other_room['id'], f'{needle} outside workspace')
    edit = await message(page, origin, 'A draft edit to preserve when declining a switch')
    fixture_sql(directory, f"UPDATE messages SET expires_at=created_at+interval '1 microsecond' WHERE id='{ulid_uuid(expired['id'])}'")
    await initialize_cache_if_lost(page)
    editor_action = query(f'button[aria-label="编辑消息 {edit["id"]}"]')
    await condition(page, editor_action, 'original room has a real message that can be edited')
    await page.evaluate(editor_action + '.click()')
    editor = f'textarea[aria-label="编辑消息内容 {edit["id"]}"]'
    await input_value(page, editor, 'Pending edit which must not be discarded')
    await page.evaluate('window.confirm = () => false')

    await click_when_available(page, '搜索工作区')
    await input_value(page, '[aria-label="搜索工作区消息"]', needle)
    await click_when_available(page, '搜索工作区消息')
    row = '[...document.querySelectorAll("[role=dialog] li")].find(item => item.textContent.includes("canonical cross room result"))'
    await condition(page, row, 'current advanced search presents the authorized cross-room result')
    assert await page.evaluate('''(() => {
      const body = document.querySelector('[role=dialog]')?.textContent || '';
      return !body.includes('retired match') && !body.includes('outside workspace');
    })()''')
    assert fixture_sql(directory, f"SELECT count(*) FROM messages WHERE id='{ulid_uuid(expired['id'])}' AND expires_at < now() AND deleted_at IS NULL") == '1'
    owner = await page.evaluate('localStorage.getItem("aero_pid")')
    feedback = f"SELECT count(*) FROM search_click_events WHERE participant_id='{ulid_uuid(owner)}' AND workspace_id='{ulid_uuid(workspace)}' AND result_id='{ulid_uuid(opened['id'])}'"
    await click_when_available(page, '打开原消息', row)
    await condition(page, 'document.querySelector("[role=dialog] [role=alert]") && document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")',
                    'declined navigation preserves the original room and the active results')
    assert await page.evaluate(f'{query(editor)}?.value === "Pending edit which must not be discarded"')
    assert fixture_sql(directory, feedback) == '0'
    await page.evaluate('window.confirm = () => true')
    await click_when_available(page, '打开原消息', row)
    located = query(f'.located-message[data-message-id="{opened["id"]}"]')
    await condition(page, f'!document.querySelector("[role=dialog]") && {located}',
                    'the proven result is freshly authorized and located in its real target room')

    async def count():
        return fixture_sql(directory, feedback)
    await wait_for('actual click feedback records exactly this selected result', time.monotonic() + 12, count, lambda value: value == '1')
    assert fixture_sql(directory, f"SELECT count(*) FROM search_click_events WHERE result_id='{ulid_uuid(stray['id'])}'") == '0'
    return {'current_workspace_advanced_search': True, 'expired_unswept_and_other_workspace_excluded': True,
            'declined_navigation_preserves_edit_and_does_not_record_click': True,
            'authorized_reveal_records_one_proved_click': True, 'production_acceptance': False}
