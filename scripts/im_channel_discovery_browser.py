"""Public and approval-based joining in two profiles against an owned backend."""
import json

from im_membership_epoch_browser import request, select_room
from im_ui_controls import (
    click_when_available,
    close_dialog,
    condition,
    input_value,
    lose_committed_write_response,
    open_navigation,
)

DIALOG = 'document.querySelector("[role=dialog]")'
PUBLIC_CHANNELS = 'document.querySelector(\'[aria-label="公开频道"]\')'


async def set_visibility(owner, before, action, after):
    await click_when_available(owner, '频道设置')
    await request_status(owner, before)
    await click_when_available(owner, action, DIALOG)
    await request_status(owner, after)
    await close_dialog(owner)


async def prepare_channels(owner):
    await set_visibility(owner, '当前为私有频道', '设为公开', '当前为公开频道')
    await owner.evaluate('''(() => {
      const button=document.querySelector('button[aria-label="新建房间"]');
      if (!button || button.disabled || button.closest('[hidden],[inert]')) throw Error('room creation unavailable');
      button.click();
    })()''')
    await input_value(owner, 'input[aria-label="新房间名称"]', 'UI private approval channel')
    await owner.evaluate('''(() => {
      const kind=document.querySelector('select[aria-label="新房间类型"]');
      kind.value='channel';
      kind.dispatchEvent(new Event('change',{bubbles:true}));
      kind.form.requestSubmit();
    })()''')
    await condition(owner, 'document.querySelector(".conversation-header")?.textContent.includes("UI private approval channel")',
                    'owner created a second channel through the actual browser form')
    await open_discovery(owner)
    await condition(owner, 'document.querySelector(\'input[aria-label="当前频道 ID"]\')?.value',
                    'a current member can obtain the exact channel ID to share')
    room_id = await owner.evaluate('document.querySelector(\'input[aria-label="当前频道 ID"]\').value')
    await close_dialog(owner)
    return room_id


async def open_discovery(page):
    await open_navigation(page)
    await click_when_available(page, '发现频道')
    await condition(page, f'{DIALOG}?.textContent.includes("发现频道")', 'mobile channel directory is visible')


async def request_status(page, status):
    await condition(page, f'{DIALOG}?.textContent.includes({json.dumps(status)})', f'request state {status}')


async def decide(owner, action):
    await click_when_available(owner, '加入申请')
    await click_when_available(owner, action, DIALOG)
    await request_status(owner, '服务器已确认')
    await close_dialog(owner)


async def exercise_topic(owner, member):
    workspace = await owner.evaluate('document.querySelector("select[aria-label=切换工作区]").value')
    rooms = await request(owner, 'GET', f'/api/rooms?workspace_id={workspace}')
    room = next(item['id'] for item in rooms if item.get('name') == 'UI smoke room')
    settings = f'/api/rooms/{room}/channel'
    history = f'/api/rooms/{room}/topic-history'
    topic_input = '#channel-topic-editor'
    header = 'document.querySelector(".conversation-header > div:first-child p")'
    await click_when_available(member, '频道设置')
    await request_status(member, '当前无法管理此频道')
    assert not await member.evaluate(f'{DIALOG}.querySelector({json.dumps(topic_input)}) !== null')
    await close_dialog(member)

    await click_when_available(owner, '频道设置')
    await condition(owner, f'document.querySelector({json.dumps(topic_input)})', 'authoritative topic editor is available')
    await input_value(owner, topic_input, '  Fresh team topic  ')
    await lose_committed_write_response(owner, f'/{room}/channel', 'PATCH')
    await click_when_available(owner, '保存主题', DIALOG)
    await request_status(owner, '已核对，当前频道主题与提交的内容一致。')
    assert await owner.evaluate('window.__lostWriteStatus === 200')
    await condition(member, f'{header}?.textContent === "Fresh team topic"', 'existing member re-reads the changed topic after the real room event')
    assert len((await request(member, 'GET', history))['history']) == 1

    await input_value(owner, topic_input, 'Preserve this topic draft')
    await request(owner, 'PATCH', settings, {'topic': 'Competing topic', 'expected_topic': 'Fresh team topic'})
    await click_when_available(owner, '保存主题', DIALOG)
    await request_status(owner, '已保留你的草稿')
    assert await owner.evaluate(f'document.querySelector({json.dumps(topic_input)}).value === "Preserve this topic draft"')
    assert len((await request(member, 'GET', history))['history']) == 2
    await click_when_available(owner, '放弃主题草稿', DIALOG)
    await input_value(owner, topic_input, '')
    await click_when_available(owner, '保存主题', DIALOG)
    await request_status(owner, '频道主题已保存。')
    await condition(member, f'{header}?.textContent === "与团队实时交流"', 'cleared topic is reflected in the other browser')
    entries = (await request(member, 'GET', history))['history']
    assert len(entries) == 3 and entries[0]['old_topic'] == 'Competing topic' and entries[0]['new_topic'] is None
    await close_dialog(owner)


