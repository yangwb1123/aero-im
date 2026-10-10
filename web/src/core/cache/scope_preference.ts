import { isUlid } from '../api/validation'
interface ScopePreference { version: 1; workspace_id: string; room_id?: string }
const key = (participant: string): string => `aero_ui_scope_v1:${participant}`
export function readScopePreference(participant: string): ScopePreference | null {
  if (!isUlid(participant)) return null
  try {
    const raw = window.localStorage.getItem(key(participant))
    if (!raw || raw.length > 512) return null
    const record = JSON.parse(raw) as ScopePreference
    return record?.version === 1 && isUlid(record.workspace_id) && (record.room_id === undefined || isUlid(record.room_id)) ? record : null
  } catch { return null }
}
/** Preference only, never an access grant; callers revalidate membership/rooms. */
export function saveScopePreference(participant: string, workspace: string, room?: string): boolean {
  if (!isUlid(participant) || !isUlid(workspace) || (room !== undefined && !isUlid(room))) return false
  try { window.localStorage.setItem(key(participant), JSON.stringify({ version: 1, workspace_id: workspace, ...(room ? { room_id: room } : {}) })); return true }
  catch { return false }
}
