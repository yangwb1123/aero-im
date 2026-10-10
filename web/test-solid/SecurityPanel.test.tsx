// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { render } from 'solid-js/web'
import { SecurityPanel } from '../src/features/settings/SecurityPanel'
const api = vi.hoisted(() => ({
  twoFactorStatus: vi.fn(), enrollTwoFactor: vi.fn(), verifyTwoFactor: vi.fn(),
  disableTwoFactor: vi.fn(), recoveryCodes: vi.fn(),
}))
vi.mock('../src/api', () => ({ api }))
const cleanups: Array<() => void> = []
const secret = 'JBSWY3DPEHPK3PXP'
function mount() {
  const changed = vi.fn()
  const container = document.createElement('div')
  document.body.append(container)
  const dispose = render(() => <SecurityPanel onChanged={changed} />, container)
  cleanups.push(() => { dispose(); container.remove() })
  return changed
}
function button(text: string): HTMLButtonElement {
  const result = [...document.querySelectorAll('button')].find((value) => value.textContent?.trim() === text)
  if (!result) throw new Error(`missing button ${text}`)
  return result
}
async function flush() { for (let i = 0; i < 35; i += 1) await Promise.resolve() }
function code(value: string) {
  const input = document.querySelector<HTMLInputElement>('input[aria-label="认证器验证码"]')!
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
}
beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal('localStorage', { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() })
  api.twoFactorStatus.mockResolvedValue({ enrolled: false, activated: false })
  api.enrollTwoFactor.mockResolvedValue({ secret, otpauth_uri: `otpauth://totp/AeroIM?secret=${secret}` })
  api.verifyTwoFactor.mockResolvedValue({ activated: true })
  api.disableTwoFactor.mockResolvedValue({ disabled: true })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
})
afterEach(() => { for (const cleanup of cleanups.splice(0)) cleanup(); vi.restoreAllMocks(); vi.unstubAllGlobals() })

describe('self-service security', () => {
  it('enrolls, validates the code, activates, and refreshes workspace access without storing the secret', async () => {
    const changed = mount()
    button('个人安全').click()
    await flush()
    button('生成认证器密钥').click()
    await flush()
    expect(document.querySelector('[data-testid="totp-secret"]')?.textContent).toBe(secret)
    code('bad')
    button('验证并启用').click()
    await flush()
    expect(api.verifyTwoFactor).not.toHaveBeenCalled()
    code('123456')
    button('验证并启用').click()
    await flush()
    expect(api.verifyTwoFactor).toHaveBeenCalledWith('123456')
    expect(changed).toHaveBeenCalledOnce()
    expect(document.querySelector('[data-testid="totp-secret"]')).toBeNull()
    expect(window.localStorage.setItem).not.toHaveBeenCalled()
  })
  it('requires confirmation and a current code to replace recovery codes, clearing plaintext on close', async () => {
    api.twoFactorStatus.mockResolvedValue({ enrolled: true, activated: true })
    api.recoveryCodes.mockResolvedValue({ codes: Array.from({ length: 8 }, (_, i) => `recovery-${i}`), count: 8 })
    mount()
    button('个人安全').click()
    await flush()
    button('生成恢复码').click()
    expect(api.recoveryCodes).not.toHaveBeenCalled()
    code('123456')
    button('生成恢复码').click()
    await flush()
    expect(window.confirm).toHaveBeenCalled()
    expect(document.querySelectorAll('.recovery-codes li')).toHaveLength(8)
    button('关闭').click()
    await flush()
    expect(document.body.textContent).not.toContain('recovery-0')
    button('个人安全').click()
    await flush()
    expect(document.querySelector('.recovery-codes')).toBeNull()
  })
  it('preserves enabled state when the server protects mandatory-2FA channel ownership', async () => {
    api.twoFactorStatus.mockResolvedValue({ enrolled: true, activated: true })
    api.disableTwoFactor.mockRejectedValue(new Error('transfer channel ownership before disabling'))
    const changed = mount()
    button('个人安全').click()
    await flush()
    code('123456')
    button('关闭两步验证').click()
    await flush()
    expect(changed).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('transfer channel ownership')
    expect(document.body.textContent).toContain('已启用')
  })
  it('refreshes access for a confirmed activation even if its dialog was closed in flight', async () => {
    api.twoFactorStatus.mockResolvedValue({ enrolled: true, activated: false })
    let finish!: (value: { activated: boolean }) => void
    api.verifyTwoFactor.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    const changed = mount()
    button('个人安全').click()
    await flush()
    code('123456'); button('验证并启用').click(); button('关闭').click()
    finish({ activated: true })
    await flush()
    expect(changed).toHaveBeenCalledOnce()
    expect(document.querySelector('[role=dialog]')).toBeNull()
  })
  it('never restores an enrollment secret after the dialog closes during a request', async () => {
    let finish!: (value: { secret: string; otpauth_uri: string }) => void
    api.enrollTwoFactor.mockReturnValue(new Promise((resolve) => { finish = resolve }))
    mount()
    button('个人安全').click()
    await flush()
    button('生成认证器密钥').click()
    button('关闭').click()
    finish({ secret, otpauth_uri: `otpauth://totp/AeroIM?secret=${secret}` })
    await flush()
    expect(document.body.textContent).not.toContain(secret)
    button('个人安全').click()
    await flush()
    expect(document.querySelector('[data-testid="totp-secret"]')).toBeNull()
  })
})
