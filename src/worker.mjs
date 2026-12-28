// @ts-check
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createShareServer, guestIo } from './server.mjs'
import { Share } from './share.mjs'
import { createPollingSource } from './terminal-source.mjs'
import { createLocalTunnel } from './tunnel.mjs'

/** @typedef {import('./share.mjs').HostView} HostView */
/** @typedef {import('./share.mjs').Terminal} Terminal */

const MAX_LINES = 200
const MAX_TITLE_LENGTH = 100
const GUEST_PAGE = readFileSync(new URL('../guest/index.html', import.meta.url), 'utf8')

/** @param {string} message */
function invalidParams(message) {
  return Object.assign(new Error(message), { code: 'invalid_params' })
}

/**
 * @param {any} input
 * @returns {Terminal}
 */
function parseTerminal(input) {
  const { terminalId, title = '' } = input ?? {}
  if (typeof terminalId !== 'string' || terminalId === '') {
    throw invalidParams('terminalId must be a non-empty string.')
  }
  if (typeof title !== 'string') throw invalidParams('title must be a string.')
  return { id: terminalId, title: title.trim().slice(0, MAX_TITLE_LENGTH) || 'Terminal' }
}

/** @param {any} input */
function parseGuestId(input) {
  if (typeof input?.id !== 'string') throw invalidParams('id must be a string.')
  return input.id
}

/**
 * @param {number} count
 * @param {string} noun
 */
