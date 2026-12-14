import { api } from '../../api'
import { request } from '../../core/api/http'
import { checkedMemberPage } from '../collaboration/api'

const RESPONSE_BYTES = 32 * 1024

/** Use the deployed ICE configuration, including relay-only policy. */
export function rtcConfiguration(value: unknown): RTCConfiguration {
  const raw = value as { ice_transport_policy?: unknown; ice_servers?: unknown[] } | null
  const policy = raw?.ice_transport_policy
  if ((policy !== 'all' && policy !== 'relay') || !Array.isArray(raw?.ice_servers) || raw.ice_servers.length > 16) {
    throw new Error('通话网络配置无效')
  }
  const iceServers = raw.ice_servers.map((entry): RTCIceServer => {
    const server = entry as { urls?: string[]; username?: string; credential?: string } | null
    if (!server || !Array.isArray(server.urls) || !server.urls.length || server.urls.length > 32
      || !server.urls.every((url) => typeof url === 'string' && url.length <= 2048 && /^(?:stuns?|turns?):[^\s]+$/i.test(url))
      || (server.username !== undefined && (typeof server.username !== 'string' || server.username.length > 1024))
      || (server.credential !== undefined && (typeof server.credential !== 'string' || server.credential.length > 1024))) {
      throw new Error('通话网络配置无效')
    }
    return { urls: server.urls, username: server.username, credential: server.credential }
  })
  if (policy === 'relay' && !iceServers.some((server) => server.username && server.credential
    && (server.urls as string[]).some((url) => /^turns?:/i.test(url)))) {
    throw new Error('中继通话缺少有效的网络配置')
  }
  return { iceServers, iceTransportPolicy: policy }
}

export async function readDirectCallConfig(signal: AbortSignal): Promise<RTCConfiguration> {
  return rtcConfiguration(await request('GET', '/api/rtc/config', { signal, maxResponseBytes: RESPONSE_BYTES }))
}

export async function readDirectCallPeer(roomId: string, actor: string, signal: AbortSignal): Promise<string | undefined> {
  const page = checkedMemberPage(await api.listRoomMembers(roomId, null, signal), roomId, null)
  if (page.next_after || page.members.length !== 2 || !page.members.some((member) => member.id === actor)) return
  return page.members.find((member) => member.id !== actor)?.id
}
