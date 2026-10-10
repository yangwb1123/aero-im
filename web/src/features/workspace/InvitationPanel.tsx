import { createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, type CreatedInvitation } from '../../api'
import { InvitationList } from './InvitationList'

export function InvitationPanel(props: { workspaceId: string; onAccessLost?: () => void }): JSX.Element {
  const [invitation, setInvitation] = createSignal<CreatedInvitation | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  const [copied, setCopied] = createSignal(false)
  const [revision, setRevision] = createSignal(0)
  let generation = 0
  let disposed = false
  createEffect(() => {
    void props.workspaceId
    generation += 1
    setInvitation(null)
    setError('')
    setBusy(false)
    setCopied(false)
  })
  onCleanup(() => { disposed = true; generation += 1 })
  const link = (): string => invitation()
    ? `${window.location.origin}/#invite=${encodeURIComponent(invitation()!.token)}` : ''

  const create = async (): Promise<void> => {
    if (busy()) return
    const workspaceId = props.workspaceId
    const attempt = generation
    setBusy(true)
    setError('')
    setInvitation(null)
    setCopied(false)
    try {
      const result = await api.createInvitation(workspaceId)
      if (disposed || attempt !== generation || workspaceId !== props.workspaceId) return
      if (!result || typeof result.id !== 'string' || typeof result.token !== 'string' || !result.token
        || typeof result.expires_at !== 'string') throw new Error('邀请响应格式无效')
      setInvitation(result)
      setRevision((value) => value + 1)
    } catch (reason) {
      if (!disposed && attempt === generation) setError(reason instanceof Error ? reason.message : '创建邀请失败')
    } finally {
      if (!disposed && attempt === generation) setBusy(false)
    }
  }
  const copy = async (): Promise<void> => {
    const attempt = generation
    setError('')
    try {
      await navigator.clipboard.writeText(link())
      if (!disposed && attempt === generation) setCopied(true)
    } catch {
      if (!disposed && attempt === generation) setError('无法访问剪贴板，请手动复制邀请链接。')
    }
  }

  return (
    <section class="workspace-section" aria-label="邀请同事">
      <h3>邀请同事</h3>
      <p class="muted">成员邀请：单次使用，72 小时有效。链接含邀请凭证，请仅分享给受邀者；邮箱并非身份绑定。再次生成不会撤销旧链接。</p>
      <IrisButton size="sm" disabled={busy()} onClick={() => void create()}>{busy() ? '正在创建邀请…' : '生成邀请链接'}</IrisButton>
      <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
      <Show when={invitation()}>{(value) => (
        <div class="invitation-result">
          <label>邀请链接<textarea aria-label="邀请链接" readonly value={link()} rows={3} /></label>
          <p class="muted">到期：<time datetime={value().expires_at}>{value().expires_at}</time>。明文仅显示这一次，关闭前请保存。</p>
          <IrisButton size="sm" variant="outline" onClick={() => void copy()}>{copied() ? '链接已复制' : '复制邀请链接'}</IrisButton>
        </div>
      )}</Show>
      <InvitationList workspaceId={props.workspaceId} revision={revision()} onAccessLost={() => { setInvitation(null); props.onAccessLost?.() }}
        onRevoked={(id) => { if (invitation()?.id === id) { setInvitation(null); setCopied(false) } }} />
    </section>
  )
}
