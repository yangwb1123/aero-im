import { createEffect, createSignal, on, type Accessor } from 'solid-js'

export type CallDeviceKind = 'microphone' | 'camera'
type DeviceChoices = Partial<Record<CallDeviceKind, string>>

export interface CallInputDevice {
  id: string
  label: string
  kind: CallDeviceKind
}

const MAX_INPUTS_PER_KIND = 32

/** The current account's choices live only for this mounted chat session. */
export function createCallDeviceSelection(actor: Accessor<string>) {
  const [state, setState] = createSignal<{ actor: string; choices: DeviceChoices }>({ actor: actor(), choices: {} })
  const selected = (kind: CallDeviceKind): string | undefined => {
    const current = state()
    return current.actor === actor() ? current.choices[kind] : undefined
  }
  createEffect(on(actor, (account) => {
    setState((current) => current.actor === account ? current : { actor: account, choices: {} })
  }))
  return {
    actor,
    selected,
    choose: (account: string, kind: CallDeviceKind, deviceId?: string): void => {
      if (account !== actor()) return
      setState((current) => ({ actor: account, choices: { ...(current.actor === account ? current.choices : {}), [kind]: deviceId } }))
    },
  }
}

export type CallDeviceSelection = ReturnType<typeof createCallDeviceSelection>

export function callInputDevices(devices: readonly MediaDeviceInfo[]): CallInputDevice[] {
  const inputs: CallInputDevice[] = []
  const count = { microphone: 0, camera: 0 }
  for (const device of devices) {
    const kind = device.kind === 'audioinput' ? 'microphone' : device.kind === 'videoinput' ? 'camera' : undefined
    const id = device.deviceId
    const label = device.label.trim()
    if (!kind || !id || !label || id === 'default' || id === 'communications' || count[kind] >= MAX_INPUTS_PER_KIND) continue
    if (inputs.some((input) => input.kind === kind && input.id === id)) continue
    count[kind] += 1
    inputs.push({ id, label, kind })
  }
  return inputs
}

export function captureCallInputs(devices: CallDeviceSelection | undefined, video: boolean) {
  const microphone = devices?.selected('microphone')
  const camera = video ? devices?.selected('camera') : undefined
  return {
    constraints: {
      audio: microphone ? { deviceId: { exact: microphone } } : true,
      video: camera ? { deviceId: { exact: camera } } : video,
    } satisfies MediaStreamConstraints,
    explicit: microphone !== undefined || camera !== undefined,
    assertSelected(stream: MediaStream): void {
      const matches = (tracks: MediaStreamTrack[], selected?: string) => selected === undefined || tracks.some((track) =>
        track.readyState === 'live' && track.getSettings().deviceId === selected)
      if (!matches(stream.getAudioTracks(), microphone) || !matches(stream.getVideoTracks(), camera)) {
        throw new DOMException('Selected call device not returned', 'OverconstrainedError')
      }
    },
  }
}

export type CallCaptureInputs = ReturnType<typeof captureCallInputs>
