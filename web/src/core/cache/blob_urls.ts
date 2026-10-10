export const MAX_BLOB_URL_BYTES = 64 * 1024 * 1024
interface Entry { url: string; size: number; pinned: boolean; onEvict?: () => void }
const entries = new Map<string, Entry>()
let retainedBytes = 0

function release(url: string, evicted = false): void {
  const entry = entries.get(url)
  if (!entry) return
  entries.delete(url)
  retainedBytes -= entry.size
  URL.revokeObjectURL(url)
  if (evicted) entry.onEvict?.()
}

/** No HTTP/auth cache: callers must freshly authorize every preview/download. */
export function leaseBlobUrl(blob: Blob, options: { pinned?: boolean; onEvict?: () => void } = {}) {
  if (blob.size > MAX_BLOB_URL_BYTES) throw new Error('附件超过预览内存上限')
  for (const entry of entries.values()) {
    if (retainedBytes + blob.size <= MAX_BLOB_URL_BYTES) break
    if (!entry.pinned) release(entry.url, true)
  }
  if (retainedBytes + blob.size > MAX_BLOB_URL_BYTES) throw new Error('附件正在下载，请稍后重试')
  const url = URL.createObjectURL(blob)
  entries.set(url, { url, size: blob.size, pinned: options.pinned === true, onEvict: options.onEvict })
  retainedBytes += blob.size
  return { url, release: () => release(url) }
}
export type BlobUrlLease = ReturnType<typeof leaseBlobUrl>
