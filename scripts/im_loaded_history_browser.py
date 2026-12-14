"""Reconcile genuinely stale cached history over the current Web and primary."""
import asyncio
import json

from im_browser_smoke import fixture_sql, observe_delivery_cursor, ulid_uuid
from im_cache_storage_recovery import seed_missing_history
from im_connection_smoke import pause_transport, resume_transport
from im_membership_epoch_browser import select_room
from im_ui_controls import click_when_available, condition, initialize_cache_if_lost, input_value


async def exercise_loaded_history(writer, reader, directory, workspace):
    actor, room = await writer.evaluate('''(async () => {
      const token=localStorage.getItem('aero_token');
      const response=await fetch('/api/rooms?workspace_id=' + encodeURIComponent(''' + json.dumps(workspace) + '''),
        {headers:{Authorization:'Bearer '+token}});
      if (!response.ok) throw Error('failed to find owned test room');
      return [localStorage.getItem('aero_pid'), (await response.json()).find(item=>item.name==='UI smoke room').id];
    })()''')
    early = 'Early offline edit'
    prefix = 'Owned loaded-history fixture '
    seed_missing_history(directory, actor, room, early, prefix)
    await select_room(reader, 'UI smoke room')
    await reader.command('Page.reload')
    await condition(reader, 'document.querySelector(".conversation-header")?.textContent.includes("UI smoke room")',
                    'authorized room restored after browser reload')
    await initialize_cache_if_lost(reader)
    user, session, cache = await reader.evaluate('''[localStorage.getItem('aero_pid'),
      window.__imTransport.sessionScope, window.__imTransport.cacheScope]''')
    assert session and cache
    for _ in range(80):
        if observe_delivery_cursor(directory, user, room, session, cache) == 205:
            break
        await asyncio.sleep(.1)
    else:
        raise RuntimeError('new-message delivery must already be confirmed through all 205 fixture messages')

    # These rows are never part of the head100 fetch used by recovery.
    originals = [early, prefix + '2', prefix + '3', prefix + '4']
    heads = await reader.evaluate('''(async () => {
      const response=await fetch('/api/rooms/' + ''' + json.dumps(room) + ''' + '/messages?limit=100',
        {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}});
      if (!response.ok) throw Error('failed to read actual head100');
      return (await response.json()).flatMap(message=>message.blocks.map(block=>block.content));
    })()''')
    assert not any(value in heads for value in originals)
    for _ in range(2):
        await click_when_available(reader, '加载更早消息')
    await condition(reader, '''[...document.querySelectorAll(".message-text-block")].some(el=>el.textContent==="Early offline edit")''',
                    'the original pre-head100 row was loaded in the current timeline')
    identities = await reader.evaluate('''(''' + json.dumps(originals) + ''').map(text =>
      [...document.querySelectorAll('.message-row[data-message-id]')]
        .find(row=>[...row.querySelectorAll('.message-text-block')].some(block=>block.textContent===text))?.dataset.messageId)''')
    assert all(identities)

    await reader.evaluate('''(() => { const send=window.fetch; window.__historyRevalidations=[];
      window.fetch=async (...args) => {
        const response=await send(...args);
        if (new URL(String(args[0]),location.href).pathname.endsWith('/messages/revalidate') && response.ok) {
          if (window.__historyRevalidations.length>=64) throw Error('owned revalidation observation bound');
          window.__historyRevalidations.push(JSON.parse(args[1].body).ids);
        }
        return response;
      };
    })()''')
    await pause_transport(reader)
    await condition(reader, 'window.__imTransport.sockets.every(socket=>socket.readyState===3)', 'genuine offline reader socket closed')
    draft = 'Unsent draft across history reconciliation'
    await input_value(reader, '.composer textarea', draft)
    new_text = 'Edited while the other profile was offline'
    await writer.evaluate('''(async()=>{
      const [edited,recalled,deleted]=''' + json.dumps(identities) + ''';
      const headers={Authorization:'Bearer '+localStorage.getItem('aero_token'),'Content-Type':'application/json'};
      const path=id=>'/api/messages/'+encodeURIComponent(id);
      const edit=await fetch(path(edited),{method:'PATCH',headers,body:JSON.stringify({
        expected_version:1,blocks:[{type:'text',content:''' + json.dumps(new_text) + '''}]})});
      if (!edit.ok) throw Error('owned edit failed '+edit.status);
      const recall=await fetch(path(recalled)+'/recall',{method:'POST',headers});
      if (!recall.ok) throw Error('owned recall failed '+recall.status);
      const remove=await fetch(path(deleted),{method:'DELETE',headers});
      if (!remove.ok) throw Error('owned delete failed '+remove.status);
    })()''')
    # Make this owned fixture expire while the reader is offline. The normal
    # permalink must honor expiration even before the cleaner deletes it.
    expired = identities[3]
    fixture_sql(directory, f"UPDATE messages SET expires_at = clock_timestamp() - INTERVAL '1 second' WHERE id = '{ulid_uuid(expired)}'")
    expired_status = await writer.evaluate('''(async () => (await fetch('/api/messages/' + ''' + json.dumps(expired) + ''',
      {headers:{Authorization:'Bearer '+localStorage.getItem('aero_token')}})).status)()''')
    assert expired_status == 404, 'permalinks must hide expired rows'

    ids = ','.join(f"'{ulid_uuid(identity)}'" for identity in identities[:3])
    for _ in range(80):
        published = fixture_sql(directory, f"""SELECT count(DISTINCT message_id) FROM event_outbox
            WHERE message_id IN ({ids}) AND event_kind IN ('edited','recalled','deleted') AND published_at IS NOT NULL""")
        if published == '3':
            break
        await asyncio.sleep(.1)
    else:
        raise RuntimeError('all three mutation events must publish while the reader is offline')

    await resume_transport(reader)
    if await reader.evaluate('[...document.querySelectorAll(".connection-banner button")].some(b=>b.textContent.trim()==="立即重连"&&!b.disabled)'):
        await click_when_available(reader, '立即重连')
    checked_ids = 'new Set(window.__historyRevalidations.flat()).size'
    continue_button = '[...document.querySelectorAll("button")].some(button=>button.textContent.trim()==="继续复检已加载历史"&&!button.disabled)'
    for _ in range(3):
        await condition(reader, f'{checked_ids} >= 105 || {continue_button}', 'bounded revalidation progresses or exposes a continuation')
        if await reader.evaluate(f'{checked_ids} >= 105'):
            break
        await click_when_available(reader, '继续复检已加载历史')
    expected = dict(zip(identities, [new_text, '消息已撤回', '消息已不可用', '消息已不可用']))
    await condition(reader, '''Object.entries(''' + json.dumps(expected) + ''').every(([id,text]) =>
      [...document.querySelectorAll('.message-row[data-message-id]')].find(row=>row.dataset.messageId===id)?.textContent.includes(text))''',
                    'older edit, recall and removed-row state converge after reconnect')
    sent = await reader.evaluate('window.__historyRevalidations')
    assert sent and all(1 <= len(batch) <= 8 for batch in sent)
    checked = set().union(*map(set, sent))
    assert len(checked) >= 105 and set(identities).issubset(checked)
    assert await reader.evaluate('document.querySelector(".composer textarea").value') == draft
    assert observe_delivery_cursor(directory, user, room, session, cache) == 205
    return {
        'cached_messages_predate_real_head100': True,
        'all_mutations_published_offline': True,
        'edited_recalled_deleted_and_expired_rows_reconciled': True,
        'raw_HTTP_batches_bounded': True,
        'original_draft_and_delivery_floor_preserved': True,
        'environment': 'localhost/disposable/Chrome',
        'production_acceptance': False,
    }
