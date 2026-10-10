import { createEffect, createMemo, createSignal, For, Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import type { PollDetail } from './api'
export function PollBallot(props: {
  detail: PollDetail; participantId: string; disabled: boolean
  onVote: (pollId: string, options: number[]) => void; onClose: (pollId: string) => void
}): JSX.Element {
  const [selected, setSelected] = createSignal<number[]>([])
  const ballotScope = createMemo(() => `${props.detail.poll.id}:${props.detail.my_option_idxs.join(',')}`)
  createEffect(() => { void ballotScope(); setSelected([]) })
  const checked = (index: number): boolean => props.detail.poll.multi
    ? props.detail.my_option_idxs.includes(index) || selected().includes(index)
    : (selected().length ? selected() : props.detail.my_option_idxs).includes(index)
  return <section class="poll-ballot" aria-label="投票详情">
    <h4>{props.detail.poll.question}</h4>
    <p>{props.detail.poll.multi ? '多选' : '单选'} · {props.detail.poll.anonymous ? '匿名投票' : '非匿名投票'}
      · 总选择数 {props.detail.total}（多选时不等于人数）{props.detail.poll.closed_at ? ' · 已关闭' : ''}</p>
    <p>{props.detail.poll.multi ? '多选仅追加，已投选项不能撤销；重复提交同选项不增加票数。' : '单选再次提交会替换原选择，不增加总票数。'}</p>
    <Show when={props.detail.voted}><p>你已投过票，当前自己的选项已标出。</p></Show>
    <fieldset disabled={props.disabled || !!props.detail.poll.closed_at}>
      <legend>选择投票选项</legend>
      <For each={props.detail.poll.options}>{(option, index) => <label class="poll-option">
        <input type={props.detail.poll.multi ? 'checkbox' : 'radio'} name={`ballot-${props.detail.poll.id}`}
          checked={checked(index())} disabled={props.detail.poll.multi && props.detail.my_option_idxs.includes(index())} onChange={(event) => {
            const i = index()
            setSelected((current) => props.detail.poll.multi
              ? event.currentTarget.checked ? [...current.filter((n) => n !== i), i] : current.filter((n) => n !== i)
              : [i])
          }} />
        <span>{option}{props.detail.my_option_idxs.includes(index()) ? '（我已投）' : ''}</span><span>{props.detail.counts[index()]} 票</span>
      </label>}</For>
    </fieldset>
    <div class="collaboration-actions">
      <IrisButton size="sm" disabled={props.disabled || !selected().length || !!props.detail.poll.closed_at} onClick={() => {
        if (window.confirm(props.detail.poll.multi ? '确认追加这些选项？已投选项不能撤销。' : '确认提交此选择？将替换原单选。')) props.onVote(props.detail.poll.id, [...selected()].sort((a, b) => a - b))
      }}>提交投票</IrisButton>
      <Show when={props.detail.poll.created_by === props.participantId && !props.detail.poll.closed_at}>
        <IrisButton size="sm" variant="ghost" disabled={props.disabled} onClick={() => {
          if (window.confirm('关闭投票后将不再接受投票，无法重新打开。确认关闭？')) props.onClose(props.detail.poll.id)
        }}>关闭投票</IrisButton>
      </Show>
    </div>
  </section>
}
