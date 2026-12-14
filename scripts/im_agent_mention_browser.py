"""Send a structured Agent mention through the real Web queue and gateway."""
import json

from im_browser_smoke import observe_message_receipt
from im_connection_smoke import pause_transport, resume_transport
from im_ui_controls import click_when_available, condition, initialize_cache_if_lost, input_value


async def install_agent(page, workspace):
    return await page.evaluate('''(async () => {
      const headers = {Authorization: 'Bearer ' + localStorage.getItem('aero_token'), 'Content-Type': 'application/json'};
      const listed = await fetch('/api/rooms?workspace_id=' + encodeURIComponent(''' + json.dumps(workspace) + '''), {headers});
      if (!listed.ok) throw Error('failed to list owned test rooms: HTTP ' + listed.status);
      const room = (await listed.json()).find(value => value.name === 'UI smoke room' && value.kind === 'channel');
      if (!room) throw Error('Agent requires the owned test channel');
      const created = await fetch('/api/agents', {method:'POST', headers,
        body:JSON.stringify({room_id:room.id, display_name:'UI mention agent', kind:'agent'})});
      if (!created.ok) throw Error('failed to install owned Agent: HTTP ' + created.status);
      const agent = await created.json();
      return {room:room.id, agent:agent.id, actor:localStorage.getItem('aero_pid')};
    })()''')


async def exercise_agent_mention(page, directory, workspace):
    binding = await install_agent(page, workspace)
    await initialize_cache_if_lost(page)
    await click_when_available(page, '@ 提及成员')
    await click_when_available(page, '提及 UI mention agent · ' + binding['agent'][-6:],
                               'document.querySelector("[aria-label=选择要提及的房间成员]")')
    await condition(page, 'document.querySelector(".composer-mention-selection")?.textContent.includes("@UI mention agent")',
                    'actual room member selected as a mention')
    await click_when_available(page, '关闭成员选择')
    await pause_transport(page)
    question = 'What can you summarize from this channel?'
    await input_value(page, '.composer textarea', question)
    await click_when_available(page, '加入待发送队列')
    pending = await page.evaluate('''(() => {
      const prefix = 'aero_pending_delivery_v1:' + encodeURIComponent(localStorage.getItem('aero_pid')) + ':item:';
      for (let i=0; i<localStorage.length; i++) {
        const key = localStorage.key(i);
        if (!key.startsWith(prefix)) continue;
        const item = JSON.parse(localStorage.getItem(key)).item;
        if (item.blocks?.some(b => b.content === ''' + json.dumps(question) + ''')) {
          return {id:item.client_message_id, ids:item.blocks.filter(b => b.type==='mention').map(b => b.participant)};
        }
      }
      return null;
    })()''')
    assert pending and pending['ids'] == [binding['agent']]
    assert observe_message_receipt(directory, binding['actor'], pending['id'], binding['room']) is None

    await resume_transport(page)
    if await page.evaluate('[...document.querySelectorAll(".connection-banner button")].some(b=>b.textContent.trim()==="立即重连"&&!b.disabled)'):
        await click_when_available(page, '立即重连')
    await condition(page, '[...document.querySelectorAll(".message-row")].some(row => row.textContent.includes(' + json.dumps(question)
                    + ') && row.querySelector(".message-mention")?.textContent === "@UI mention agent" '
                    '&& !row.querySelector(".message-delivery-status"))', 'structured mention confirmed in current timeline')
    root = observe_message_receipt(directory, binding['actor'], pending['id'], binding['room'])
    assert root
    await condition(page, '''[...document.querySelectorAll(".message-row")].some(row =>
      row.querySelector('.message-reply-context')?.textContent.includes(''' + json.dumps(question) + ''') &&
      row.textContent.includes('UI mention agent'))''', 'Agent reply reaches the current timeline')
    confirmed = await page.evaluate('''(async () => {
      const response = await fetch('/api/rooms/' + ''' + json.dumps(binding['room']) + ''' + '/messages?limit=20',
        {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if (!response.ok) throw Error('failed to reauthorize Agent reply proof');
      const messages = await response.json();
      return messages.some(message => message.id === ''' + json.dumps(root) + ''' &&
        message.blocks.some(block => block.type === 'mention' && block.participant === ''' + json.dumps(binding['agent']) + '''))
        && messages.filter(message => message.reply_to === ''' + json.dumps(root) + ''' &&
          message.sender_id === ''' + json.dumps(binding['agent']) + ''').length === 1;
    })()''')
    assert confirmed, 'expected one real Agent reply to the original message'
    return {
        'current_web_structured_mention': True,
        'offline_mention_reused_original_UUID_and_PG_receipt': True,
        'real_Agent_reply_to_original_message': True,
        'environment': 'localhost/disposable/Chrome/no-provider-fallback',
        'production_acceptance': False,
    }
