import { createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, ApiError, type CreatedInvitation } from '../../api'
import {
  DEFAULT_INVITATION_OPTIONS, INVITATION_EXPIRY_HOURS, INVITATION_MAX_USES,
  type InvitationExpiryHours, type InvitationMaxUses, type InvitationOptions,
} from './contracts'
import { InvitationList, validInvitation } from './InvitationList'

interface CreatedView {
  invitation: CreatedInvitation
  options: InvitationOptions
}

/**
 * Bounded, workspace-scoped fence: late results for an already revoked invitation must stay hidden.
 * `revokedFenceEvictions` counts entries the bound dropped: while it is unchanged, absence from the
 * fence proves an invitation was not revoked during the create; after an eviction that absence is
 * inconclusive and is re-checked against one bounded, freshly authorized newest page.
 */
const REVOKED_FENCE_LIMIT = 32

/** `active` may show the one-time plaintext; `revoked`/`unknown`/`lost` never do. */
type CreateDecision = 'active' | 'revoked' | 'unknown' | 'lost'

export function InvitationPanel(props: { workspaceId: string; onAccessLost?: () => void }): JSX.Element {
  const [options, setOptions] = createSignal<InvitationOptions>({ ...DEFAULT_INVITATION_OPTIONS })
  const [created, setCreated] = createSignal<CreatedView | null>(null)
  const [unknownOutcome, setUnknownOutcome] = createSignal(false)
  const [discarded, setDiscarded] = createSignal(false)
  const [unverified, setUnverified] = createSignal(false)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  const [copied, setCopied] = createSignal(false)
  const [revision, setRevision] = createSignal(0)
  let generation = 0
  let disposed = false
  let revokedInvitationIds: string[] = []
  let revokedFenceEvictions = 0
  /**
   * Evidence pinned to the one in-flight create attempt, installed synchronously the moment its
   * response ID is known and never subject to the bounded FIFO. `revoked` is monotonic for the
   * attempt, so a revocation observed while classification yields still wins at the install point.
   */
  let pendingCreate: { id: string; revoked: boolean } | null = null
  createEffect(() => {
    void props.workspaceId
    generation += 1
    revokedInvitationIds = []
    revokedFenceEvictions = 0
    pendingCreate = null
    setOptions({ ...DEFAULT_INVITATION_OPTIONS })
    setCreated(null)
    setUnknownOutcome(false)
    setDiscarded(false)
    setUnverified(false)
    setError('')
    setBusy(false)
    setCopied(false)
  })
  onCleanup(() => {
    disposed = true; generation += 1; revokedInvitationIds = []; revokedFenceEvictions = 0; pendingCreate = null; setCreated(null)
  })
  const invitation = (): CreatedInvitation | null => created()?.invitation ?? null
  /** Irreversible revocation evidence for the current attempt, independent of FIFO eviction. */
  const createRevoked = (id: string): boolean =>
    (pendingCreate !== null && pendingCreate.id === id && pendingCreate.revoked)
    || revokedInvitationIds.includes(id)
  const noteRevoked = (id: string): void => {
    // Pin before the bounded FIFO can evict this ID; `created` is still empty during a create.
    if (pendingCreate?.id === id) pendingCreate.revoked = true
    if (!revokedInvitationIds.includes(id)) {
      revokedInvitationIds.push(id)
      if (revokedInvitationIds.length > REVOKED_FENCE_LIMIT) {
        revokedInvitationIds.shift()
        revokedFenceEvictions += 1
      }
    }
    if (invitation()?.id === id) { setCreated(null); setCopied(false) }
  }
  /**
   * Decide whether a create response may reveal its plaintext. A fence hit is conclusive. Absence is
   * conclusive only when the fence dropped nothing since the attempt started; otherwise exactly one
   * bounded, re-authorized newest page is consulted for the exact ID. Missing rows, failed reads and
   * page changes never count as `active`, and paging is never unbounded.
   */
  const classifyCreate = async (id: string, fenceMark: number, workspaceId: string): Promise<CreateDecision> => {
    if (createRevoked(id)) return 'revoked'
    if (revokedFenceEvictions === fenceMark) return 'active'
    const mark = revokedFenceEvictions
    try {
      const page = await api.listInvitations(workspaceId)
      // Another revocation may have arrived while the page was in flight.
      if (createRevoked(id)) return 'revoked'
      if (revokedFenceEvictions !== mark) return 'unknown'
      if (!Array.isArray(page) || page.length > 50
        || !page.every((row) => validInvitation(row, workspaceId))) return 'unknown'
      const row = page.find((item) => item.id === id)
      return row ? (row.revoked_at ? 'revoked' : 'active') : 'unknown'
    } catch (reason) {
      return reason instanceof ApiError && [401, 403, 404].includes(reason.status) ? 'lost' : 'unknown'
    }
  }
  const link = (): string => invitation()
    ? `${window.location.origin}/#invite=${encodeURIComponent(invitation()!.token)}` : ''

  const chooseMaxUses = (raw: string): void => {
    if (busy()) return
    const value = Number(raw)
    if (!INVITATION_MAX_USES.includes(value as InvitationMaxUses)) return
    setOptions((previous) => ({ ...previous, maxUses: value as InvitationMaxUses }))
  }
  const chooseExpiry = (raw: string): void => {
    if (busy()) return
    const value = Number(raw)
    if (!INVITATION_EXPIRY_HOURS.includes(value as InvitationExpiryHours)) return
    setOptions((previous) => ({ ...previous, expiresInHours: value as InvitationExpiryHours }))
  }
  const confirmation = (snapshot: InvitationOptions): string => {
    const lines = [
      '将在当前工作区创建邀请：',
      '角色：member（固定，不能授予 Owner/Admin）',
      `使用次数：最多 ${snapshot.maxUses} 次`,
      `有效期：${snapshot.expiresInHours} 小时`,
      '再次生成不会撤销旧链接。',
    ]
    if (unknownOutcome()) {
      lines.push('上次创建结果未确认：请求可能已在服务端生效，再次生成可能重复。请先在邀请列表核对；本次不会自动重试。')
    }
    lines.push('确认生成？')
    return lines.join('\n')
  }

  const create = async (): Promise<void> => {
    if (busy()) return
    const workspaceId = props.workspaceId
    const snapshot = { ...options() }
    if (!window.confirm(confirmation(snapshot))) return
    const attempt = generation
    const fenceMark = revokedFenceEvictions
    setBusy(true)
    setError('')
    setCreated(null)
    setDiscarded(false)
    setUnverified(false)
    setCopied(false)
    try {
      const result = await api.createInvitation(workspaceId, snapshot)
      if (disposed || attempt !== generation || workspaceId !== props.workspaceId) return
      if (!result || typeof result.id !== 'string' || typeof result.token !== 'string' || !result.token
        || typeof result.expires_at !== 'string') throw new Error('邀请响应格式无效')
      // Pin identity and any already-observed revocation before the next yield: the bounded FIFO
      // may evict this ID while classification yields, but the attempt pin cannot be evicted.
      const attemptPin = { id: result.id, revoked: createRevoked(result.id) }
      pendingCreate = attemptPin
      let decision = await classifyCreate(result.id, fenceMark, workspaceId)
      // Listing is async: a revocation of this exact ID may have landed meanwhile.
      if (disposed || attempt !== generation || workspaceId !== props.workspaceId) return
      // Final synchronous check immediately before installation: the pinned fact beats an earlier
      // fast-path 'active' that was computed before the revocation was observed. Authority loss
      // keeps its own decision so the caller still reports it.
      if (decision !== 'lost' && attemptPin.revoked) decision = 'revoked'
      setUnknownOutcome(false)
      setDiscarded(decision === 'revoked')
      setUnverified(decision === 'unknown')
      if (decision === 'lost') setError('当前邀请管理权限已变化；邀请链接不再展示。')
      if (decision !== 'active') {
        // Never reveal plaintext for an invitation whose revocation state could not be cleared.
        setRevision((value) => value + 1)
        if (decision === 'lost') props.onAccessLost?.()
        return
      }
      setCreated({ invitation: result, options: snapshot })
      setRevision((value) => value + 1)
    } catch (reason) {
      if (disposed || attempt !== generation || workspaceId !== props.workspaceId) return
      // Network loss, 5xx, 408 and a malformed 2xx may hide a committed write.
      // Keep the chosen inputs, refresh the list, and never retry automatically.
      const ambiguous = !(reason instanceof ApiError) || reason.status === 0
        || reason.status === 408 || reason.status >= 500
      if (ambiguous) {
        setUnknownOutcome(true)
        setError('创建结果未确认：请求可能已在服务端生效。请在邀请列表核对；再次生成可能重复，且不会自动重试。')
        setRevision((value) => value + 1)
      } else {
        setError(reason instanceof Error ? reason.message : '创建邀请失败')
      }
    } finally {
      if (!disposed && attempt === generation) setBusy(false)
    }
  }
  const copy = async (): Promise<void> => {
    const token = invitation()?.token
    if (!token) return
    const attempt = generation
    setError('')
    try {
      await navigator.clipboard.writeText(link())
      if (!disposed && attempt === generation && invitation()?.token === token) setCopied(true)
    } catch {
      if (!disposed && attempt === generation && invitation()?.token === token) {
        setError('无法访问剪贴板，请手动复制邀请链接。')
      }
    }
  }
  const close = (): void => { setCreated(null); setCopied(false) }

  return (
    <section class="workspace-section" aria-label="邀请同事">
      <h3>邀请同事</h3>
      <p class="muted">成员邀请：角色固定 member；仅可选使用次数与有效期。链接含邀请凭证，请仅分享给受邀者；邮箱并非身份绑定。再次生成不会撤销旧链接。</p>
      <div class="invitation-options">
        <label>使用次数
          <select aria-label="邀请使用次数" disabled={busy()} value={options().maxUses}
            onChange={(event) => chooseMaxUses(event.currentTarget.value)}>
            <option value="1">1 次</option>
            <option value="2">2 次</option>
          </select>
        </label>
        <label>有效期
          <select aria-label="邀请有效期" disabled={busy()} value={options().expiresInHours}
            onChange={(event) => chooseExpiry(event.currentTarget.value)}>
            <option value="24">24 小时</option>
            <option value="72">72 小时</option>
          </select>
        </label>
      </div>
      <IrisButton size="sm" disabled={busy()} onClick={() => void create()}>{busy() ? '正在创建邀请…' : '生成邀请链接'}</IrisButton>
      <Show when={unknownOutcome()}><p class="muted" role="status">上次创建结果未确认；再次生成可能重复，不会自动补发。请先在列表中核对。</p></Show>
      <Show when={discarded()}><p class="muted" role="status">该邀请已在列表中撤销，明文链接不再展示；如需新链接请重新生成。</p></Show>
      <Show when={unverified()}><p class="muted" role="status">创建结果未能与撤销记录核对（本次创建期间撤销记录超过核对容量，或列表核对失败）；为安全起见不展示明文，上次选项已保留。请先在邀请列表核对这个邀请；再次生成可能重复，且不会自动重试。</p></Show>
      <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
      <Show when={created()}>{(value) => (
        <div class="invitation-result">
          <label>邀请链接<textarea aria-label="邀请链接" readonly value={link()} rows={3} /></label>
          <p class="muted">本次：member · 最多 {value().options.maxUses} 次使用 · {value().options.expiresInHours} 小时有效期。到期（服务器）：<time datetime={value().invitation.expires_at}>{value().invitation.expires_at}</time>。明文仅显示这一次，收起或离开前请保存。</p>
          <IrisButton size="sm" variant="outline" onClick={() => void copy()}>{copied() ? '链接已复制' : '复制邀请链接'}</IrisButton>
          <IrisButton size="sm" variant="outline" onClick={close}>收起邀请链接</IrisButton>
        </div>
      )}</Show>
      <InvitationList workspaceId={props.workspaceId} revision={revision()} onAccessLost={() => {
        setCreated(null); setCopied(false); setUnknownOutcome(false); setDiscarded(false); setUnverified(false)
        props.onAccessLost?.()
      }}
        onRevoked={(id) => noteRevoked(id)} />
    </section>
  )
}
