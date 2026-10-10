import { createEffect, createSignal, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import { api, type FileKind } from '../../api'
import { leaseBlobUrl, type BlobUrlLease } from '../../core/cache/blob_urls'

export function safePreviewKind(mime: string, kind: FileKind): 'image' | 'audio' | 'video' | null {
  const type = mime.toLowerCase().split(';')[0].trim()
  if (kind === 'image' && ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/avif', 'image/bmp'].includes(type)) return 'image'
  if (kind === 'audio' && type.startsWith('audio/')) return 'audio'
  if (kind === 'video' && type.startsWith('video/')) return 'video'
  return null // Never embed HTML, SVG, PDF, or opaque documents.
}

export function AttachmentBlock(props: { blobId: string; kind: FileKind; name: string; size?: number }): JSX.Element {
  const [url, setUrl] = createSignal('')
  const [mediaKind, setMediaKind] = createSignal<'image' | 'audio' | 'video' | null>(null)
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  let preview: BlobUrlLease | undefined
  const downloads = new Map<BlobUrlLease, ReturnType<typeof setTimeout>>()
  let controller: AbortController | undefined
  let generation = 0
  let disposed = false

  const closePreview = (): void => {
    preview?.release()
    preview = undefined
    setUrl('')
    setMediaKind(null)
  }
  createEffect(() => {
    void props.blobId
    generation += 1
    controller?.abort()
    closePreview()
    setError('')
    setBusy(false)
  })
  onCleanup(() => {
    disposed = true
    generation += 1
    controller?.abort()
    preview?.release()
    for (const [lease, timer] of downloads) { clearTimeout(timer); lease.release() }
    downloads.clear()
  })

  const load = async (download: boolean): Promise<void> => {
    if (busy()) return
    const blobId = props.blobId
    const attempt = generation
    controller = new AbortController()
    const signal = controller.signal
    setBusy(true)
    setError('')
    // A second preview or download must re-authorize, not reuse a protected URL.
    if (!download) closePreview()
    try {
      const blob = await api.downloadBlob(blobId, signal)
      if (disposed || signal.aborted || attempt !== generation || blobId !== props.blobId) return
      if (download) {
        const lease = leaseBlobUrl(blob, { pinned: true })
        const anchor = document.createElement('a')
        anchor.href = lease.url
        anchor.download = props.name.replace(/[\\/\u0000-\u001f]/g, '_') || 'attachment'
        document.body.append(anchor)
        anchor.click()
        anchor.remove()
        downloads.set(lease, setTimeout(() => { lease.release(); downloads.delete(lease) }, 1000))
      } else {
        const kind = safePreviewKind(blob.type, props.kind)
        if (!kind) throw new Error('该格式不支持安全的内嵌预览，请下载查看。')
        preview = leaseBlobUrl(blob, { onEvict: () => {
          if (!disposed) { setUrl(''); setMediaKind(null) }
        } })
        setMediaKind(kind)
        setUrl(preview.url)
      }
    } catch (reason) {
      if (!disposed && !signal.aborted && attempt === generation) {
        closePreview()
        setError(reason instanceof Error ? reason.message : '附件加载失败，请重试')
      }
    } finally { if (!disposed && attempt === generation) setBusy(false) }
  }

  return (
    <div class="attachment-block">
      <strong>📎 {props.name}</strong>
      <Show when={props.size !== undefined}><small>{((props.size ?? 0) / 1024).toFixed(1)} KiB</small></Show>
      <div class="feature-actions">
        <Show when={props.kind === 'image' || props.kind === 'audio' || props.kind === 'video'}>
          <IrisButton type="button" size="sm" variant="outline" disabled={busy()} onClick={() => void load(false)}>
            {busy() ? '加载中…' : url() ? '重新验证预览' : '预览附件'}
          </IrisButton>
        </Show>
        <IrisButton type="button" size="sm" variant="outline" disabled={busy()} onClick={() => void load(true)}
          aria-label={`下载 ${props.name}`}>下载</IrisButton>
        <Show when={url()}><IrisButton type="button" size="sm" variant="ghost" onClick={closePreview}>关闭预览</IrisButton></Show>
      </div>
      <Show when={error()}><p class="feature-error" role="alert">{error()}</p></Show>
      <Show when={url() && mediaKind() === 'image'}><img src={url()} alt={props.name} loading="lazy" /></Show>
      <Show when={url() && mediaKind() === 'audio'}><audio src={url()} controls preload="metadata" aria-label={props.name} /></Show>
      <Show when={url() && mediaKind() === 'video'}><video src={url()} controls preload="metadata" aria-label={props.name} /></Show>
    </div>
  )
}
