import { request } from '../../core/api/http'

export interface TwoFactorStatus { enrolled: boolean; activated: boolean }
export interface TwoFactorEnrollment { secret: string; otpauth_uri: string }
export const settingsApi = {
  twoFactorStatus(): Promise<TwoFactorStatus> { return request('GET', '/api/me/2fa') },
  enrollTwoFactor(): Promise<TwoFactorEnrollment> { return request('POST', '/api/me/2fa/enroll') },
  verifyTwoFactor(code: string): Promise<{ activated: boolean }> {
    return request('POST', '/api/me/2fa/verify', { body: { code: code.trim() } })
  },
  disableTwoFactor(code: string): Promise<{ disabled: boolean }> {
    return request('DELETE', '/api/me/2fa', { body: { code: code.trim() } })
  },
  recoveryCodes(code: string): Promise<{ codes: string[]; count: number }> {
    return request('POST', '/api/me/2fa/recovery-codes', { body: { code: code.trim() } })
  },
}
