import { Show, type JSX } from 'solid-js'
import { IrisButton, IrisSpinner } from '@iris-ui-kit/solid'
import './welcome.css'

/** Presentation only: navigation and authorization remain owned by ChatShell. */
export function ConversationWelcome(props: {
  loading: boolean
  failed: boolean
  hasWorkspace: boolean
  roomCount: number
  onBrowse: () => void
  onRetry: () => void
}): JSX.Element {
  return <section class="conversation-welcome" aria-label="开始协作" aria-busy={props.loading}>
    <div class="welcome-mark" aria-hidden="true">A</div>
    <Show when={!props.loading} fallback={<p role="status"><IrisSpinner size="sm" />正在准备你的会话…</p>}>
      <h1>{props.failed ? '暂时无法加载会话' : props.roomCount > 0 ? '从一段对话开始' : '欢迎来到 Aero IM'}</h1>
      <p>{props.failed ? '请检查连接后重试。加载失败不代表你的房间或消息已消失。'
        : props.roomCount > 0 ? '选择一个会话，继续讨论、分享文件，或与 AI 一起整理下一步。'
          : props.hasWorkspace ? '创建一个房间，或在「工作区与成员」中查找同事开始私聊。'
            : '在「工作区与成员」中创建团队空间，或粘贴邀请链接加入同事。'}</p>
      <div class="welcome-actions">
        <IrisButton type="button" variant="solid" onClick={() => { if (props.failed) props.onRetry(); else props.onBrowse() }}>
          {props.failed ? '重新加载会话' : '浏览工作区与房间'}
        </IrisButton>
      </div>
      <Show when={!props.failed}>
        <ol class="welcome-steps">
          <li><strong>找到团队</strong><span>选择工作区，创建房间或联系同事。</span></li>
          <li><strong>开始讨论</strong><span>发送消息与文件，用线程跟进话题。</span></li>
          <li><strong>一起推进</strong><span>搜索讨论、整理行动项，跟进任务。</span></li>
        </ol>
      </Show>
    </Show>
  </section>
}
