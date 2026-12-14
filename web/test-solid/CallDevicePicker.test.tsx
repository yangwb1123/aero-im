// @vitest-environment jsdom
import { createSignal } from 'solid-js'
import { render } from 'solid-js/web'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CallDevicePicker } from '../src/features/calls/CallDevicePicker'
import { createCallDeviceSelection, type CallDeviceSelection } from '../src/features/calls/callDeviceSelection'
import { DirectCallActions } from '../src/features/calls/DirectCallPanel'
import { GroupCallActions } from '../src/features/calls/GroupCallPanel'

const microphone = { kind: 'audioinput', deviceId: 'physical-audio-id', label: '备用麦克风' }
const camera = { kind: 'videoinput', deviceId: 'physical-video-id', label: '外接摄像头' }
const originalMedia = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices')
let dispose: (() => void) | undefined

function mount(api: { enumerateDevices: () => Promise<unknown[]>; exact?: boolean }) {
  const capture = vi.fn()
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
    enumerateDevices: api.enumerateDevices, getUserMedia: capture,
    getSupportedConstraints: () => ({ deviceId: api.exact !== false }),
  } })
  const [actor, setActor] = createSignal('alice')
  const [view, setView] = createSignal<'direct' | 'group' | 'picker'>('direct')
  const [disabled, setDisabled] = createSignal(false)
  let devices!: CallDeviceSelection
  const node = document.createElement('div')
  document.body.append(node)
  const unmount = render(() => {
    devices = createCallDeviceSelection(actor)
    return <>
      <DirectCallActions available={view() === 'direct'} disabled={disabled()} devices={devices} onDial={() => {}} />
      <GroupCallActions available={view() === 'group'} devices={devices} calls={[]} discoveryStatus="ready"
        onStart={() => {}} onJoin={() => {}} onRefresh={() => {}} />
      {view() === 'picker' && <CallDevicePicker devices={devices} disabled={disabled()} />}
    </>
  }, node)
  dispose = () => { unmount(); node.remove() }
  return { devices, setActor, setView, setDisabled, capture }
}

function button(label: string): HTMLButtonElement {
  const match = [...document.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)
  if (!match) throw new Error(`Missing ${label}`)
  return match
}

function select(label: string): HTMLSelectElement {
  const match = [...document.querySelectorAll('label')].find((candidate) => candidate.querySelector('span')?.textContent === label)
  if (!match?.control || !(match.control instanceof HTMLSelectElement)) throw new Error(`Missing ${label}`)
  return match.control
}

function choose(control: HTMLSelectElement, label: string): void {
  const option = [...control.options].find((value) => value.textContent === label)
  if (!option) throw new Error(`Missing option ${label}`)
  control.value = option.value
  control.dispatchEvent(new Event('change', { bubbles: true }))
}

afterEach(() => {
  dispose?.()
  if (originalMedia) Object.defineProperty(navigator, 'mediaDevices', originalMedia)
  else Reflect.deleteProperty(navigator, 'mediaDevices')
})

describe('current call device chooser', () => {
  it('loads only on demand, shares the choice with group calls, and keeps missing-device intent until reset', async () => {
    const enumerate = vi.fn().mockResolvedValueOnce([microphone, camera, camera,
      { kind: 'audioinput', deviceId: 'default', label: 'Default microphone' },
      { kind: 'audioinput', deviceId: '', label: '' },
      { kind: 'audiooutput', deviceId: 'speaker-key', label: 'Speaker' },
    ]).mockResolvedValueOnce([microphone])
    const { devices, setView, capture } = mount({ enumerateDevices: enumerate })
    expect(enumerate).not.toHaveBeenCalled()
    button('通话设备').click()
    await vi.waitFor(() => expect(select('通话摄像头').options).toHaveLength(2))
    const mic = select('通话麦克风')
    expect([...mic.options].map(({ text }) => text)).toEqual(['系统默认', '备用麦克风'])
    choose(mic, '备用麦克风')
    choose(select('通话摄像头'), '外接摄像头')
    expect(devices.selected('camera')).toBe(camera.deviceId)
    expect(document.body.innerHTML).not.toContain(camera.deviceId)
    button('关闭设备选择').click()
    setView('group')
    button('通话设备').click()
    await vi.waitFor(() => expect(enumerate).toHaveBeenCalledTimes(2))
    expect(select('通话麦克风').selectedOptions[0]?.text).toBe('备用麦克风')
    expect(select('通话摄像头').selectedOptions[0]?.text).toBe('上次选择的设备不可用')
    expect(devices.selected('camera')).toBe(camera.deviceId)
    choose(select('通话摄像头'), '系统默认')
    expect(devices.selected('camera')).toBeUndefined()
    expect(capture).not.toHaveBeenCalled()
  })

  it('clears account choices and drops late device results on account changes', async () => {
    let respond!: (value: unknown[]) => void
    const enumerate = vi.fn()
      .mockImplementationOnce(() => new Promise<unknown[]>((resolve) => { respond = resolve }))
      .mockResolvedValueOnce([])
    const { devices, setActor, capture } = mount({ enumerateDevices: enumerate })
    devices.choose('alice', 'camera', camera.deviceId)
    button('通话设备').click()
    setActor('bob')
    expect(devices.selected('camera')).toBeUndefined()
    button('通话设备').click()
    await vi.waitFor(() => expect(document.body.textContent).toContain('尚未提供可选设备'))
    respond([camera]); await Promise.resolve()
    expect(document.body.textContent).not.toContain(camera.label)
    devices.choose('alice', 'camera', camera.deviceId)
    expect(devices.selected('camera')).toBeUndefined()
    setActor('alice')
    expect(devices.selected('camera')).toBeUndefined()
    expect(capture).not.toHaveBeenCalled()
  })

  it('leaves system defaults available without enumerating when exact device selection is unsupported', () => {
    const enumerate = vi.fn().mockResolvedValue([])
    const { capture } = mount({ enumerateDevices: enumerate, exact: false })
    button('通话设备').click()
    expect(document.body.textContent).toContain('当前浏览器只支持选择系统默认设备')
    expect(select('通话麦克风').value).toBe('default')
    expect(enumerate).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
  })
})
