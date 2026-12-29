import type { Frame } from './share.ts'
import type { Timers } from './ws.ts'

export type Polling = { timer?: ReturnType<typeof setTimeout> }

/** Where a share's frames come from. */
export type TerminalSource = {
  /** Reads the terminal only while active. */
  setActive: (active: boolean) => void
  /** The current frame, or null while inactive. */
  latest: () => Frame | null
}

const MAX_FAILED_READS = 5
/** One check may miss a terminal that is still there, and a wrong end cuts off every guest. */
const MISSES_BEFORE_CLOSED = 2

/** A source that reads the whole terminal text on an interval. */
export function createPollingSource({
  terminalId,
  read,
  onFrame,
  onClosed,
  intervalMs = 500,
  timers = globalThis,
}: {
  terminalId: string
  read: (terminalId: string) => Promise<{ lines: string[] }>
  /** Called when the text changed. */
  onFrame: (frame: Frame) => void
  /** Called once, when the terminal is unreadable. */
  onClosed: (error: Error) => void
  intervalMs?: number
  timers?: Timers
}): TerminalSource {
  let polling: Polling | null = null
  let latest: Frame | null = null
  let failedReads = 0

  /**
   * Never rejects: a read that fails is counted.
   * @param self A read that outlives its own polling is ignored.
   */
  async function poll(self: Polling) {
    const result = await read(terminalId).then(
      ({ lines }) => ({ lines }),
      (error) => ({ error }),
    )
    if (polling !== self) return

    let delay = intervalMs
    if ('lines' in result) {
      failedReads = 0
      if (latest?.lines.join('\n') !== result.lines.join('\n')) {
        latest = { t: 'screen', lines: result.lines }
        onFrame(latest)
      }
    } else if (result.error.code === 'rate_limited') {
      delay = result.error.retryAfterMs ?? intervalMs
    } else if (++failedReads >= MAX_FAILED_READS) {
      setActive(false)
      onClosed(result.error)
    }
    if (polling === self) self.timer = timers.setTimeout(() => poll(self), delay)
  }

  function setActive(active: boolean) {
    if (active === (polling !== null)) return
    if (active) {
      polling = {}
      void poll(polling)
    } else {
      timers.clearTimeout(polling?.timer)
      polling = null
      latest = null
    }
  }

  return { setActive, latest: () => latest }
}

/**
 * Tells when a terminal is closed. Reading cannot show it: Orca answers a read of a closed terminal
 * with no lines and no error.
 */
export function createTerminalWatch({
  isOpen,
  onClosed,
  intervalMs = 2_000,
  timers = globalThis,
}: {
  isOpen: () => Promise<boolean>
  /** Called once, after two checks in a row found it closed. */
  onClosed: () => void
  intervalMs?: number
  timers?: Timers
}): { stop: () => void } {
  let misses = 0
  let stopped = false
  let timer: ReturnType<typeof setTimeout> | undefined

  async function check() {
    // A check that fails says nothing about the terminal.
    const open = await isOpen().catch(() => true)
    if (stopped) return
    misses = open ? 0 : misses + 1
    if (misses >= MISSES_BEFORE_CLOSED) onClosed()
    else timer = timers.setTimeout(check, intervalMs)
  }

  timer = timers.setTimeout(check, intervalMs)
  return {
    stop() {
      stopped = true
      timers.clearTimeout(timer)
    },
  }
}
