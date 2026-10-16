import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import { api, ApiError } from '../../api'
import { isUlid } from '../../core/api/validation'
import { participantCard } from './contracts'
import type { ParticipantCard } from './api'

export function createParticipantCard(options: {
  subject: Accessor<string>; scope: Accessor<string>; onAuthError?: () => void
}) {
  const [card, setCard] = createSignal<ParticipantCard>()
  const [loading, setLoading] = createSignal(false)
  const [error, setError] = createSignal('')
  let generation = 0
  let revision = 0
  let disposed = false
  let abort: AbortController | undefined
  const active = (attempt: number, subject: string, scope: string): boolean =>
    !disposed && attempt === generation && options.subject() === subject && options.scope() === scope

  const load = async (): Promise<void> => {
    const subject = options.subject()
    const scope = options.scope()
    if (!subject) return
    const attempt = generation
    const current = ++revision
    abort?.abort()
    abort = new AbortController()
    const signal = abort.signal
    setCard(undefined); setLoading(true); setError('')
    try {
      if (!isUlid(subject)) throw new Error('身份 ID 无效，尚未请求')
      const result = await api.participantCard(subject, signal)
      if (!active(attempt, subject, scope) || current !== revision || signal.aborted) return
      setCard(participantCard(result, subject))
    } catch (reason) {
      if (!active(attempt, subject, scope) || current !== revision || signal.aborted) return
      setCard(undefined)
      setError(reason instanceof ApiError && reason.status === 404 ? '此身份已不存在或不可读取，已清理详情。'
        : reason instanceof Error ? reason.message : '身份详情读取失败')
      if (reason instanceof ApiError && reason.status === 401) options.onAuthError?.()
    } finally {
      if (active(attempt, subject, scope) && current === revision) setLoading(false)
    }
  }
  createEffect(() => {
    const subject = options.subject(); void options.scope()
    generation += 1; revision += 1; abort?.abort()
    setCard(undefined); setError(''); setLoading(false)
    if (subject) void load()
  })
  const poll = (): void => {
    if (!disposed && !document.hidden && options.subject() && !loading()) void load()
  }
  const timer = window.setInterval(poll, 30_000)
  document.addEventListener('visibilitychange', poll)
  onCleanup(() => {
    disposed = true; generation += 1; revision += 1; abort?.abort()
    window.clearInterval(timer); document.removeEventListener('visibilitychange', poll)
  })
  return { card, loading, error, refresh: load }
}
