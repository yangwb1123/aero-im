// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createRoot, createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { createAttachmentQueue, MAX_ATTACHMENT_BYTES, MAX_QUEUE_BYTES } from '../src/features/messaging/createAttachmentQueue'
import { MessageBlocks, decodeMessageBlock, safeExternalUrl } from '../src/features/messaging/MessageBlocks'
import { AttachmentBlock, safePreviewKind } from '../src/features/messaging/AttachmentBlock'
import { leaseBlobUrl } from '../src/core/cache/blob_urls'
import type { UploadedBlob } from '../src/api'

const api = vi.hoisted(() => ({ uploadBlob: vi.fn(), downloadBlob: vi.fn() }))
vi.mock('../src/api', () => ({ api }))
const cleanup: Array<() => void> = []
const uploaded = (file: File, workspace = 'workspace-a'): UploadedBlob => ({
  id: `blob-${file.name}`, name: file.name, size: file.size, kind: 'document', workspace_id: workspace,
  residency_scoped: true, message_attachment_eligible: true,
})
function queue() {
  return createRoot((dispose) => {
    cleanup.push(dispose)
    const [room, setRoom] = createSignal('room-a')
    const [workspace, setWorkspace] = createSignal('workspace-a')
    return { queue: createAttachmentQueue({ currentRoomId: room, workspaceId: workspace }), setRoom, setWorkspace }
  })
}
function mount(component: () => import('solid-js').JSX.Element) {
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(component, container)
  cleanup.push(() => { dispose(); container.remove() })
  return container
}
async function flush() { for (let i = 0; i < 40; i += 1) await Promise.resolve() }

beforeEach(() => {
  vi.resetAllMocks()
  let id = 0
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, writable: true, value: vi.fn(() => `blob:test-${++id}`) })
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, writable: true, value: vi.fn() })
  api.uploadBlob.mockImplementation(async (_room: string, file: File) => uploaded(file))
})
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); vi.useRealTimers(); vi.restoreAllMocks() })

describe('room-scoped upload queue', () => {
  it('converts confirmed uploads to immutable file blocks', async () => {
    const view = queue()
    const file = new File(['Hello'], 'notes.txt', { type: 'text/plain' })
    view.queue.add([file])
    await flush()
    expect(api.uploadBlob).toHaveBeenCalledWith('room-a', file, expect.any(AbortSignal))
    expect(view.queue.allReady()).toBe(true)
    expect(view.queue.blocks()).toEqual([{ type: 'file', blob_id: 'blob-notes.txt', kind: 'document', name: 'notes.txt', size: 5 }])
    view.queue.clear()
    expect(view.queue.blocks()).toEqual([])
  })
  it('caps files and total bytes before issuing requests', async () => {
    const view = queue()
    const file = new File(['x'], 'small.txt')
    view.queue.add(Array(9).fill(file))
    expect(api.uploadBlob).not.toHaveBeenCalled()
    const large = new File([], 'large.bin')
    Object.defineProperty(large, 'size', { value: MAX_ATTACHMENT_BYTES + 1 })
    view.queue.add([large])
    expect(api.uploadBlob).not.toHaveBeenCalled()
    const third = new File([], 'third.bin')
    Object.defineProperty(third, 'size', { value: Math.floor(MAX_QUEUE_BYTES / 3) + 1 })
    view.queue.add([third, third, third])
    expect(api.uploadBlob).not.toHaveBeenCalled()
    expect(view.queue.error()).toContain('64 MiB')
  })
  it('starts at most two uploads and drains queued items when a slot is released', async () => {
    const finishes: Array<() => void> = []
    api.uploadBlob.mockImplementation((_room: string, file: File) => new Promise((resolve) => finishes.push(() => resolve(uploaded(file)))))
    const view = queue()
    view.queue.add(['one', 'two', 'three'].map((name) => new File(['x'], name)))
    expect(api.uploadBlob).toHaveBeenCalledTimes(2)
    finishes[0]()
    await flush()
    expect(api.uploadBlob).toHaveBeenCalledTimes(3)
    finishes[1](); finishes[2]()
    await flush()
    expect(view.queue.allReady()).toBe(true)
  })
  it('aborts and ignores old results after a room switch, without moving the file target', async () => {
    let finish!: (value: UploadedBlob) => void
    api.uploadBlob.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const view = queue()
    const file = new File(['x'], 'old.txt')
    view.queue.add([file])
    const signal = api.uploadBlob.mock.calls[0][2] as AbortSignal
    view.setRoom('room-b')
    await flush()
    expect(signal.aborted).toBe(true)
    finish(uploaded(file))
    await flush()
    expect(view.queue.items()).toEqual([])
    expect(api.uploadBlob).toHaveBeenCalledWith('room-a', file, signal)
  })
  it('keeps failures retryable and refuses a wrong-workspace response', async () => {
    const view = queue()
    const file = new File(['x'], 'notes.txt')
    api.uploadBlob.mockResolvedValueOnce(uploaded(file, 'other-workspace'))
    view.queue.add([file])
    await flush()
    expect(view.queue.allReady()).toBe(false)
    expect(view.queue.blocks()).toEqual([])
    const id = view.queue.items()[0].id
    view.queue.retry(id)
    await flush()
    expect(view.queue.items()[0].state).toBe('ready')
    expect(api.uploadBlob).toHaveBeenCalledTimes(2)
  })
})

