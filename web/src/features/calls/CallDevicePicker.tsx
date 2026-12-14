import { createEffect, createSignal, createUniqueId, For, on, onCleanup, Show, type JSX } from 'solid-js'
import { IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription, IrisDialogTitle, IrisDialogTrigger } from '@iris-ui-kit/solid'
import { callInputDevices, type CallDeviceKind, type CallDeviceSelection, type CallInputDevice } from './callDeviceSelection'
import './call_device_picker.css'

type Listing = { phase: 'idle' | 'loading' | 'unsupported' | 'error' } | { phase: 'ready'; inputs: CallInputDevice[] }

function InputChoice(props: { account: string; kind: CallDeviceKind; label: string; inputs: CallInputDevice[]; devices: CallDeviceSelection }): JSX.Element {
  const id = createUniqueId()
  const options = () => props.inputs.filter((input) => input.kind === props.kind)
  const selected = () => props.devices.selected(props.kind)
  const missing = () => selected() !== undefined && !options().some((input) => input.id === selected())
  return <label for={id} class="call-device-choice">
    <span>{props.label}</span>
    <select id={id} onChange={(event) => {
      const value = event.currentTarget.value
      if (value === 'default') props.devices.choose(props.account, props.kind)
      else if (/^[0-9]+$/.test(value)) {
        const input = options()[Number(value)]
        if (input) props.devices.choose(props.account, props.kind, input.id)
      }
    }}>
      <option value="default" selected={selected() === undefined}>系统默认</option>
      <Show when={missing()}><option value="missing" selected disabled>上次选择的设备不可用</option></Show>
      <For each={options()}>{(input, index) =>
        <option value={index()} selected={selected() === input.id}>{input.label}</option>
      }</For>
    </select>
  </label>
}

export function CallDevicePicker(props: { devices: CallDeviceSelection; disabled?: boolean }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [account, setAccount] = createSignal('')
  const [listing, setListing] = createSignal<Listing>({ phase: 'idle' })
  let request = 0

  const load = async (): Promise<void> => {
    const revision = ++request
    const requestedActor = account()
    const api = navigator.mediaDevices
    if (!api?.enumerateDevices || !api.getSupportedConstraints?.().deviceId) {
      setListing({ phase: 'unsupported' })
      return
    }
    setListing({ phase: 'loading' })
    const current = () => open() && revision === request && requestedActor === props.devices.actor()
    try {
      const devices = await api.enumerateDevices()
      if (current()) setListing({ phase: 'ready', inputs: callInputDevices(devices) })
    } catch {
      if (current()) setListing({ phase: 'error' })
    }
  }

  const changeOpen = (next: boolean): void => {
    if (next && props.disabled) return
    if (next) setAccount(props.devices.actor())
    setOpen(next)
    if (next) void load()
    else { request += 1; setListing({ phase: 'idle' }) }
  }

  createEffect(on(() => props.devices.actor(), () => changeOpen(false), { defer: true }))
  createEffect(on(() => props.disabled, (disabled) => { if (disabled) changeOpen(false) }))
  onCleanup(() => { request += 1 })

  const inputs = (): CallInputDevice[] => {
    const state = listing()
    return state.phase === 'ready' ? state.inputs : []
  }
  return <IrisDialog open={open()} onOpenChange={changeOpen}>
    <IrisDialogTrigger disabled={props.disabled} class="workspace-trigger">通话设备</IrisDialogTrigger>
    <IrisDialogContent class="call-device-picker">
      <IrisDialogTitle>通话设备</IrisDialogTitle>
      <IrisDialogDescription>所选麦克风和摄像头将在下一次通话时使用。</IrisDialogDescription>
      <InputChoice account={account()} kind="microphone" label="通话麦克风" devices={props.devices} inputs={inputs()} />
      <InputChoice account={account()} kind="camera" label="通话摄像头" devices={props.devices} inputs={inputs()} />
      <Show when={listing().phase === 'loading'}><p role="status">正在读取通话设备…</p></Show>
      <Show when={listing().phase === 'ready' && inputs().length === 0}>
        <p role="status">浏览器尚未提供可选设备。可先用系统默认设备通话，再刷新列表。</p>
      </Show>
      <Show when={listing().phase === 'unsupported'}><p role="status">当前浏览器只支持选择系统默认设备。</p></Show>
      <Show when={listing().phase === 'error'}><p role="alert">无法读取通话设备列表，请刷新重试。</p></Show>
      <div class="call-device-dialog-actions">
        <IrisButton type="button" size="sm" variant="outline" disabled={listing().phase === 'loading' || listing().phase === 'unsupported'}
          onClick={() => { void load() }}>刷新设备列表</IrisButton>
        <IrisDialogClose class="session-close">关闭设备选择</IrisDialogClose>
      </div>
    </IrisDialogContent>
  </IrisDialog>
}
