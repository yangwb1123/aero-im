import { For, Show, type JSX } from 'solid-js'
import type { FileKind } from '../../api'
import { AttachmentBlock } from './AttachmentBlock'
import './messaging.css'

type BlockView =
  | { type: 'text' | 'code'; content: string; lang?: string }
  | { type: 'mention'; participant: string }
  | { type: 'file'; blobId: string; kind: FileKind; name: string; size: number }
  | { type: 'voice'; blobId: string; transcript?: string; durationMs: number }
  | { type: 'link'; label: string; href: string; description?: string }
  | { type: 'hidden' }
  | { type: 'unsupported'; label: string }

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
export function safeExternalUrl(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 4096) return null
  try {
    const url = new URL(value, window.location.origin)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null
  } catch { return null }
}
export function decodeMessageBlock(value: unknown): BlockView {
  if (!record(value)) return { type: 'unsupported', label: '[无法识别的消息块]' }
  const type = value.type ?? 'text'
  if ((type === 'text' || type === 'code') && typeof value.content === 'string') {
    return { type, content: value.content, lang: typeof value.lang === 'string' ? value.lang : undefined }
  }
  if (type === 'mention' && typeof value.participant === 'string') return { type, participant: value.participant }
  if (type === 'file' && typeof value.blob_id === 'string' && value.blob_id && typeof value.name === 'string'
    && Number.isSafeInteger(value.size) && Number(value.size) >= 0) {
    return { type, blobId: value.blob_id, name: value.name, size: Number(value.size),
      kind: typeof value.kind === 'string' && ['image', 'audio', 'video', 'document', 'other'].includes(value.kind) ? value.kind as FileKind : 'other' }
  }
  if (type === 'voice' && typeof value.blob_id === 'string' && value.blob_id && Number.isSafeInteger(value.duration_ms)
    && Number(value.duration_ms) >= 0) {
    return { type, blobId: value.blob_id, durationMs: Number(value.duration_ms),
      transcript: typeof value.transcript === 'string' ? value.transcript : undefined }
  }
  if (type === 'thought') {
    // Missing/malformed visibility also fails closed. Hidden reasoning must not
    // be inserted into the DOM, including an accessible label or raw JSON dump.
    return value.hidden === false && typeof value.content === 'string' ? { type: 'text', content: value.content } : { type: 'hidden' }
  }
  if (type === 'card' && value.schema === 'link_preview' && record(value.payload)) {
    const href = safeExternalUrl(value.payload.url)
    if (href) return { type: 'link', href, label: typeof value.payload.title === 'string' ? value.payload.title : href,
      description: typeof value.payload.description === 'string' ? value.payload.description : undefined }
  }
  if (type === 'button' && typeof value.label === 'string') {
    const href = safeExternalUrl(value.url)
    if (href) return { type: 'link', href, label: value.label }
    return { type: 'unsupported', label: `${value.label}（交互操作暂未接入）` }
  }
  if (type === 'tool_call') return { type: 'unsupported', label: `工具调用：${typeof value.tool === 'string' ? value.tool : '未知工具'}` }
  return { type: 'unsupported', label: `[暂不支持的消息类型：${typeof type === 'string' ? type : '未知'}]` }
}

function renderBlock(block: BlockView, participantName?: (id: string) => string): JSX.Element {
  switch (block.type) {
    case 'hidden': return null
    case 'text': return <span class="message-text-block">{block.content || '[空文本]'}</span>
    case 'code': return <div class="message-code"><small>{block.lang || '代码'}</small><pre><code>{block.content}</code></pre></div>
    case 'mention': return <span class="message-mention">@{participantName?.(block.participant) ?? block.participant.slice(0, 8)}</span>
    case 'file': return <AttachmentBlock blobId={block.blobId} kind={block.kind} name={block.name} size={block.size} />
    case 'voice': return <div><AttachmentBlock blobId={block.blobId} kind="audio" name="语音" />
      <small>时长 {(block.durationMs / 1000).toFixed(1)} 秒</small><Show when={block.transcript}><p>{block.transcript}</p></Show></div>
    case 'link': return <div class="message-link-preview"><a href={block.href} target="_blank" rel="noopener noreferrer">{block.label}</a>
      <Show when={block.description}><p>{block.description}</p></Show></div>
    case 'unsupported': return <span class="muted">{block.label}</span>
  }
}
export function MessageBlocks(props: { blocks: unknown; participantName?: (id: string) => string }): JSX.Element {
  const blocks = (): unknown[] => Array.isArray(props.blocks) ? props.blocks : []
  return <Show when={blocks().length > 0} fallback={<span>[空消息]</span>}>
    <For each={blocks()}>{(block) => renderBlock(decodeMessageBlock(block), props.participantName)}</For>
  </Show>
}
