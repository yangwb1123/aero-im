import { createEffect, createSignal, onCleanup, type Accessor } from 'solid-js'
import { api, type MessageBlock, type UploadedBlob } from '../../api'

export const MAX_ATTACHMENT_BYTES = 32 * 1024 * 1024
export const MAX_QUEUE_BYTES = 64 * 1024 * 1024
export const MAX_ATTACHMENTS = 8

export interface AttachmentItem {
  id: string
  file: File
  roomId: string
  workspaceId: string
  state: 'waiting' | 'uploading' | 'ready' | 'error'
  blob?: UploadedBlob
  error?: string
}
interface AttachmentContext { currentRoomId: Accessor<string>; workspaceId: Accessor<string> }
let nextItem = 0

function validateUpload(value: UploadedBlob, item: AttachmentItem): UploadedBlob {
  if (!value || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string'
    || !Number.isSafeInteger(value.size) || value.size !== item.file.size || value.size > MAX_ATTACHMENT_BYTES
    || !['image', 'video', 'audio', 'document', 'other'].includes(value.kind)
    || value.workspace_id !== item.workspaceId || value.residency_scoped !== true
    || value.message_attachment_eligible !== true) throw new Error('上传结果无效或不属于当前工作区')
  return value
}

/** Two concurrent uploads, bounded local bytes, and immutable room targets per item. */
export function createAttachmentQueue(context: AttachmentContext) {
  const [items, setItems] = createSignal<AttachmentItem[]>([])
  const [error, setError] = createSignal('')
  const controllers = new Map<string, AbortController>()
  let running = 0
  let disposed = false
  let scope = ''

  const clear = (): void => {
    for (const controller of controllers.values()) controller.abort()
    setItems([])
    setError('')
  }
  createEffect(() => {
    const current = `${context.workspaceId()}/${context.currentRoomId()}`
    if (current !== scope) { scope = current; clear() }
  })
  onCleanup(() => {
    disposed = true
    for (const controller of controllers.values()) controller.abort()
  })
  const currentItem = (item: AttachmentItem): boolean => !disposed
    && item.roomId === context.currentRoomId() && item.workspaceId === context.workspaceId()
    && items().some((candidate) => candidate.id === item.id)
  const update = (id: string, change: Partial<AttachmentItem>): void => {
    setItems((current) => current.map((item) => item.id === id ? { ...item, ...change } : item))
  }
  const upload = async (item: AttachmentItem): Promise<void> => {
    const controller = new AbortController()
    controllers.set(item.id, controller)
    running += 1
    update(item.id, { state: 'uploading', error: undefined })
    try {
      const blob = validateUpload(await api.uploadBlob(item.roomId, item.file, controller.signal), item)
      if (!controller.signal.aborted && currentItem(item)) update(item.id, { state: 'ready', blob })
    } catch (reason) {
      if (!controller.signal.aborted && currentItem(item)) {
        update(item.id, { state: 'error', error: reason instanceof Error ? reason.message : '上传失败，请重试' })
      }
    } finally {
      controllers.delete(item.id)
      running -= 1
      if (!disposed) pump()
    }
  }
  const pump = (): void => {
    if (disposed) return
    for (const item of items()) {
      if (running >= 2) break
      if (item.state === 'waiting' && currentItem(item)) void upload(item)
    }
  }
  const add = (files: File[]): void => {
    if (disposed) return
    const roomId = context.currentRoomId()
    const workspaceId = context.workspaceId()
    if (!roomId || !workspaceId) { setError('请先选择工作区和房间'); return }
    if (items().length + files.length > MAX_ATTACHMENTS
      || files.some((file) => file.size > MAX_ATTACHMENT_BYTES)
      || items().reduce((sum, item) => sum + item.file.size, 0) + files.reduce((sum, file) => sum + file.size, 0) > MAX_QUEUE_BYTES) {
      setError('最多 8 个附件，单文件不超过 32 MiB，总计不超过 64 MiB。此次选择未加入队列。')
      return
    }
    setError('')
    setItems((current) => [...current, ...files.map((file): AttachmentItem => ({
      id: `attachment-${++nextItem}`, file, roomId, workspaceId, state: 'waiting',
    }))])
    pump()
  }
  const remove = (id: string): void => {
    controllers.get(id)?.abort()
    setItems((current) => current.filter((item) => item.id !== id))
    setError('')
  }
  const retry = (id: string): void => {
    const item = items().find((candidate) => candidate.id === id)
    if (!item || item.state !== 'error') return
    update(id, { state: 'waiting', error: undefined })
    pump()
  }
  const allReady = (): boolean => items().every((item) => item.state === 'ready')
  const blocks = (): MessageBlock[] => items().flatMap((item) => item.state === 'ready' && item.blob ? [{
    type: 'file', blob_id: item.blob.id, kind: item.blob.kind, name: item.blob.name, size: item.blob.size,
  }] : [])
  return { items, error, add, remove, retry, clear, allReady, blocks }
}
export type AttachmentQueue = ReturnType<typeof createAttachmentQueue>
