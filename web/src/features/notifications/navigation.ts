import { api } from '../../api'
import { isUlid } from '../../core/api/validation'
/** One user's navigation intent. The existing workspace loader and message
 * locator retain permission checks and version merging; no second cache. */
export function createNotificationNavigation(context: {
  roomId: () => string; workspaceId: () => string; disposed: () => boolean
  select: (workspaceId: string, roomId: string) => Promise<boolean>
  locate: (messageId: string, stillActive: () => boolean) => Promise<boolean>; selected: () => void
}) {
  let generation = 0
  return async (id: string, roomId: string, stillActive: () => boolean): Promise<boolean> => {
    const attempt = ++generation; const sourceRoom = context.roomId(); const sourceWorkspace = context.workspaceId()
    const result = await api.messageContext(id)
    if (context.disposed() || !stillActive() || attempt !== generation || sourceRoom !== context.roomId() || sourceWorkspace !== context.workspaceId()) return false
    if (!isUlid(result?.workspace_id) || result.target?.id !== id || result.target.room_id !== roomId
      || !isUlid(result.target.sender_id) || !Array.isArray(result.target.blocks) || result.target.deleted_at || result.target.recalled_at) return false
    if (context.workspaceId() !== result.workspace_id || context.roomId() !== roomId) {
      if (!await context.select(result.workspace_id, roomId)) return false
    }
    if (context.disposed() || !stillActive() || attempt !== generation || context.roomId() !== roomId || context.workspaceId() !== result.workspace_id) return false
    context.selected()
    return context.locate(id, () => !context.disposed() && stillActive() && attempt === generation && context.roomId() === roomId && context.workspaceId() === result.workspace_id)
  }
}
