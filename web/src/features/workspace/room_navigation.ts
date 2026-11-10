import type { Room } from '../../api'

export const roomGroups = [
  { kind: 'channel', label: '频道', icon: '#' },
  { kind: 'group', label: '群聊', icon: '◉' },
  { kind: 'direct', label: '私聊', icon: '↗' },
  { kind: 'other', label: '其他会话', icon: '◉' },
] as const

export function roomGroup(room: Room): typeof roomGroups[number] {
  return roomGroups.find((group) => group.kind === room.kind) ?? roomGroups[3]
}

export function roomTitle(room: Room): string {
  return room.name?.trim() || `未命名${roomGroup(room).label}`
}

/** Search only the currently authorized room list; never fetch or infer rooms. */
export function matchesRoom(room: Room, query: string): boolean {
  const normalized = (value: string): string => value.normalize('NFKC').toLocaleLowerCase()
  const name = normalized(roomTitle(room))
  return normalized(query).trim().split(/\s+/).every((part) => name.includes(part))
}
