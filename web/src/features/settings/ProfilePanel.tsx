import { createEffect, createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { api, type Participant } from '../../api'
import { isDate } from '../../core/api/validation'
import { safeExternalUrl } from '../messaging/MessageBlocks'
import type { Profile, ProfileFields } from './profile_api'
import './settings.css'
const fields = ['title', 'pronouns', 'timezone', 'phone', 'status_text'] as const
const labels = { title: '职位', pronouns: '称谓 / 代词', timezone: '时区', phone: '联系电话', status_text: '状态文字' }
const nullable = (value: string): string | null => value.trim() || null
function validProfile(profile: Profile, participant: string): boolean {
  return !!profile && profile.participant_id === participant && fields.every((field) => profile[field] === null || (typeof profile[field] === 'string' && [...profile[field]!].length <= 128))
    && (profile.status_emoji == null || (typeof profile.status_emoji === 'string' && [...profile.status_emoji].length <= 128))
    && (profile.status_expires_at == null || isDate(profile.status_expires_at)) && (profile.updated_at === null || isDate(profile.updated_at))
}
export function ProfilePanel(props: { participant: Participant; onIdentityChanged: (participant: Participant) => void }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [profile, setProfile] = createSignal<Profile | null>(null)
  const [draft, setDraft] = createSignal<Record<typeof fields[number], string>>({ title: '', pronouns: '', timezone: '', phone: '', status_text: '' })
  const [name, setName] = createSignal('')
  const [avatar, setAvatar] = createSignal('')
  const [emoji, setEmoji] = createSignal('')
  const [expiry, setExpiry] = createSignal('')
  const [loading, setLoading] = createSignal(false)
  const [saving, setSaving] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  let generation = 0; let revision = 0; let disposed = false
  const active = (attempt: number): boolean => !disposed && open() && generation === attempt
  const load = async (): Promise<void> => {
    const attempt = generation; const request = ++revision
    setLoading(true); setError('')
    try {
      const result = await api.getMyProfile()
      if (!active(attempt) || request !== revision) return
      if (!validProfile(result, props.participant.id)) throw new Error('个人资料响应或账户归属无效')
      setProfile(result); setDraft(Object.fromEntries(fields.map((field) => [field, result[field] ?? ''])) as Record<typeof fields[number], string>)
      setName(props.participant.display_name ?? ''); setAvatar(props.participant.avatar_url ?? ''); setEmoji(result.status_emoji ?? ''); setExpiry('')
    } catch (e) { if (active(attempt) && request === revision) { setProfile(null); setError(e instanceof Error ? e.message : '个人资料加载失败') } }
    finally { if (active(attempt) && request === revision) setLoading(false) }
  }
  createEffect(() => {
    const visible = open()
    generation += 1; revision += 1
    setProfile(null); setDraft({ title: '', pronouns: '', timezone: '', phone: '', status_text: '' }); setName(''); setAvatar(''); setEmoji(''); setExpiry('')
    setError(''); setNotice(''); setSaving(false); setLoading(false)
    if (visible) void load()
  })
  onCleanup(() => { disposed = true; generation += 1; revision += 1 })
  const write = async (kind: 'identity' | 'profile' | 'status', event: Event): Promise<void> => {
    event.preventDefault()
    if (saving() || loading() || !profile()) return
    const input: ProfileFields = Object.fromEntries(fields.map((field) => [field, nullable(draft()[field])])) as unknown as ProfileFields
    const displayName = name().trim(); const avatarUrl = nullable(avatar()); const statusEmoji = nullable(emoji())
    const minutes = expiry() ? Number(expiry()) : null
    if (fields.some((field) => input[field] !== null && [...input[field]!].length > 128)
      || (statusEmoji !== null && [...statusEmoji].length > 128)) { setError('资料字段最多 128 个 Unicode 字符。'); return }
    if (kind === 'identity' && (!displayName || new TextEncoder().encode(displayName).length > 64 || (avatarUrl && (avatarUrl.length > 2048 || !safeExternalUrl(avatarUrl))))) {
      setError('昵称必填且最多 64 UTF-8 字节；头像地址只能为无凭据 HTTP(S) 地址。'); return
    }
    if (kind === 'status' && minutes !== null && (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 86400)) { setError('状态有效期需为 1–86400 分钟，留空表示不过期。'); return }
    if (!window.confirm(kind === 'profile' ? '替换全部五项资料字段；空白会清除对应字段，状态表情和到期时间保留。确认保存？'
      : kind === 'status' ? '更新状态文字、表情和有效期；有效期从服务端处理时刻重新计算。确认？' : '更新昵称与头像地址；空白头像地址会清除旧头像。确认？')) return
    const attempt = generation; const participant = props.participant.id
    setSaving(true); setError(''); setNotice('')
    try {
      if (kind === 'identity') {
        const result = await api.updateMyIdentity(displayName, avatarUrl)
        if (result?.id !== participant || typeof result.display_name !== 'string' || !result.display_name.trim()
          || new TextEncoder().encode(result.display_name).length > 64) throw new Error('账户资料回执无效')
        // A confirmed self-profile change is not undone by merely closing the dialog.
        if (!disposed && props.participant.id === participant) props.onIdentityChanged(result)
      } else {
        const result = kind === 'profile' ? await api.replaceMyProfile(input) : await api.updateMyStatus(input.status_text, statusEmoji, minutes)
        if (!validProfile(result, participant)) throw new Error('个人资料写入回执无效')
      }
      if (active(attempt)) { setNotice('服务器已确认保存，请核对最新资料。'); await load() }
    } catch (e) { if (active(attempt)) setError(`${e instanceof Error ? e.message : '保存失败'}；如结果不明，请先刷新核对。再次保存状态将重设有效期。`) }
    finally { if (active(attempt)) setSaving(false) }
  }
  return <IrisDialog open={open()} onOpenChange={setOpen}>
    <IrisDialogTrigger class="session-trigger">个人资料</IrisDialogTrigger>
    <IrisDialogContent class="profile-dialog">
      <IrisDialogTitle>个人资料</IrisDialogTitle>
      <IrisDialogDescription>资料是目录式公开信息，请勿填写不希望其他登录用户读取的内容。关闭时清理本页资料草稿。</IrisDialogDescription>
      <div class="session-actions"><IrisButton size="sm" variant="outline" disabled={loading() || saving()} onClick={() => { if (window.confirm('重新加载会丢弃未保存的资料草稿，确认？')) void load() }}>重新加载资料</IrisButton><IrisDialogClose class="session-close">关闭</IrisDialogClose></div>
      <Show when={loading()}><p role="status">正在加载个人资料…</p></Show>
      <Show when={error()}><p role="alert">{error()}</p></Show><Show when={notice()}><p role="status">{notice()}</p></Show>
      <Show when={profile()}>
        <fieldset disabled={loading() || saving()} class="profile-fields">
          <form onSubmit={(event) => { void write('identity', event) }}><label>昵称<input aria-label="个人昵称" value={name()} maxlength="64" onInput={(event) => setName(event.currentTarget.value)} /></label>
            <label>头像地址<input aria-label="头像地址" value={avatar()} maxlength="2048" onInput={(event) => setAvatar(event.currentTarget.value)} /></label>
            <p class="muted">此页面不会自动加载远程头像图片。</p><IrisButton type="submit" size="sm">保存昵称与头像</IrisButton></form>
          <form onSubmit={(event) => { void write('profile', event) }}><For each={fields}>{(field) => <label>{labels[field]}<input aria-label={`资料${labels[field]}`} value={draft()[field]} maxlength="256" onInput={(event) => setDraft((old) => ({ ...old, [field]: event.currentTarget.value }))} /></label>}</For>
            <IrisButton type="submit" size="sm">保存全部资料字段</IrisButton></form>
          <form onSubmit={(event) => { void write('status', event) }}><p>状态文字使用上面的字段；下面的按钮只更新状态，不改变职位等资料。</p>
            <label>状态表情<input aria-label="状态表情" value={emoji()} maxlength="256" onInput={(event) => setEmoji(event.currentTarget.value)} /></label>
            <label>重新设置状态有效期（分钟，空白=不过期）<input aria-label="状态有效期" type="number" min="1" max="86400" value={expiry()} onInput={(event) => setExpiry(event.currentTarget.value)} /></label>
            <p>当前到期时间：{profile()?.status_expires_at ? new Date(profile()!.status_expires_at!).toLocaleString() : '不过期'}</p>
            <IrisButton type="submit" size="sm">保存状态与有效期</IrisButton></form>
        </fieldset>
      </Show>
    </IrisDialogContent>
  </IrisDialog>
}
