import { For, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import type { AttachmentQueue } from './createAttachmentQueue'
import './messaging.css'

export function AttachmentQueueView(props: { queue: AttachmentQueue; disabled: boolean }): JSX.Element {
  return (
    <div class="attachment-queue">
      <label class="attachment-picker">添加附件
        <input type="file" multiple aria-label="选择附件" disabled={props.disabled}
          accept="image/png,image/jpeg,image/gif,image/webp,image/avif,image/bmp,video/*,audio/*,application/pdf,text/plain,text/csv,application/zip,application/octet-stream"
          onChange={(event) => {
            props.queue.add(Array.from(event.currentTarget.files ?? []))
            event.currentTarget.value = ''
          }} />
      </label>
      <Show when={props.queue.error()}><p role="alert" class="feature-error">{props.queue.error()}</p></Show>
      <Show when={props.queue.items().length}>
        <p class="muted">文件将发送到当前房间；最多 8 个、单个 32 MiB、总计 64 MiB。上传成功不等于消息已发送。</p>
        <ul>
          <For each={props.queue.items()}>{(item) => (
            <li>
              <span>{item.file.name} · {(item.file.size / 1024).toFixed(1)} KiB</span>
              <span role="status">{item.state === 'waiting' ? '排队上传' : item.state === 'uploading' ? '上传中'
                : item.state === 'ready' ? '准备发送' : item.error || '上传失败'}</span>
              <Show when={item.state === 'error'}><IrisButton type="button" size="sm" variant="outline"
                onClick={() => props.queue.retry(item.id)}>重试上传</IrisButton></Show>
              <IrisButton type="button" size="sm" variant="ghost" onClick={() => props.queue.remove(item.id)}
                aria-label={`移除附件 ${item.file.name}`}>{item.state === 'uploading' ? '取消上传' : '移除'}</IrisButton>
            </li>
          )}</For>
        </ul>
      </Show>
    </div>
  )
}
