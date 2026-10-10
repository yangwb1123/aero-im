import { createSignal, For, onCleanup, Show, type JSX } from 'solid-js'
import {
  IrisButton, IrisDialog, IrisDialogClose, IrisDialogContent, IrisDialogDescription,
  IrisDialogTitle, IrisDialogTrigger, IrisInput,
} from '@iris-ui-kit/solid'
import { api } from '../../api'
import type { TwoFactorEnrollment, TwoFactorStatus } from './api'
import './settings.css'

export function SecurityPanel(props: { onChanged: () => void }): JSX.Element {
  const [open, setOpen] = createSignal(false)
  const [status, setStatus] = createSignal<TwoFactorStatus | null>(null)
  const [enrollment, setEnrollment] = createSignal<TwoFactorEnrollment | null>(null)
  const [codes, setCodes] = createSignal<string[]>([])
  const [code, setCode] = createSignal('')
  const [busy, setBusy] = createSignal(false)
  const [error, setError] = createSignal('')
  const [notice, setNotice] = createSignal('')
  let generation = 0
  let disposed = false
  onCleanup(() => { disposed = true; generation += 1 })
  const visible = (attempt: number): boolean => !disposed && open() && generation === attempt
  const load = async (): Promise<void> => {
    const attempt = generation
    setBusy(true)
    setError('')
    setStatus(null)
    setEnrollment(null)
    setCodes([])
    setCode('')
    setNotice('')
    try {
      const value = await api.twoFactorStatus()
      if (!visible(attempt)) return
      if (!value || typeof value.enrolled !== 'boolean' || typeof value.activated !== 'boolean'
        || (value.activated && !value.enrolled)) throw new Error('2FA 状态响应无效')
      setStatus(value)
    } catch (reason) {
      if (visible(attempt)) setError(reason instanceof Error ? reason.message : '安全设置加载失败')
    } finally { if (visible(attempt)) setBusy(false) }
  }
  const visibility = (value: boolean): void => {
    generation += 1
    setOpen(value)
    setEnrollment(null)
    setCodes([])
    setCode('')
    setNotice('')
    setError('')
    setStatus(null)
    if (value) void load()
  }
  const mutate = async (action: 'enroll' | 'verify' | 'disable' | 'codes'): Promise<void> => {
    if (busy() || !status()) return
    if (action !== 'enroll' && (action !== 'disable' || status()!.activated) && !/^\d{6}$/.test(code().trim())) {
      setError('请输入认证器当前的 6 位验证码。')
      return
    }
    if (action === 'disable' && !window.confirm('关闭两步验证会降低账户安全性，并作废全部恢复码。确定继续？')) return
    if (action === 'codes' && !window.confirm('生成新的恢复码会立即作废旧批次。请在关闭面板前安全保存新恢复码。继续？')) return
    if (action === 'enroll' && status()!.enrolled && !window.confirm('重新生成会替换待验证密钥，原认证器配置将不可用。继续？')) return
    const attempt = generation
    const currentCode = code().trim()
    setBusy(true)
    setError('')
    setNotice('')
    try {
      if (action === 'enroll') {
        setEnrollment(null)
        const result = await api.enrollTwoFactor()
        if (!visible(attempt)) return
        if (!result || typeof result.secret !== 'string' || !/^[A-Z2-7]{16,128}$/.test(result.secret)
          || typeof result.otpauth_uri !== 'string' || !result.otpauth_uri.startsWith('otpauth://totp/')) {
          throw new Error('认证器密钥响应无效')
        }
        setEnrollment(result)
        setStatus({ enrolled: true, activated: false })
        setNotice('在认证器中手动录入密钥，再输入验证码完成启用。密钥不会保存到浏览器存储。')
      } else if (action === 'verify') {
        const result = await api.verifyTwoFactor(currentCode)
        if (result?.activated === true && !disposed) props.onChanged()
        if (!visible(attempt)) return
        if (result?.activated !== true) throw new Error('启用结果无法确认，请重新加载状态')
        setStatus({ enrolled: true, activated: true })
        setEnrollment(null)
        setNotice('两步验证已启用。请生成并安全保存恢复码。')
      } else if (action === 'disable') {
        const result = await api.disableTwoFactor(currentCode)
        if (result?.disabled === true && !disposed) props.onChanged()
        if (!visible(attempt)) return
        if (result?.disabled !== true) throw new Error('关闭结果无法确认，请重新加载状态')
        setStatus({ enrolled: false, activated: false })
        setEnrollment(null)
        setCodes([])
        setNotice('两步验证已关闭，原恢复码已作废。强制 2FA 工作区的访问权限可能变化。')
      } else {
        setCodes([])
        const result = await api.recoveryCodes(currentCode)
        if (!visible(attempt)) return
        if (!result || result.count !== 8 || !Array.isArray(result.codes) || result.codes.length !== 8
          || !result.codes.every((value) => typeof value === 'string' && value.length > 0 && value.length <= 128)
          || new Set(result.codes).size !== 8) throw new Error('恢复码响应无效')
        setCodes(result.codes)
        setNotice('旧恢复码已作废。以下恢复码仅显示一次，每个只能使用一次；请存入密码管理器。')
      }
      setCode('')
    } catch (reason) {
      if (visible(attempt)) setError(reason instanceof Error ? reason.message : '安全设置操作失败，请重新核对状态')
    } finally { if (visible(attempt)) setBusy(false) }
  }

  return (
    <IrisDialog open={open()} onOpenChange={visibility}>
      <IrisDialogTrigger class="session-trigger">个人安全</IrisDialogTrigger>
      <IrisDialogContent class="security-dialog">
        <IrisDialogTitle>个人安全</IrisDialogTitle>
        <IrisDialogDescription>使用认证器与一次性恢复码保护账户。此处只管理当前登录账户，不将密钥交给第三方二维码服务。</IrisDialogDescription>
        <Show when={error()}><p role="alert" class="feature-error">{error()}</p></Show>
        <Show when={notice()}><p role="status">{notice()}</p></Show>
        <IrisButton size="sm" variant="outline" disabled={busy()} onClick={() => void load()}>重新加载安全状态</IrisButton>
        <Show when={status()}>{(value) => <>
          <p>两步验证：{value().activated ? '已启用' : value().enrolled ? '等待认证器验证' : '未启用'}</p>
          <Show when={!value().activated}>
            <IrisButton size="sm" disabled={busy()} onClick={() => void mutate('enroll')}>
              {value().enrolled ? '重新生成待验证密钥' : '生成认证器密钥'}
            </IrisButton>
          </Show>
          <Show when={enrollment()}>{(secret) => <div class="twofactor-secret">
            <p>手动配置：TOTP / SHA-1 / 6 位 / 30 秒，账户标签 AeroIM。</p>
            <label>认证器密钥<code data-testid="totp-secret">{secret().secret}</code></label>
            <label>配置 URI<textarea readonly aria-label="认证器配置 URI" value={secret().otpauth_uri} rows={3} /></label>
          </div>}</Show>
          <Show when={value().enrolled}>
            <label class="twofactor-code">当前验证码<IrisInput aria-label="认证器验证码" value={code()} maxlength={6}
              inputmode="numeric" autocomplete="one-time-code" onInput={(event) => setCode(event.currentTarget.value)} /></label>
            <div class="feature-actions">
              <Show when={!value().activated}><IrisButton size="sm" disabled={busy()} onClick={() => void mutate('verify')}>验证并启用</IrisButton></Show>
              <Show when={value().activated}><IrisButton size="sm" disabled={busy()} onClick={() => void mutate('codes')}>生成恢复码</IrisButton></Show>
              <IrisButton size="sm" variant="outline" disabled={busy()} onClick={() => void mutate('disable')}>{value().activated ? '关闭两步验证' : '取消待验证配置'}</IrisButton>
            </div>
          </Show>
        </>}</Show>
        <Show when={codes().length > 0}><ul class="recovery-codes"><For each={codes()}>{(value) => <li><code>{value}</code></li>}</For></ul></Show>
        <IrisDialogClose class="session-close">关闭</IrisDialogClose>
      </IrisDialogContent>
    </IrisDialog>
  )
}