const plural = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`

/** @param {HostView} view */
function statusOf({ phase, terminal, lastError, guests }) {
  const watching = guests.filter((g) => g.status === 'approved' && g.connections > 0).length
  const waiting = guests.filter((g) => g.status === 'pending').length
  const sharing = `Sharing "${terminal?.title}"`
  switch (phase) {
    case 'idle':
      return {
        text: 'Not sharing',
        tone: 'neutral',
        tooltip: lastError
          ? `The last share ended: ${lastError.message}`
          : 'No terminal is shared.',
      }
    case 'starting':
      return { text: 'Starting share', tone: 'accent', tooltip: `${sharing}.` }
    case 'stopping':
      return { text: 'Stopping share', tone: 'accent', tooltip: `${sharing}.` }
    case 'live':
      return waiting > 0
        ? {
            text: `Sharing: ${plural(watching, 'guest')}, ${waiting} waiting`,
            tone: 'warning',
            tooltip: `${sharing}. ${plural(waiting, 'guest')} waiting for approval.`,
          }
        : {
            text: `Sharing: ${plural(watching, 'guest')}`,
            tone: 'success',
            tooltip: `${sharing}.`,
          }
  }
}

/**
 * Keeps the status bar item equal to the latest view, one update at a time. A refused update is
 * sent again, because an item that wrongly says "Not sharing" hides a running share.
 * @param {any} orca
 */
function createStatusBar(orca) {
  /** @type {HostView | null} */
  let next = null
  let updating = false

  /** @param {HostView} view */
  return async function show(view) {
    next = view
    if (updating) return
    updating = true
    while (next) {
      const current = /** @type {HostView} */ (next)
      next = null
      const { text, tone, tooltip } = statusOf(current)
      const item = { id: 'share', text, tone, tooltip: tooltip.slice(0, 256) }
      try {
        await orca.host.call('statusBar.update', item)
      } catch (/** @type {any} */ error) {
        if (error.code !== 'rate_limited') {
          orca.log(`status bar: ${error.message}`)
        } else {
          await sleep(error.retryAfterMs ?? 1_000)
          next ??= current
        }
      }
    }
    updating = false
  }
}

/**
 * Shows one notification for each guest who starts waiting.
 * @param {any} orca
 */
function createJoinNotifier(orca) {
  /** @type {Set<string>} */
  let known = new Set()

  /** @param {HostView} view */
  return function notify({ guests, terminal }) {
    const waiting = guests.filter((guest) => guest.status === 'pending')
    for (const { id, name } of waiting) {
      if (known.has(id)) continue
      const body = `${name} wants to watch "${terminal?.title}".`
      orca.host
        .call('notifications.show', { title: 'A guest asks to join', body })
        .catch((/** @type {any} */ error) => orca.log(`notification: ${error.message}`))
    }
    known = new Set(waiting.map((guest) => guest.id))
  }
}

/**
 * @param {any} orca Orca's worker API.
 * @param {object} [options]
 * @param {() => import('./tunnel.mjs').Tunnel} [options.createTunnel]
 * @param {import('./ws.mjs').Timers} [options.timers]
 */
export function createPlugin(orca, { createTunnel = createLocalTunnel, timers = globalThis } = {}) {
  const showStatus = createStatusBar(orca)
  const notifyJoins = createJoinNotifier(orca)
  const share = new Share({ ...guestIo, changed })

  /**
   * The adapters of the current share, or null when none is starting or live.
   * @type {{
   *   server: ReturnType<typeof createShareServer>,
   *   tunnel: import('./tunnel.mjs').Tunnel,
   *   source: import('./terminal-source.mjs').TerminalSource,
   * } | null}
   */
  let run = null
  let teardown = Promise.resolve()

  /** @param {HostView} view */
  function changed(view) {
    run?.source.setActive(view.guests.some((g) => g.status === 'approved' && g.connections > 0))
    orca.panels.post('share.changed', view)
    showStatus(view)
    notifyJoins(view)
  }

  /** @param {Terminal} terminal */
  async function start(terminal) {
    const server = createShareServer({ share, page: GUEST_PAGE, timers })
    const tunnel = createTunnel()
    const source = createPollingSource({
      terminalId: terminal.id,
      read: (terminalId) => orca.host.call('terminal.read', { terminalId, maxLines: MAX_LINES }),
      onFrame: (frame) => share.frame(frame),
      onClosed: ({ message }) => stop('terminal-closed', { code: 'terminal-closed', message }),
      timers,
    })
    share.start(terminal, source.latest)
    const mine = { server, tunnel, source }
    run = mine
    tunnel.onExit(() => {
      if (run === mine) stop('error', { code: 'tunnel-exited', message: 'The tunnel went down.' })
    })

    try {
      const port = await server.listen()
      if (run !== mine) return teardown
      const { publicUrl } = await tunnel.start(port)
      if (run !== mine) return teardown
      share.ready(`${publicUrl}/?k=${server.token}`)
    } catch (/** @type {any} */ error) {
      if (run === mine) stop('error', { code: 'start-failed', message: error.message })
      return teardown
    }
  }

  /**
   * Ends the current share, if there is one. Guests get their last message before the tunnel goes.
   * @param {import('./share.mjs').EndReason} reason
   * @param {import('./share.mjs').ShareError} [error]
   */
  function stop(reason, error) {
    if (!run) return teardown
    const { server, tunnel, source } = run
    run = null
    source.setActive(false)
    share.stop(reason, error)
    teardown = server
      .close()
      .then(() => tunnel.stop())
      .catch((failure) => orca.log(`teardown: ${failure.message}`))
      .then(() => share.stopped())
    return teardown
  }

  orca.panels.handle('share.view', async () => share.view)
  orca.panels.handle('share.start', async (/** @type {unknown} */ input) => {
    await start(parseTerminal(input))
    return share.view
  })
  orca.panels.handle('share.stop', async () => {
    await stop('stopped')
    return share.view
  })
  for (const decision of /** @type {const} */ (['approve', 'deny', 'kick'])) {
    orca.panels.handle(`guest.${decision}`, async (/** @type {unknown} */ input) => {
      share.decide(parseGuestId(input), decision)
      return share.view
    })
  }
  orca.commands.register('share.status', async () => {
    const { text, tooltip } = statusOf(share.view)
    return [`${text}.`, tooltip, share.view.link].filter(Boolean).join(' ')
  })

  // Orca keeps the item's last text until it restarts, even if the worker died while sharing.
  showStatus(share.view)
  return { stop }
}

/** @type {ReturnType<typeof createPlugin> | null} */
let plugin = null

/** @param {any} orca */
export default function activate(orca) {
  plugin = createPlugin(orca)
}

export async function deactivate() {
  await plugin?.stop('stopped')
}
