import { isDate, isUlid } from '../../core/api/validation'
import { WEBHOOK_EVENTS, type CreatedHook, type HookDelivery, type HookDirection, type HookPage, type IncomingInput, type OutgoingInput } from './webhook_api'
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const controls = /[\u0000-\u001f\u007f-\u009f]/
const bytes = (value: string): number => new TextEncoder().encode(value).length
const hidden = (value: Record<string, unknown>): boolean => ['token', 'token_hash', 'secret', 'request_body', 'request_headers', 'claim_token'].some((key) => Object.hasOwn(value, key))
export function hookLabel(value: string): string | null {
  const text = value.trim()
  if (Array.from(text).length > 64 || controls.test(text)) throw new Error('Webhook 标签最多 64 个 Unicode 字符，不能含控制字符。')
  return text || null
}
export function hookUrl(value: string): string {
  const text = value.trim()
  if (!text || bytes(text) > 2048 || controls.test(text)) throw new Error('Webhook 地址必填且最多 2048 UTF-8 字节。')
  let url: URL; try { url = new URL(text) } catch { throw new Error('Webhook 地址格式无效。') }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error('Webhook 只接受无用户名/密码/fragment 的 HTTP(S) 地址；服务端仍检查 DNS/SSRF。')
  return url.href
}
export function incomingInput(label: string, name: string): IncomingInput {
  const bot = name.trim()
  if (!bot || Array.from(bot).length > 64 || controls.test(bot)) throw new Error('Bot 名称必填且最多 64 个 Unicode 字符，不能含控制字符。')
  return Object.freeze({ label: hookLabel(label), bot_name: bot })
}
export function outgoingInput(label: string, url: string, events: readonly string[]): OutgoingInput {
  if (events.length > 32 || events.some((event) => !WEBHOOK_EVENTS.includes(event as typeof WEBHOOK_EVENTS[number]))) throw new Error('Webhook 事件类型无效或超过上限。')
  return Object.freeze({ label: hookLabel(label), url: hookUrl(url), events: Object.freeze([...new Set(events)]) })
}
export function hookPage(value: unknown, room: string, workspace: string, incomingBefore?: string, outgoingBefore?: string): HookPage {
  if (!record(value) || value.room_id !== room || value.workspace_id !== workspace || hidden(value)) throw new Error('Webhook 响应或租户/房间归属无效')
  for (const direction of ['incoming', 'outgoing'] as const) {
    const rows = value[direction]; if (!Array.isArray(rows) || rows.length > 50) throw new Error('Webhook 分页响应无效或超过上限')
    let before = direction === 'incoming' ? incomingBefore : outgoingBefore
    for (const row of rows) {
      if (!record(row) || hidden(row) || !isUlid(row.id) || row.room_id !== room || (before && row.id >= before)
        || typeof row.revoked !== 'boolean' || !isDate(row.created_at)
        || (row.label !== null && (typeof row.label !== 'string' || Array.from(row.label).length > 64))) throw new Error('Webhook 列表、凭据隔离或游标无效')
      if (direction === 'incoming' && !isUlid(row.bot_id)) throw new Error('Webhook Bot ID 无效')
      if (direction === 'outgoing') {
        if (typeof row.url !== 'string' || bytes(row.url) > 8192 || !Array.isArray(row.events) || row.events.length > 32
          || row.events.some((event) => typeof event !== 'string' || !WEBHOOK_EVENTS.includes(event as typeof WEBHOOK_EVENTS[number]))) throw new Error('出站 Webhook 元数据无效')
      }
      before = row.id
    }
  }
  return value as unknown as HookPage
}
export function createdHook(value: unknown, direction: HookDirection, room: string): CreatedHook {
  if (!record(value) || !isUlid(value.id) || value.room_id !== room || typeof value.replayed !== 'boolean') throw new Error('Webhook 创建回执无效，结果未确认')
  if (direction === 'incoming') {
    if (!isUlid(value.bot_id)) throw new Error('Webhook Bot 回执无效，结果未确认')
    if (value.replayed) { if (value.token !== null || value.url !== null) throw new Error('重放不能再次暴露入站凭据') }
    else {
      if (typeof value.token !== 'string' || !/^[a-f0-9]{64}$/.test(value.token) || typeof value.url !== 'string') throw new Error('入站一次性凭据格式无效')
      const url = new URL(hookUrl(value.url))
      if (url.search || !url.pathname.endsWith(`/hooks/in/${value.token}`)) throw new Error('入站 URL 与一次性 token 不一致')
    }
  } else if (value.replayed ? value.secret !== null : typeof value.secret !== 'string' || !/^[a-f0-9]{64}$/.test(value.secret)) throw new Error('出站一次性凭据回执无效')
  return value as unknown as CreatedHook
}
export function deliveryPage(value: unknown, hook: string, dead: boolean, before?: string): HookDelivery[] {
  if (!record(value) || hidden(value)) throw new Error('投递日志响应无效')
  const rows = value[dead ? 'dead' : 'deliveries']; if (!Array.isArray(rows) || rows.length > 50) throw new Error('投递日志分页响应无效')
  let previous = before
  for (const row of rows) {
    if (!record(row) || hidden(row) || !isUlid(row.id) || row.webhook_id !== hook || (previous && row.id >= previous)
      || !['pending', 'delivered', 'failed', 'dead'].includes(String(row.status)) || (dead && row.status !== 'dead')
      || !Number.isSafeInteger(row.attempts) || Number(row.attempts) < 0 || Number(row.attempts) > 2147483647
      || (row.event_id !== null && (typeof row.event_id !== 'string' || row.event_id.length > 65536))
      || (row.last_error !== null && (typeof row.last_error !== 'string' || Array.from(row.last_error).length > 2048))
      || (row.last_status_code !== null && (!Number.isInteger(row.last_status_code) || Number(row.last_status_code) < 100 || Number(row.last_status_code) > 599))
      || (row.next_attempt_at !== null && !isDate(row.next_attempt_at)) || !isDate(row.created_at) || !isDate(row.updated_at)
      || typeof row.requeueable !== 'boolean') throw new Error('投递日志归属、状态、凭据隔离或游标无效')
    previous = row.id
  }
  return rows as unknown as HookDelivery[]
}
