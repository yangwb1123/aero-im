import { createEffect, createMemo, createSignal, Show, untrack, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { api, type ApiError } from '../../api'
import { createPreferenceEditor } from './createPreferenceEditor'
import { accountPreferences, dailyInput, dndWindow, minuteClock, object, sameWindow, windowDescription } from './preferences_contracts'
import type { AccountNotificationPreferences, DndWindow } from './preferences_api'
import './notifications.css'
type Intent = Readonly<{ kind: 'dnd'; window: DndWindow | null } | { kind: 'snooze'; until: string | null }>
export function NotificationPreferencesPanel(props: { participantId: string; onAuthError?: (reason: ApiError) => void }): JSX.Element {
  const participant = createMemo(() => props.participantId); const [open, setOpen] = createSignal(false)
  const [enabled, setEnabled] = createSignal(false); const [fullDay, setFullDay] = createSignal(false)
  const [start, setStart] = createSignal('22:00'); const [end, setEnd] = createSignal('08:00'); const [duration, setDuration] = createSignal(30)
  const [inputError, setInputError] = createSignal('')
  const editor = createPreferenceEditor<AccountNotificationPreferences, Intent>({
    open, scope: participant, read: (signal) => api.accountNotificationPreferences(signal), validate: (value) => accountPreferences(value, participant()),
    write: (intent, signal) => intent.kind === 'dnd' ? api.setDailyDnd(intent.window, signal) : api.setNotificationSnooze(intent.until, signal),
    verify: (value, intent) => {
      if (!object(value) || value.participant_id !== participant()) throw new Error('通知设置回执账户无效，结果未确认')
      if (intent.kind === 'dnd' ? !dndWindow(value.dnd) || !sameWindow(value.dnd, intent.window)
        : intent.until === null ? value.snooze_until !== null : typeof value.snooze_until !== 'string' || new Date(value.snooze_until).getTime() !== new Date(intent.until).getTime()) throw new Error('通知设置回执输入无效，结果未确认')
    }, onDenied: (reason) => { if (reason.status === 401) props.onAuthError?.(reason) },
  })
  const draft = (): DndWindow | null => dailyInput(enabled(), fullDay(), start(), end())
  const dirty = (): boolean => { try { return !!editor.snapshot() && !sameWindow(draft(), editor.snapshot()!.dnd) } catch { return true } }
  const blocked = (): boolean => !editor.authorized() || editor.loading() || editor.saving() || !!editor.pending()
  let previous: AccountNotificationPreferences | undefined
  createEffect(() => {
    const snapshot = editor.snapshot()
    if (snapshot) untrack(() => {
      let clean = !previous; try { clean ||= sameWindow(draft(), previous!.dnd) } catch { /* preserve edited invalid input */ }
      if (clean) { const window = snapshot.dnd; setEnabled(!!window); setFullDay(window?.start_minute === 0 && window.end_minute === 1440)
        setStart(window ? minuteClock(window.start_minute) : '22:00'); setEnd(window ? minuteClock(window.end_minute) : '08:00') }
      previous = snapshot
    })
  })
  createEffect(() => { void participant(); setOpen(false) })
  createEffect(() => { if (!open()) { previous = undefined; setEnabled(false); setFullDay(false); setStart('22:00'); setEnd('08:00'); setDuration(30); setInputError('') } })
  const changeOpen = (value: boolean): void => {
    if (!value && (dirty() || editor.pending() || editor.saving()) && !window.confirm('关闭会丢弃未保存草稿及本地原操作记录，不撤销服务器可能已执行的设置。继续？')) return
    setOpen(value)
  }
  const submitDaily = (event: Event): void => {
    event.preventDefault(); if (blocked()) return
    try { const value = draft(); setInputError(''); if (window.confirm('保存这一每日 UTC 免打扰窗口？同起止为空窗口，跨午夜有效；仅改变后续消息通知筛选，不删除已有通知。')) editor.submit(Object.freeze({ kind: 'dnd', window: value })) }
    catch (reason) { setInputError(reason instanceof Error ? reason.message : '时间无效') }
  }
  const snooze = (clear = false): void => {
    if (blocked()) return
    const until = clear ? null : new Date(Date.now() + duration() * 60_000).toISOString()
    if (window.confirm(clear ? '仅结束一次性通知暂停？每日 DND 和房间/线程静音仍保留。' : `一次性暂停到 ${until}？到期自动失效，原请求重试不会延后到期时间。`)) editor.submit(Object.freeze({ kind: 'snooze', until }))
  }
  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger class="workspace-trigger">通知偏好</IrisDialogTrigger>
    <IrisDialogContent class="notification-preferences-dialog">
      <IrisDialogTitle>通知偏好与免打扰</IrisDialogTitle>
      <IrisDialogDescription>账户级每日 UTC DND 和一次性暂停独立保存；仅筛选后续消息提及/回复通知，不隐藏消息、不删除已有通知、不标已读。其他系统提醒可能不受同一筛选控制。</IrisDialogDescription>
      <Show when={editor.loading()}><p role="status">重新读取本人通知偏好…</p></Show>
      <Show when={editor.error() || inputError()}><p role="alert">{inputError() || editor.error()}</p></Show>
      <Show when={editor.notice()}><p role="status">{editor.notice()}</p></Show>
      <Show when={editor.snapshot()}>{(snapshot) => <section class="notification-saved-state">
        <h3>服务器已保存</h3><p>{windowDescription(snapshot().dnd)}</p>
        <p>一次性暂停：{snapshot().snooze_until ?? '未配置'}{snapshot().snooze_until && new Date(snapshot().snooze_until!).getTime() <= Date.now() ? '（按浏览器时间已到期；服务端决定实际抑制）' : ''}</p>
      </section>}</Show>
      <form onSubmit={submitDaily}><fieldset disabled={blocked()}>
        <legend>每日免打扰 · UTC，不跟随本地时区或夏令时</legend>
        <label><input aria-label="启用每日免打扰" type="checkbox" checked={enabled()} onChange={(event) => setEnabled(event.currentTarget.checked)} />启用每日免打扰</label>
        <label><input aria-label="全天每日免打扰" type="checkbox" disabled={!enabled()} checked={fullDay()} onChange={(event) => setFullDay(event.currentTarget.checked)} />全天（00:00–24:00 UTC）</label>
        <label>UTC 开始<input aria-label="每日免打扰开始 UTC" maxlength="5" placeholder="22:00" disabled={!enabled() || fullDay()} value={start()} onInput={(event) => setStart(event.currentTarget.value)} /></label>
        <label>UTC 结束<input aria-label="每日免打扰结束 UTC" maxlength="5" placeholder="08:00" disabled={!enabled() || fullDay()} value={end()} onInput={(event) => setEnd(event.currentTarget.value)} /></label>
        <IrisButton type="submit" size="sm" disabled={!dirty()}>保存每日免打扰</IrisButton>
        <IrisButton size="sm" variant="outline" disabled={!editor.snapshot()?.dnd} onClick={() => { if (window.confirm('只关闭每日免打扰？一次性暂停及其他静音保持。')) editor.submit(Object.freeze({ kind: 'dnd', window: null })) }}>关闭每日免打扰</IrisButton>
      </fieldset></form>
      <fieldset disabled={blocked()}><legend>一次性暂停</legend>
        <label>暂停时长<select aria-label="一次性通知暂停时长" value={duration()} onChange={(event) => setDuration(Number(event.currentTarget.value))}>
          <option value="30">30 分钟</option><option value="60">1 小时</option><option value="480">8 小时</option><option value="1440">24 小时</option></select></label>
        <div class="feature-actions"><IrisButton size="sm" onClick={() => snooze()}>暂停消息通知</IrisButton><IrisButton size="sm" variant="outline" disabled={!editor.snapshot()?.snooze_until} onClick={() => snooze(true)}>结束一次性暂停</IrisButton></div>
      </fieldset>
      <Show when={editor.pending()}><p>结果未确认。原设置仅内存保留，刷新不自动重发；重试可能覆盖另一设备的新设置，暂停重试保持原到期时间。</p>
        <div class="feature-actions"><IrisButton size="sm" disabled={editor.saving() || editor.loading() || !editor.authorized()} onClick={editor.retry}>重试原通知偏好</IrisButton><IrisButton size="sm" variant="outline" disabled={editor.saving()} onClick={editor.abandon}>放弃本地通知偏好记录</IrisButton></div></Show>
      <div class="feature-actions"><IrisButton size="sm" variant="outline" disabled={editor.saving() || editor.loading()} onClick={() => void editor.refresh()}>刷新通知偏好核对</IrisButton><IrisButton size="sm" variant="outline" onClick={() => changeOpen(false)}>关闭</IrisButton></div>
    </IrisDialogContent>
  </IrisDialog>
}
