import { createSignal } from 'solid-js'

/** One owner for the device, peer, and any still unconfirmed leave on this tab. */
export function createCallMediaOwner() {
  const [owner, setOwner] = createSignal<object>()
  return {
    available: () => owner() === undefined,
    acquire: (attempt: object): boolean => {
      if (owner() !== undefined) return false
      setOwner(attempt)
      return true
    },
    release: (attempt: object): void => {
      if (owner() === attempt) setOwner(undefined)
    },
  }
}

export type CallMediaOwner = ReturnType<typeof createCallMediaOwner>
