import { Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'

export function CollaborationPager(props: {
  label: '任务' | '投票'
  disabled: boolean
  hasOlder: boolean
  atLatest: boolean
  onOlder: () => void
  onLatest: () => void
}): JSX.Element {
  return <Show when={props.hasOlder || !props.atLatest}>
    <nav class="collaboration-actions" aria-label={`${props.label}分页`}>
      <Show when={!props.atLatest}><IrisButton type="button" size="sm" variant="outline"
        disabled={props.disabled} onClick={props.onLatest}>返回最新{props.label}</IrisButton></Show>
      <Show when={props.hasOlder}><IrisButton type="button" size="sm" variant="outline"
        disabled={props.disabled} onClick={props.onOlder}>更早{props.label}</IrisButton></Show>
    </nav>
  </Show>
}
