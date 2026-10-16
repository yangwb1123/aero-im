import type { PendingDelivery } from '../../../delivery.js'

export interface PendingSummary {
  total: number
  waiting: number
  sending: number
  retrying: number
  failed: number
  persistenceWarnings: number
}

/** Same bounded, account-owned queue as the message rows; not unread/read/delivery cursors. */
export function summarizePendingForRoom(rows: Iterable<PendingDelivery>, roomId: string): PendingSummary {
  const summary: PendingSummary = { total: 0, waiting: 0, sending: 0, retrying: 0, failed: 0, persistenceWarnings: 0 }
  if (!roomId) return summary
  for (const row of rows) {
    if (row.room_id !== roomId) continue
    summary.total += 1
    summary[row.delivery_status] += 1
    if (row.persistence_warning) summary.persistenceWarnings += 1
  }
  return summary
}
