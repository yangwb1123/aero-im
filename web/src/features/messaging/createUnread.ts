import { createEffect, createSignal, onCleanup, onMount, type Accessor } from 'solid-js'
import { api, type Message } from '../../api'
import { isUlid } from '../../core/api/validation'

interface UnreadContext {
  participantId: string
  /** Live account identity: ChatShell can outlive an account swap. */
  owner?: Accessor<string>
  /** Workspace scope of the open room; optional for standalone hook tests. */
  workspaceId?: Accessor<string>
  /** Monotonic generation advanced on every room activation/reset. */
  roomEpoch?: Accessor<number>
  currentRoomId: Accessor<string>
  messages: Accessor<Message[]>
  subscribe: (event: string, callback: () => void) => () => void
  /** Canonical cleanup after the server proves current room access is gone. */
  onAccessLost?: (roomId: string, status: number) => void
}

/** A room-scoped informational result; it never invents an unread count. */
export interface UnreadActionNotice {
  readonly roomId: string
  readonly text: string
}

/** The one original target retained when a rollback write's outcome is unknown. */
export interface UnreadUnknownTarget {
  readonly roomId: string
  readonly messageId: string
  readonly owner: string
  readonly workspace: string
}

/** Whether the fixed target may be submitted again from the current UI state. */
export interface UnreadRetryState {
  readonly available: boolean
  readonly reason: string
}

interface ActionScope {
  readonly owner: string
  readonly workspace: string
  readonly roomId: string
  readonly epoch: number
}

