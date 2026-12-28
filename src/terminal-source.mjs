// @ts-check

/** @typedef {import('./share.mjs').Frame} Frame */
/** @typedef {{ timer?: ReturnType<typeof setTimeout> }} Polling */

/**
 * Where a share's frames come from.
 * @typedef {object} TerminalSource
 * @property {(active: boolean) => void} setActive Reads the terminal only while active.
 * @property {() => Frame | null} latest The current frame, or null while inactive.
 */

const MAX_FAILED_READS = 5

/**
 * A source that reads the whole terminal text on an interval.
 * @param {object} options
 * @param {string} options.terminalId
 * @param {(terminalId: string) => Promise<{ lines: string[] }>} options.read
 * @param {(frame: Frame) => void} options.onFrame Called when the text changed.
 * @param {(error: Error) => void} options.onClosed Called once, when the terminal is unreadable.
 * @param {number} [options.intervalMs]
 * @param {import('./ws.mjs').Timers} [options.timers]
 * @returns {TerminalSource}
 */
export function createPollingSource({
  terminalId,
  read,
  onFrame,
  onClosed,
  intervalMs = 500,
  timers = globalThis,
}) {
  /** @type {Polling | null} */
  let polling = null
  /** @type {Frame | null} */
  let latest = null
  let failedReads = 0

  /** @param {Polling} self A read that outlives its own polling is ignored. */
  async function poll(self) {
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

  /** @param {boolean} active */
  function setActive(active) {
    if (active === (polling !== null)) return
    if (active) {
      polling = {}
      poll(polling)
    } else {
      timers.clearTimeout(polling?.timer)
      polling = null
      latest = null
    }
  }

  return { setActive, latest: () => latest }
}