describe('safe block rendering and protected media', () => {
  it('escapes text/code, supports mentions and unknown blocks, and never exposes hidden reasoning', () => {
    const container = mount(() => <MessageBlocks blocks={[
      { type: 'text', content: '<script>not executed</script>' },
      { type: 'code', lang: 'html', content: '<img src=x onerror=alert(1)>' },
      { type: 'mention', participant: 'bob' },
      { type: 'thought', hidden: true, content: 'hidden-secret' },
      { type: 'thought', content: 'missing-visibility-secret' },
      { type: 'new_format', content: 'future' }, null,
    ]} participantName={() => 'Bob'} />)
    expect(container.textContent).toContain('<script>not executed</script>')
    expect(container.textContent).toContain('@Bob')
    expect(container.textContent).toContain('new_format')
    expect(container.textContent).not.toContain('hidden-secret')
    expect(container.textContent).not.toContain('missing-visibility-secret')
    expect(container.querySelectorAll('script, img')).toHaveLength(0)
  })
  it('blocks executable URLs and remote preview images', () => {
    for (const value of ['javascript:alert(1)', 'data:text/html,<script>', 'https://user:secret@evil.example']) expect(safeExternalUrl(value)).toBeNull()
    expect(safeExternalUrl('https://example.com/page')).toBe('https://example.com/page')
    const container = mount(() => <MessageBlocks blocks={[{ type: 'card', schema: 'link_preview', payload: {
      url: 'https://example.com/page', title: 'Example', image: 'https://tracker.example/pixel',
    } }]} />)
    expect(container.querySelector('a')?.rel).toBe('noopener noreferrer')
    expect(container.querySelector('img')).toBeNull()
    expect(decodeMessageBlock({ type: 'button', label: 'Danger', url: 'javascript:alert(1)' }).type).toBe('unsupported')
  })
  it('uses authenticated byte fetching, revalidates each preview, and revokes URLs on close and disposal', async () => {
    api.downloadBlob.mockResolvedValue(new Blob(['image'], { type: 'image/png' }))
    const container = mount(() => <AttachmentBlock blobId="blob-1" kind="image" name="photo.png" size={5} />)
    expect(api.downloadBlob).not.toHaveBeenCalled()
    ;(container.querySelector('button') as HTMLButtonElement).click()
    await flush()
    const first = container.querySelector('img')?.src
    expect(first).toMatch(/^blob:/)
    expect(api.downloadBlob).toHaveBeenCalledWith('blob-1', expect.any(AbortSignal))
    ;(container.querySelector('button') as HTMLButtonElement).click()
    await flush()
    expect(api.downloadBlob).toHaveBeenCalledTimes(2)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(first)
    cleanup.pop()!()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:test-2')
  })
  it('never embeds SVG/HTML/PDF and clears a previous preview after access is denied', async () => {
    expect(safePreviewKind('image/svg+xml', 'image')).toBeNull()
    expect(safePreviewKind('text/html', 'document')).toBeNull()
    expect(safePreviewKind('application/pdf', 'document')).toBeNull()
    api.downloadBlob.mockResolvedValueOnce(new Blob(['image'], { type: 'image/png' }))
      .mockRejectedValueOnce(new Error('forbidden'))
    const container = mount(() => <AttachmentBlock blobId="blob-1" kind="image" name="photo.png" />)
    ;(container.querySelector('button') as HTMLButtonElement).click()
    await flush()
    ;(container.querySelector('button') as HTMLButtonElement).click()
    await flush()
    expect(container.querySelector('img')).toBeNull()
    expect(container.textContent).toContain('forbidden')
  })
  it('evicts old previews under the byte budget while preserving active download leases', () => {
    const firstBlob = { size: 32 * 1024 * 1024 } as Blob
    const evicted = vi.fn()
    const first = leaseBlobUrl(firstBlob, { onEvict: evicted })
    const pinned = leaseBlobUrl(firstBlob, { pinned: true })
    const last = leaseBlobUrl({ size: 1 } as Blob)
    expect(evicted).toHaveBeenCalledOnce()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(first.url)
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith(pinned.url)
    pinned.release(); last.release()
  })
})
