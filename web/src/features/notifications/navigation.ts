import { api } from '../../api'
import { isUlid } from '../../core/api/validation'
/** One user's navigation intent. The existing workspace loader and message
 * locator retain permission checks and version merging; no second cache. */
export function createNotificationNavigation(context: {
  roomId: () => string; workspaceId: () => string; disposed: () => boolean
  select: (workspaceId: string, roomId: string) => Promise<boolean>
  locate: (messageId: string, stillActive: () => boolean, origin?: HTMLElement) => Promise<boolean>; selected: () => void
}) {
  let generation = 0
  return async (id: string, roomId: string, stillActive: () => boolean,
    options?: { expectedWorkspace?: string; origin?: HTMLElement }): Promise<boolean> => {
    const sourceRoom = context.roomId(); const sourceWorkspace = context.workspaceId()
    const sourceActive = () => !context.disposed() && stillActive() && (!options?.origin || options.origin.isConnected)
    if (!sourceActive() || (options?.expectedWorkspace && options.expectedWorkspace !== sourceWorkspace)) return false
    const attempt = ++generation
    const active = () => sourceActive() && attempt === generation
    const result = await api.messageContext(id)
    if (!active() || sourceRoom !== context.roomId() || sourceWorkspace !== context.workspaceId()) return false
    if (!isUlid(result?.workspace_id) || result.target?.id !== id || result.target.room_id !== roomId
      || !isUlid(result.target.sender_id) || !Array.isArray(result.target.blocks) || result.target.deleted_at || result.target.recalled_at) return false
    if (options?.expectedWorkspace && result.workspace_id !== options.expectedWorkspace) return false
    if (context.workspaceId() !== result.workspace_id || context.roomId() !== roomId) {
      if (!await context.select(result.workspace_id, roomId)) return false
    }
    const targetActive = () => active() && context.roomId() === roomId && context.workspaceId() === result.workspace_id
    if (!targetActive()) return false
    context.selected()
    return options?.origin ? context.locate(id, targetActive, options.origin) : context.locate(id, targetActive)
  }
}