async def exercise_channel_discovery(owner, member):
    private_room = await prepare_channels(owner)
    await open_discovery(member)
    await input_value(member, 'input[aria-label="搜索公开频道"]', 'UI')
    await click_when_available(member, '搜索', PUBLIC_CHANNELS)
    row = f'[...{PUBLIC_CHANNELS}.querySelectorAll("[data-discovery-channel]")].find(el => el.textContent.includes("UI smoke room"))'
    await condition(member, row, 'owner-created public channel listed')
    assert not await member.evaluate(f'{DIALOG}.textContent.includes("UI private approval channel")')
    await click_when_available(member, '加入频道', row)
    await click_when_available(member, '打开频道', row)
    await condition(member, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")',
                    'public join selects an authorized channel')

    await open_discovery(member)
    await input_value(member, 'input[aria-label="频道 ID"]', private_room)
    await click_when_available(member, '查看申请状态', DIALOG)
    await click_when_available(member, '提交加入申请', DIALOG)
    await request_status(member, '等待审批')
    assert not await member.evaluate('document.querySelector(".conversation-header")?.textContent.includes("UI private approval channel")')

    await decide(owner, '拒绝加入')
    await click_when_available(member, '查看申请状态', DIALOG)
    await request_status(member, '申请已拒绝')

    # The real server handles the next request. Only the successful response is
    # lost, and the member must recover the status of the original submission.
    await lose_committed_write_response(member, '/channel-join-requests/' + private_room)
    await click_when_available(member, '再次申请加入', DIALOG)
    await condition(member, 'window.__lostWriteStatus === 200', 'real resubmission response was lost')
    await click_when_available(member, '查看申请状态', DIALOG)
    await request_status(member, '等待审批')
    await decide(owner, '批准加入')
    await click_when_available(member, '查看申请状态', DIALOG)
    await request_status(member, '申请已批准')
    await click_when_available(member, '打开已加入频道', DIALOG)
    await condition(member, 'document.querySelector(".conversation-header")?.textContent.includes("UI private approval channel")',
                    'approved channel opens from the requester view')

    await select_room(owner, 'UI smoke room')
    await set_visibility(owner, '当前为公开频道', '设为私有', '当前为私有频道')
    await open_discovery(member)
    await input_value(member, 'input[aria-label="搜索公开频道"]', 'UI smoke room')
    await click_when_available(member, '搜索', PUBLIC_CHANNELS)
    await condition(member, f'{PUBLIC_CHANNELS}?.textContent.includes("没有匹配的公开频道")',
                    'made-private channel is no longer in the public directory')
    await close_dialog(member)
    await select_room(member, 'UI smoke room')
    await exercise_topic(owner, member)
    return {
        'owner_publication_and_privacy_set_in_current_web': True,
        'public_directory_and_join': True,
        'private_channel_absent_from_directory': True,
        'member_request_denied_then_resubmitted': True,
        'lost_response_reconciled': True,
        'admin_approval_grants_member_room_access': True,
        'existing_membership_survives_switch_to_private': True,
        'channel_topic_live_revalidation_lost_receipt_and_conflict': True,
        'environment': 'localhost/disposable/desktop-and-mobile-viewport',
        'production_acceptance': False,
    }
