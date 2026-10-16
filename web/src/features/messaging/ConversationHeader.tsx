import { Show, type JSX } from 'solid-js'
import { IrisButton } from '@iris-ui-kit/solid'
import type { ApiError, Room } from '../../api'
import { WebhookPanel } from '../governance/WebhookPanel'
import { RoomNotificationPanel } from '../notifications/RoomNotificationPanel'
import { RoomResearchPanel } from '../research/RoomResearchPanel'
import { RoomCollaborationPanel } from '../collaboration/RoomCollaborationPanel'

export function ConversationHeader(props: {
  room: Room; participantId: string; readDisabled: boolean; onRead: () => void
  readNotice: string; readError: string; onLocate: (id: string) => Promise<boolean>
  onAccessLost?: (room: string, error: ApiError) => void
  subscribe: (event: string, callback: (frame: { room_id?: string }) => void) => () => void
}): JSX.Element {
  return <>
    <header class="conversation-header">
      <div><span class="eyebrow">{props.room.kind ?? 'ROOM'}</span>
        <h1>{props.room.name?.trim() || `${props.room.kind ?? 'room'} · ${props.room.id.slice(0, 8)}`}</h1>
        <p>{props.room.topic ?? '与团队实时交流'}</p></div>
      <div class="feature-actions">
        <RoomResearchPanel roomId={props.room.id} onLocate={props.onLocate} />
        <WebhookPanel room={props.room} participantId={props.participantId} onAccessLost={props.onAccessLost} />
        <RoomNotificationPanel room={props.room} participantId={props.participantId} onAccessLost={props.onAccessLost} />
        <RoomCollaborationPanel roomId={props.room.id} participantId={props.participantId} onLocate={props.onLocate} subscribe={props.subscribe} />
        <IrisButton type="button" size="sm" variant="outline" disabled={props.readDisabled} onClick={props.onRead}>标记当前房间已读</IrisButton>
        <span class="room-id">{props.room.id.slice(0, 12)}…</span>
      </div>
    </header>
    <Show when={props.readNotice}><p role="status" class="inline-alert">{props.readNotice}</p></Show>
    <Show when={props.readError}><p class="muted inline-alert">{props.readError}</p></Show>
  </>
}
