import { setImmediate as nextTurn } from 'node:timers/promises'
import type { Timers } from '../src/ws.ts'

type TimerId = ReturnType<Timers['setTimeout']>

type PendingTimer = {
  callback: () => void
  at: number
  /** The interval of a repeating timer, or null for one that fires once. */
  every: number | null
}

export type ManualTimers = Timers & {
  now: () => number
  /** Runs every timer that is due within the next `ms`, in order. */
  advance: (ms: number) => Promise<void>
}

/** Timers that move only when a test calls `advance`. */
export function manualTimers(): ManualTimers {
  let now = 0
  let lastId = 0
  const pending = new Map<unknown, PendingTimer>()
  const add = (callback: () => void, delay: number, every: number | null) => {
    pending.set(++lastId, { callback, at: now + delay, every })
    return lastId as unknown as TimerId
  }
  const remove = (id: unknown) => pending.delete(id)

  return {
    now: () => now,
    setTimeout: ((callback: () => void, delay: number) =>
      add(callback, delay, null)) as Timers['setTimeout'],
    setInterval: ((callback: () => void, delay: number) =>
      add(callback, delay, delay)) as Timers['setInterval'],
    clearTimeout: remove,
    clearInterval: remove,

    async advance(ms) {
      const end = now + ms
      for (;;) {
        await nextTurn()
        const due = [...pending].filter(([, timer]) => timer.at <= end)
        if (due.length === 0) break
        const [id, timer] = due.reduce((a, b) => (b[1].at < a[1].at ? b : a))
        now = timer.at
        if (timer.every === null) pending.delete(id)
        else timer.at += timer.every
        timer.callback()
      }
      now = end
    },
  }
}
