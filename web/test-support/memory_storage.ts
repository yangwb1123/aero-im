/** Explicit browser storage fixture: newer Node's global storage may be absent
 * under Vitest/jsdom. Tests must not silently bypass persistence behavior. */
export function createMemoryStorage(): Storage {
  const entries = new Map<string, string>()
  return {
    get length() { return entries.size },
    clear: () => entries.clear(),
    getItem: (key) => entries.get(key) ?? null,
    setItem: (key, value) => { entries.set(key, String(value)) },
    removeItem: (key) => { entries.delete(key) },
    key: (index) => [...entries.keys()][index] ?? null,
  }
}
