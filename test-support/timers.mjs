import { setImmediate as nextTurn } from 'node:timers/promises'

/** Timers that move only when a test calls `advance`. */
export function manualTimers() {
  let now = 0
  let lastId = 0
  const pending = new Map()
  const add = (callback, delay, every) => {
    pending.set(++lastId, { callback, at: now + delay, every })
    return lastId
  }
  const remove = (id) => pending.delete(id)

  return {
    now: () => now,
    setTimeout: (callback, delay) => add(callback, delay, null),
    setInterval: (callback, delay) => add(callback, delay, delay),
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
