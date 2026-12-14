"""Use current saved-search controls and observe real monitor notifications."""
import json
import time

from im_browser_smoke import fixture_sql, ulid_uuid
from im_membership_epoch_browser import select_room
from im_ui_controls import click_when_available, close_dialog, condition, initialize_cache_if_lost, input_value, lose_committed_write_response, query
from sfu_browser_smoke import wait_for

TERM = 'baywindow'


async def send_matching(page, suffix):
    text = f'{TERM} {suffix}'
    await input_value(page, '.composer textarea', text)
    await page.evaluate('document.querySelector("form.composer").requestSubmit()')
    find = '[...document.querySelectorAll(".message-row[data-message-id]")].find(row => row.textContent.includes(' + json.dumps(text) + ') && !row.querySelector(".message-delivery-status"))'
    await condition(page, find, 'matched source message is committed in the current composer')
    return await page.evaluate(find + '.dataset.messageId')


async def exercise_saved_search(owner, author, directory):
    await select_room(author, 'UI smoke room')
    await initialize_cache_if_lost(author)
    baseline = await send_matching(author, 'created before monitoring')
    await click_when_available(owner, '搜索与 AI')
    await input_value(owner, '[aria-label="搜索当前房间"]', TERM)
    await input_value(owner, '[aria-label="保存搜索名称"]', '掩护窗搜索')
    await click_when_available(owner, '保存当前查询')
    row = query('[data-saved-search-id]')
    await condition(owner, f'{row}?.textContent.includes("监控：已停用")', 'new saved search shows its real persisted disabled state')
    saved = await owner.evaluate(row + '.dataset.savedSearchId')
    await input_value(owner, '[aria-label="搜索当前房间"]', 'changed unsaved query')
    await click_when_available(owner, '在当前房间搜索', row)
    await condition(owner, 'document.querySelector("[aria-label=搜索当前房间]")?.value === "baywindow" && document.querySelector(".research-dialog section ul.research-results")?.textContent.includes("created before monitoring")',
                    'running the saved query searches the current room using the original text')

    await lose_committed_write_response(owner, f'/api/saved-searches/{saved}/monitor')
    await click_when_available(owner, '启用监控', row)
    await condition(owner, 'window.__lostWriteStatus === 200', 'the original real enable request committed without an available response')
    await click_when_available(owner, '刷新当前保存页')
    await condition(owner, f'{row}?.textContent.includes("监控：已启用")', 'current page reconciles persisted enable')
    await close_dialog(owner)
    await click_when_available(owner, '搜索与 AI')
    await condition(owner, f'{row}?.textContent.includes("监控：已启用")', 'reopening reads actual persisted monitor status')
    await close_dialog(owner)

    actor = await owner.evaluate('localStorage.getItem("aero_pid")')
    def notifications(message):
        return fixture_sql(directory, f"SELECT count(*) FROM notifications WHERE participant_id='{ulid_uuid(actor)}' AND message_id='{ulid_uuid(message)}' AND kind='saved_search'")

    async def count(message):
        return notifications(message)

    first = await send_matching(author, 'created after monitoring was enabled')
    await wait_for('real monitor writes the first matching notification', time.monotonic() + 20,
                   lambda: count(first), lambda rows: rows == '1')
    assert notifications(baseline) == '0'
    inbox = query('button[aria-label="通知收件箱"]')
    await condition(owner, inbox, 'current notification inbox may locate the saved-search hit')
    await owner.evaluate(inbox + '.click()')
    notification = '[...document.querySelectorAll("[data-notification-id]")].find(row => row.textContent.includes("保存的搜索"))'
    await click_when_available(owner, '打开原消息', notification)
    await condition(owner, f'document.querySelector(".located-message")?.textContent.includes({json.dumps("created after monitoring was enabled")})',
                    'the real monitor notification locates the canonical original message')

    await click_when_available(owner, '搜索与 AI')
    await click_when_available(owner, '停用监控', row)
    await condition(owner, f'{row}?.textContent.includes("监控：已停用")', 'disabling reloads the owner-only list')
    missed = await send_matching(author, 'created while monitoring was disabled')
    await click_when_available(owner, '启用监控', row)
    await condition(owner, f'{row}?.textContent.includes("监控：已启用")', 'reactivation starts a new baseline')
    final = await send_matching(author, 'created after reactivation')
    await wait_for('real monitor handles a message after reactivation', time.monotonic() + 20,
                   lambda: count(final), lambda rows: rows == '1')
    assert notifications(first) == '1' and notifications(missed) == '0'
    return {'saved_query_reused_in_current_room': True, 'committed_monitor_enable_read_back_after_response_loss': True,
            'saved_search_notification_opens_original_message': True,
            'both_enable_baselines_exclude_older_messages': True, 'production_acceptance': False}
