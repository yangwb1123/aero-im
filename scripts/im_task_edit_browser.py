"""Exercise task assignment and concurrent task edits in the current Web."""
import json

from im_ui_controls import click_when_available, condition, input_value, query


async def exercise_task_edit(owner, member):
    task_id = await owner.evaluate('''[...document.querySelectorAll('.task-list li[data-task-id]')]
      .find(row => row.querySelector('strong')?.textContent === 'UI retry-safe task')?.dataset.taskId''')
    assert task_id
    row = query(f'.task-list li[data-task-id="{task_id}"]')
    title = '.collaboration-edit-form input[aria-label^="编辑任务标题"]'
    due = '.collaboration-edit-form input[type="datetime-local"]'
    picker = '.collaboration-edit-form select[aria-label="编辑任务负责人"]'
    assignee = await member.evaluate('localStorage.getItem("aero_pid")')

    await click_when_available(owner, '编辑任务', row)
    assignment = json.dumps(assignee)
    await condition(owner, f'[...{query(picker)}.options].some(option => option.value === {assignment})',
                    'task edit offers the other active room member')
    await owner.evaluate(f'''(() => {{
      const select = {query(picker)};
      select.value = {assignment};
      select.dispatchEvent(new Event('change', {{bubbles:true}}));
    }})()''')
    await input_value(owner, due, '2027-01-15T09:30:00')
    await click_when_available(owner, '保存修改', row)
    await condition(owner, f'!{row}.querySelector("form") && {row}.textContent.includes("截止：")',
                    'task reassignment and deadline saved')
    await click_when_available(member, '刷新协作列表')
    await condition(member, f'{row}?.textContent.includes("已分配给我") && {row}.textContent.includes("截止：")',
                    'other profile sees the new assignment and deadline')

    await click_when_available(owner, '编辑任务', row)
    await input_value(owner, title, 'Owner stale edit draft')
    await click_when_available(member, '编辑任务', row)
    await input_value(member, title, 'UI task updated by mobile member')
    await click_when_available(member, '清空截止时间', row)
    await click_when_available(member, '保存修改', row)
    await condition(member, f'{row}?.querySelector("strong")?.textContent === "UI task updated by mobile member" '
                    f'&& !{row}.textContent.includes("截止：")',
                    'mobile task edit cleared the deadline')
    # If the list has already learned about the conflict, the same control is
    # disabled by the time we try it. Otherwise send the original edit once.
    await owner.evaluate(f'''(() => {{
      const save = {row}.querySelector('form button[type=submit]');
      if (!save.disabled) save.click();
    }})()''')
    intent = query('section[aria-label="未确认的原操作"]')
    await condition(owner, f'({query(title)}?.value === "Owner stale edit draft" && '
                    f'{row}?.textContent.includes("任务已有更新")) || '
                    f'({intent}?.textContent.includes("Owner stale edit draft") && '
                    'document.querySelector(".collaboration-dialog")?.textContent.includes("任务已更新，未应用本次请求") && '
                    f'[...{intent}.querySelectorAll("button")].some(button => button.textContent.trim() === "重试原写入" && button.disabled))',
                    'concurrent task edit preserves the stale draft without overwriting the winner')
    if await owner.evaluate(f'Boolean({intent})'):
        await click_when_available(owner, '放弃本地重试', intent)
    else:
        await click_when_available(owner, '取消编辑', row)
    await click_when_available(owner, '刷新协作列表')
    await condition(owner, f'{row}?.querySelector("strong")?.textContent === "UI task updated by mobile member" '
                    f'&& !{row}.textContent.includes("截止：")',
                    'authoritative list still shows the winning task edit')