/** Business read receipts remain distinct from delivery ACKs and device cursors. */
export function createUnread(context: UnreadContext) {
  const [counts, setCounts] = createSignal<ReadonlyMap<string, number>>(new Map())
  const [reading, setReading] = createSignal(false)
  const [markingUnread, setMarkingUnread] = createSignal(false)
  const [notice, setNotice] = createSignal('')
  const [error, setError] = createSignal('')
  const [actionNotice, setActionNotice] = createSignal<UnreadActionNotice>()
  const [unknownTarget, setUnknownTarget] = createSignal<UnreadUnknownTarget>()
  const [retryBlocked, setRetryBlocked] = createSignal('')
  let disposed = false
  let generation = 0
  let actionSequence = 0
  let debounce: ReturnType<typeof setTimeout> | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  // A bounded serialized summary reader: at most one running plus one queued
  // cycle. A write-triggered refresh therefore always gets a request issued
  // after the write, even when an older read is still in flight.
  let refreshChain: Promise<void> = Promise.resolve()
  let refreshPhases = 0
  const unsubscribe: Array<() => void> = []
  const currentOwner = (): string => context.owner?.() ?? context.participantId
  const currentWorkspace = (): string => context.workspaceId?.() ?? ''
  const openEpoch = (): number => context.roomEpoch?.() ?? 0
  let observedOwner = currentOwner()
  createEffect(() => { void context.currentRoomId(); setNotice(''); setActionNotice(undefined) })
  // An account swap can reuse this component; old results and the old fixed
  // target must never leak into the new owner's surface.
  createEffect(() => {
    const owner = currentOwner()
    if (owner === observedOwner) return
    observedOwner = owner
    generation += 1
    actionSequence += 1
    setCounts(new Map())
    setReading(false)
    setMarkingUnread(false)
    setNotice('')
    setError('')
    setActionNotice(undefined)
    setUnknownTarget(undefined)
    setRetryBlocked('')
    void refresh()
  })

  const refreshCycle = async (): Promise<void> => {
    const attempt = ++generation
    if (disposed) return
    try {
      const result = await api.unreadSummary()
      if (disposed || attempt !== generation) return
      if (!result || !Array.isArray(result.rooms) || !result.rooms.every((row) => row
        && typeof row.room_id === 'string' && Number.isSafeInteger(row.unread_count) && row.unread_count >= 0)) {
        throw new Error('未读响应无效')
      }
      setCounts(new Map(result.rooms.map((row) => [row.room_id, row.unread_count])))
      setError('')
    } catch {
      if (!disposed && attempt === generation) setError('未读计数暂不可用，已有消息不受影响。')
    }
  }
  const refresh = (): Promise<void> => {
    if (disposed) return refreshChain
    if (refreshPhases < 2) {
      refreshPhases += 1
      refreshChain = refreshChain.then(async () => {
        try { await refreshCycle() } finally { refreshPhases -= 1 }
      })
    }
    return refreshChain
  }
  const schedule = (): void => {
    if (disposed || debounce !== undefined || document.visibilityState === 'hidden') return
    debounce = setTimeout(() => { debounce = undefined; void refresh() }, 500)
  }
  const latestServerMessage = (): Message | undefined => context.messages().filter((message) => !message.delivery_status
    && message.room_id === context.currentRoomId() && !message.deleted_at && !message.recalled_at && !message.cache_unavailable)
    .reduce<Message | undefined>((latest, message) => !latest || message.id > latest.id ? message : latest, undefined)
  /** Only a live server row with a natural message id may anchor a rollback. */
  const eligibleTarget = (message: Message, roomId: string): boolean => message.room_id === roomId
    && !message.delivery_status && !message.deleted_at && !message.recalled_at && !message.cache_unavailable && isUlid(message.id)
  const scopeOf = (): ActionScope => ({
    owner: currentOwner(),
    workspace: currentWorkspace(),
    roomId: context.currentRoomId(),
    epoch: openEpoch(),
  })
  const scopeCurrent = (scope: ActionScope): boolean => !disposed
    && scope.owner === currentOwner() && scope.workspace === currentWorkspace()
    && scope.roomId === context.currentRoomId() && scope.epoch === openEpoch()
  const warningFor = (target: UnreadUnknownTarget, roomId: string): UnreadActionNotice => Object.freeze({
    roomId,
    text: target.roomId === roomId
      ? '存在未确认的标记未读操作；请先手动重试原目标，不会自动重试。'
      : '另一房间存在未确认的标记未读操作；返回原房间且原目标仍有效后才可手动重试，当前可停止本地跟踪；不会自动重试。',
  })
  const unknownResult = (target: UnreadUnknownTarget): void => {
    setRetryBlocked('')
    setUnknownTarget(Object.freeze({ ...target }))
    setActionNotice(undefined)
    void refresh()
  }
  const blockedNotice = (target: UnreadUnknownTarget, reason: string): UnreadActionNotice => Object.freeze({
    roomId: target.roomId,
    text: `${reason} 不会自动重试；可停止本地跟踪并刷新核对。`,
  })
  const recheckAccess = async (
    target: UnreadUnknownTarget,
    attempt: number,
    scope: ActionScope,
    hadUnknown: boolean,
  ): Promise<void> => {
    const owner = target.owner
    // Capture the exact recheck window. A delayed probe must never prove
    // "current" loss after the room was re-opened/re-authorized behind it.
    const probeEpoch = openEpoch()
    const probeAttempt = actionSequence
    const probeWorkspace = currentWorkspace()
    try {
      // Canonical, read-only room-access probe. It never touches the delivery
      // cursor, ACK ledger, or the business read projection by itself.
      await api.roomAccess(target.roomId)
      if (disposed || owner !== currentOwner()) return
      // The rejected write did not commit. A fresh granted check proves the
      // stale 401/403 belonged to an older authorization state.
      if (!hadUnknown) setUnknownTarget(undefined)
      if (attempt === actionSequence && scopeCurrent(scope)) {
        setActionNotice(Object.freeze({
          roomId: target.roomId,
          text: hadUnknown
            ? '重试未获授权，但已重新确认当前仍可访问；未更改未读状态。原目标仍保留，可稍后手动重试或停止跟踪。'
            : '该请求未获授权，但已重新确认当前仍可访问；未更改未读状态。',
        }))
      }
    } catch (reason) {
      if (disposed || owner !== currentOwner()) return
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 401 || status === 403 || status === 404) {
        // The probe itself can be delayed across an A→B→A re-open and a fresh
        // successful load. A destructive cleanup is only safe while the exact
        // room/owner/workspace/epoch captured before the probe is still current;
        // otherwise the late 403 must never erase newly re-acquired state.
        if (!disposed && openEpoch() === probeEpoch && actionSequence === probeAttempt
          && currentOwner() === owner && currentWorkspace() === probeWorkspace) {
          setUnknownTarget(undefined)
          setRetryBlocked('')
          setActionNotice(undefined)
          context.onAccessLost?.(target.roomId, status)
          return
        }
        if (!hadUnknown) setUnknownTarget(undefined)
        return
      }
      // We cannot prove loss (offline/5xx). The rejected write still did not
      // produce a receipt, so never claim success or clean an accessible room.
      if (!hadUnknown) setUnknownTarget(undefined)
      if (attempt === actionSequence && scopeCurrent(scope)) {
        setActionNotice(blockedNotice(target, '该请求未获授权，且暂时无法确认房间访问；未更改未读状态。'))
      }
    }
  }
  const submitUnread = async (
    target: UnreadUnknownTarget,
    attempt: number,
    scope: ActionScope,
    hadUnknown: boolean,
  ): Promise<void> => {
    setMarkingUnread(true)
    try {
      const result = await api.markUnread(target.messageId)
      if (disposed || attempt !== actionSequence || target.owner !== currentOwner()) return
      const predecessor = result?.last_read_message_id
      const valid = result?.ok === true && result.room_id === target.roomId
        && (predecessor === null || (typeof predecessor === 'string'
          && isUlid(predecessor) && predecessor < target.messageId))
      if (!valid) {
        // A write whose receipt cannot be trusted stays uncertain: never claim success.
        unknownResult(target)
        return
      }
      setUnknownTarget(undefined)
      setRetryBlocked('')
      if (scopeCurrent(scope)) {
        setActionNotice(Object.freeze({
          roomId: target.roomId,
          text: predecessor === null
            ? '已从该消息起标记未读（该消息是房间首条，整房间重新计为未读）。'
            : '已从该消息起标记未读。',
        }))
      }
      await refresh()
    } catch (reason) {
      if (disposed || attempt !== actionSequence || target.owner !== currentOwner()) return
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 401 || status === 403) {
        await recheckAccess(target, attempt, scope, hadUnknown)
        return
      }
      if (Number.isInteger(status) && status >= 400 && status < 500) {
        // A definite rejection never wrote. Keep a pre-existing unknown target
        // fixed (its original write may have committed) but block a pointless
        // resubmission until the user stops tracking or the target changes.
        if (!hadUnknown) setUnknownTarget(undefined)
        if (hadUnknown) {
          setRetryBlocked(status === 404 ? '服务器表示原目标消息已不存在，不能再次提交。'
            : status === 409 ? '服务器表示目标房间已变化，不能再次提交。'
              : '服务器拒绝了上一次重试，不能自动再次提交。')
        }
        if (scopeCurrent(scope)) {
          setActionNotice(Object.freeze({
            roomId: target.roomId,
            text: status === 404 ? '目标消息已不存在，未更改未读状态。'
              : status === 409 ? '目标消息所属房间已变化，未更改未读状态；请刷新消息后重试。'
                : `标记未读失败：${reason instanceof Error ? reason.message : '请求无效'}`,
          }))
        }
        if (hadUnknown) void refresh()
        return
      }
      // Network failure, 5xx, or an untrusted payload: keep exactly one fixed
      // original target and refresh the server projection without resending.
      unknownResult(target)
    } finally {
      if (!disposed && attempt === actionSequence) setMarkingUnread(false)
    }
  }
  const markUnread = async (message: Message): Promise<void> => {
    const roomId = context.currentRoomId()
    if (disposed || !roomId || markingUnread()) return
    if (reading()) {
      setActionNotice(Object.freeze({ roomId, text: '正在更新已读状态，请稍后再试标记未读。' }))
      return
    }
    const current = context.messages().find((item) => item.id === message.id)
    if (!current || !eligibleTarget(current, roomId) || message.room_id !== roomId) return
    const unknown = unknownTarget()
    if (unknown) {
      setActionNotice(warningFor(unknown, roomId))
      return
    }
    if (!window.confirm(`从消息 ${current.id} 起标记为未读？这会回拨业务阅读状态，可能覆盖之后的阅读进度。`)) return
    const target: UnreadUnknownTarget = Object.freeze({
      roomId, messageId: current.id, owner: currentOwner(), workspace: currentWorkspace(),
    })
    const attempt = ++actionSequence
    const scope = scopeOf()
    setRetryBlocked('')
    setActionNotice(undefined)
    await submitUnread(target, attempt, scope, false)
  }
  const unknownRetryState = (): UnreadRetryState => {
    const target = unknownTarget()
    if (!target) return { available: false, reason: '' }
    if (target.owner !== currentOwner()) {
      return { available: false, reason: '登录账户已变化；不会在新账户下重试，可停止本地跟踪。' }
    }
    if (target.workspace !== currentWorkspace()) {
      return { available: false, reason: '当前工作区已切换；离开原房间后仍可停止本地跟踪。' }
    }
    const blocked = retryBlocked()
    if (blocked) return { available: false, reason: blocked }
    if (context.currentRoomId() !== target.roomId) {
      return { available: false, reason: '原目标不在当前房间；离开原房间后仍可停止本地跟踪。' }
    }
    const current = context.messages().find((message) => message.id === target.messageId)
    if (!current) {
      return { available: false, reason: '原目标消息已不在当前列表；不能再次提交，可停止本地跟踪并刷新核对。' }
    }
    if (!eligibleTarget(current, target.roomId)) {
      return { available: false, reason: '原目标消息已删除、撤回或不可用；不能再次提交，可停止本地跟踪并刷新核对。' }
    }
    return { available: true, reason: '' }
  }
  const retryMarkUnread = async (): Promise<void> => {
    const target = unknownTarget()
    if (disposed || markingUnread() || !target) return
    const state = unknownRetryState()
    if (!state.available) {
      setActionNotice(blockedNotice(target, state.reason))
      return
    }
    if (!window.confirm(`重试会把阅读状态再次回拨到原目标消息 ${target.messageId} 之前，可能覆盖之后的阅读进度。不会自动重试；确定手动重试吗？`)) return
    const attempt = ++actionSequence
    const scope = scopeOf()
    setActionNotice(undefined)
    await submitUnread(target, attempt, scope, true)
  }
  const stopTrackingUnknown = async (): Promise<void> => {
    const target = unknownTarget()
    if (disposed || !target || markingUnread()) return
    if (!window.confirm('停止本地跟踪不会撤销可能已提交的标记未读，也不会声称成功；未读状态以刷新后的服务器投影为准。确定停止跟踪吗？')) return
    actionSequence += 1
    setUnknownTarget(undefined)
    setRetryBlocked('')
    setActionNotice(undefined)
    setNotice('')
    await refresh()
  }
  /** Confirmed access loss: drop the stale target without pretending to undo it. */
  const forgetUnknownForRoom = (roomId: string): void => {
    const target = unknownTarget()
    if (!target || target.roomId !== roomId) return
    // Do not advance the action generation here: an in-flight write's own
    // finally must still release `markingUnread`, while a proven-lost room's
    // local retry entry is no longer actionable.
    setUnknownTarget(undefined)
    setRetryBlocked('')
    setActionNotice(undefined)
    void refresh()
  }
  const markRead = async (): Promise<void> => {
    const message = latestServerMessage()
    const roomId = context.currentRoomId()
    const owner = currentOwner()
    if (!message || reading() || markingUnread() || disposed) return
    if (unknownTarget()?.roomId === roomId) {
      setNotice('存在未确认的标记未读操作；请先手动重试原目标，避免覆盖阅读进度。')
      return
    }
    setReading(true)
    setNotice('')
    try {
      const result = await api.markRead(roomId, message.id)
      if (disposed || owner !== currentOwner() || context.currentRoomId() !== roomId) return
      if (!result || result.room_id !== roomId || result.participant_id !== owner
        || typeof result.last_read_message_id !== 'string' || result.last_read_message_id < message.id) {
        throw new Error('已读回执响应无效')
      }
      setNotice('已读标记已更新至当前已加载的最新消息。')
      await refresh()
    } catch (reason) {
      if (!disposed && owner === currentOwner() && roomId === context.currentRoomId()) {
        setNotice(reason instanceof Error ? reason.message : '更新已读失败，请重试')
      }
    } finally { if (!disposed) setReading(false) }
  }
  const visibility = (): void => { if (document.visibilityState !== 'hidden') void refresh() }
  onMount(() => {
    void refresh()
    for (const event of ['message', 'read', 'deleted', 'recalled', 'open']) unsubscribe.push(context.subscribe(event, schedule))
    document.addEventListener('visibilitychange', visibility)
    timer = setInterval(() => { if (document.visibilityState !== 'hidden') void refresh() }, 30000)
  })
  onCleanup(() => {
    disposed = true
    generation += 1
    actionSequence += 1
    if (debounce !== undefined) clearTimeout(debounce)
    if (timer !== undefined) clearInterval(timer)
    for (const off of unsubscribe) off()
    document.removeEventListener('visibilitychange', visibility)
  })
  return {
    counts, reading, markingUnread, notice, error, actionNotice, unknownTarget, unknownRetryState,
    refresh, markRead, markUnread, retryMarkUnread, stopTrackingUnknown, forgetUnknownForRoom, latestServerMessage,
  }
}
