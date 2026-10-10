import { createSignal, onCleanup, type Accessor } from 'solid-js'
import { api, type Message } from '../../api'
import { editableMessageText, isPlainTextMessage, messageVersion } from '../../message_format'

interface EditingContext {
  participantId: string
  currentRoomId: Accessor<string>
  mergeRoomMessage: (roomId: string, message: Message) => void
  onLogout: () => Promise<void>
}

function isUnknownEditOutcome(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object' || !('status' in reason)) return true
  const status = Number((reason as { status?: unknown }).status)
  return status === 0 || status >= 500
}

/** Optimistic-version editing with conflict drafts and uncertain-outcome reconciliation. */
export function createMessageEditing(context: EditingContext) {
  const [editingMessageId, setEditingMessageId] = createSignal('')
  const [editDraft, setEditDraft] = createSignal('')
  const [editOriginal, setEditOriginal] = createSignal('')
  const [editBaseVersion, setEditBaseVersion] = createSignal<number>()
  const [editSaving, setEditSaving] = createSignal(false)
  const [editError, setEditError] = createSignal('')
  const [editConflict, setEditConflict] = createSignal<Message | null>(null)
  let editGeneration = 0
  let disposed = false
  onCleanup(() => { disposed = true; editGeneration += 1 })

  const hasUnsavedMessageEdit = (): boolean => Boolean(editingMessageId() && editDraft() !== editOriginal())
  const clearMessageEdit = (): void => {
    editGeneration += 1
    setEditingMessageId('')
    setEditDraft('')
    setEditOriginal('')
    setEditBaseVersion(undefined)
    setEditSaving(false)
    setEditError('')
    setEditConflict(null)
  }
  const beginMessageEdit = (message: Message): void => {
    if (message.room_id !== context.currentRoomId() || message.sender_id !== context.participantId
      || message.deleted_at || message.recalled_at || !isPlainTextMessage(message) || editSaving()) return
    if (editingMessageId() && editingMessageId() !== message.id) {
      if (hasUnsavedMessageEdit() && !window.confirm('放弃另一条消息尚未保存的编辑草稿吗？')) return
      clearMessageEdit()
    }
    editGeneration += 1
    const text = editableMessageText(message)
    setEditingMessageId(message.id)
    setEditDraft(text)
    setEditOriginal(text)
    setEditBaseVersion(messageVersion(message))
    setEditSaving(false)
    setEditError('')
    setEditConflict(null)
  }
  const loadLatestEditVersion = (latest: Message): void => {
    if (latest.id !== editingMessageId() || !window.confirm('载入服务器最新版本会放弃当前编辑草稿，继续吗？')) return
    const text = editableMessageText(latest)
    setEditDraft(text)
    setEditOriginal(text)
    setEditBaseVersion(messageVersion(latest))
    setEditConflict(null)
    setEditError('')
  }
  const rebaseEditOnLatestVersion = (latest: Message): void => {
    if (latest.id !== editingMessageId() || !window.confirm('将用当前草稿覆盖其他设备的最新修改，继续吗？')) return
    setEditOriginal(editableMessageText(latest))
    setEditBaseVersion(messageVersion(latest))
    setEditConflict(null)
    setEditError('')
  }
  const saveMessageEdit = async (event: Event, message: Message): Promise<void> => {
    event.preventDefault()
    if (editSaving() || editingMessageId() !== message.id) return
    const roomId = message.room_id
    const text = editDraft()
    if (!text.trim()) { setEditError('消息内容不能为空。'); return }
    if (text === editOriginal()) { clearMessageEdit(); return }
    if (message.deleted_at || message.recalled_at) {
      setEditError('这条消息已删除或撤回，不能继续编辑；草稿仍保留。')
      return
    }
    const baseVersion = editBaseVersion()
    const editToken = editGeneration
    const blocks = [{ type: 'text', content: text }]
    const isCurrentEdit = (): boolean => editGeneration === editToken && editingMessageId() === message.id
    setEditSaving(true)
    setEditError('')
    try {
      const updated = await api.editMessage(message.id, blocks, baseVersion)
      if (disposed) return
      if (updated.id !== message.id || updated.room_id !== roomId
        || (baseVersion !== undefined && messageVersion(updated) !== undefined && messageVersion(updated)! <= baseVersion)) {
        throw new Error('服务器返回了无效的编辑结果')
      }
      context.mergeRoomMessage(roomId, updated)
      if (isCurrentEdit()) clearMessageEdit()
    } catch (reason) {
      if (disposed) return
      if ((reason as { status?: unknown } | null)?.status === 401) { await context.onLogout(); return }
      const status = Number((reason as { status?: unknown } | null)?.status)
      if (status === 409 || isUnknownEditOutcome(reason)) {
        try {
          const latest = await api.getMessage(message.id)
          if (disposed || latest.id !== message.id || latest.room_id !== roomId) return
          context.mergeRoomMessage(roomId, latest)
          if (!isCurrentEdit()) return
          const latestVersion = messageVersion(latest)
          const advanced = baseVersion === undefined ? editableMessageText(latest) === text
            : latestVersion !== undefined && latestVersion > baseVersion
          if (advanced && editableMessageText(latest) === text) { clearMessageEdit(); return }
          if ((latest.deleted_at || latest.recalled_at)
            || (baseVersion !== undefined && latestVersion !== undefined && latestVersion > baseVersion)) {
            setEditConflict(latest)
            setEditError(latest.deleted_at || latest.recalled_at
              ? '这条消息已删除或撤回；本地草稿仍保留，无法提交。'
              : '消息已在其他设备修改；本地草稿仍保留，请选择如何处理。')
            return
          }
        } catch (refreshReason) {
          if (isCurrentEdit()) {
            const detail = refreshReason instanceof Error ? refreshReason.message : '无法加载最新消息'
            setEditError(`编辑结果无法确认，草稿已保留。${detail}`)
          }
          return
        }
      }
      if (isCurrentEdit()) setEditError(reason instanceof Error ? reason.message : '消息编辑失败，请重试。')
    } finally { if (isCurrentEdit()) setEditSaving(false) }
  }
  return {
    editingMessageId, editDraft, setEditDraft, editOriginal, editSaving, editError, editConflict,
    hasUnsavedMessageEdit, clearMessageEdit, beginMessageEdit, loadLatestEditVersion,
    rebaseEditOnLatestVersion, saveMessageEdit,
  }
}
