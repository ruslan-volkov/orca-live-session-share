// @ts-check
import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import { createClipboard } from './clipboard.mjs'
import { createCloudflaredBinary } from './cloudflared-binary.mjs'
import { createCloudflaredTunnel } from './cloudflared-tunnel.mjs'
import { createShareServer, guestIo } from './server.mjs'
import { Share } from './share.mjs'
import { createPollingSource, createTerminalWatch } from './terminal-source.mjs'
import { createLocalTunnel, TunnelError } from './tunnel.mjs'

/** @typedef {import('./cloudflared-binary.mjs').BinaryState} BinaryState */
/** @typedef {import('./cloudflared-binary.mjs').CloudflaredBinary} CloudflaredBinary */
/** @typedef {import('./share.mjs').HostView} HostView */
/** @typedef {import('./share.mjs').Terminal} Terminal */
/** @typedef {import('./tunnel.mjs').Tunnel} Tunnel */

/**
 * What a panel gets. `tunnel` says whether a public link is possible yet, and `installError` why
 * the last install of cloudflared failed.
 * @typedef {HostView & { tunnel: BinaryState, installError: string | null }} PluginView
 */

/**
 * The adapters of one share.
 * @typedef {object} Run
 * @property {ReturnType<typeof createShareServer>} server
 * @property {Tunnel} tunnel
 * @property {import('./terminal-source.mjs').TerminalSource} source
 * @property {{ stop: () => void }} watch
 */

/**
 * @typedef {object} TunnelKind
 * @property {boolean} needsBinary
 * @property {(options: {
 *   binary: CloudflaredBinary,
 *   edge: import('./edge.mjs').Edge | undefined,
 *   log: (message: string) => void,
 *   timers: import('./ws.mjs').Timers,
 * }) => Tunnel} create
 */

const MAX_LINES = 200
const MAX_TITLE_LENGTH = 100
const NOTIFICATION_INTERVAL_MS = 30_000
const GUEST_PAGE = readFileSync(new URL('../guest/index.html', import.meta.url), 'utf8')

const DEFAULT_TUNNEL = 'cloudflared'
/** @type {Record<string, TunnelKind>} `local` is for development. */
const TUNNELS = {
  cloudflared: { needsBinary: true, create: createCloudflaredTunnel },
  local: { needsBinary: false, create: createLocalTunnel },
}

/** @type {Record<Exclude<BinaryState['state'], 'ready'>, string>} */
const NOT_READY = {
  missing: 'Sharing needs cloudflared, which is not installed yet. Install it first.',
  installing: 'cloudflared is still being installed. Try again when it is done.',
  unsupported:
    'Live Session Share cannot open a public link on this computer. It needs macOS or Linux on an x64 or arm64 processor.',
}

/**
 * @param {string} code
 * @param {string} message
 */
const codedError = (code, message) => Object.assign(new Error(message), { code })

/** @param {string} message */
const invalidParams = (message) => codedError('invalid_params', message)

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

/**
 * @param {any} input
 * @param {Record<string, TunnelKind>} tunnels
 */
function parseTunnelKind(input, tunnels) {
  const { tunnel = DEFAULT_TUNNEL } = input
  if (!Object.hasOwn(tunnels, tunnel)) {
    throw invalidParams(`tunnel must be one of ${Object.keys(tunnels).join(', ')}.`)
  }
  return tunnels[tunnel]
}

/** @param {any} input */
function parseGuestId(input) {
  if (typeof input?.id !== 'string') throw invalidParams('id must be a string.')
  return input.id
}

/**
 * @param {{ id: string }[]} terminals
 * @param {string} terminalId
 */
const isListed = (terminals, terminalId) => terminals.some(({ id }) => id === terminalId)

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
      return {
        text: 'Starting share',
        tone: 'accent',
        tooltip: `Opening the public link to "${terminal?.title}". This takes a few seconds, sometimes a few minutes.`,
      }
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
 * Tells the host about guests who start waiting: at once, then at most every 30 s, because anyone
 * with the link can ask to join again and again.
 * @param {any} orca
 * @param {import('./ws.mjs').Timers} timers
 */
function createJoinNotifier(orca, timers) {
  /** @type {Set<string>} The waiting guests the host was told about. */
  let announced = new Set()
  /** @type {ReturnType<typeof setTimeout> | null} */
  let pause = null
  /** @type {HostView} */
  let latest

  /**
   * @param {import('./share.mjs').GuestView[]} waiting
   * @param {string | undefined} terminalTitle
   */
  function show(waiting, terminalTitle) {
    const notification =
      waiting.length === 1
        ? { title: 'A guest asks to join', body: `${waiting[0].name} wants to watch "${terminalTitle}".` }
        : {
            title: 'Guests ask to join',
            body: `${waiting.length} guests are waiting to watch "${terminalTitle}".`,
          }
    orca.host
      .call('notifications.show', notification)
      .catch((/** @type {any} */ error) => orca.log(`notification: ${error.message}`))
  }

  /** @param {HostView} view */
  return function notify(view) {
    latest = view
    const waiting = view.guests.filter((guest) => guest.status === 'pending')
    const ids = waiting.map(({ id }) => id)
    announced = new Set(ids.filter((id) => announced.has(id)))
    if (view.phase === 'idle' && pause) {
      timers.clearTimeout(pause)
      pause = null
    }
    if (pause || announced.size === ids.length) return
    show(waiting, view.terminal?.title)
    announced = new Set(ids)
    pause = timers.setTimeout(() => {
      pause = null
      notify(latest)
    }, NOTIFICATION_INTERVAL_MS)
  }
}

/**
 * @param {any} orca Orca's worker API.
 * @param {object} [options]
 * @param {CloudflaredBinary} [options.binary]
 * @param {import('./clipboard.mjs').Clipboard} [options.clipboard]
 * @param {import('./edge.mjs').Edge} [options.edge]
 * @param {Record<string, TunnelKind>} [options.tunnels]
 * @param {import('./ws.mjs').Timers} [options.timers]
 */
export function createPlugin(
  orca,
  {
    timers = globalThis,
    binary = createCloudflaredBinary({ log: (message) => orca.log(message), timers }),
    clipboard = createClipboard(),
    edge,
    tunnels = TUNNELS,
  } = {},
) {
  const log = (/** @type {string} */ message) => orca.log(message)
  const showStatus = createStatusBar(orca)
  const notifyJoins = createJoinNotifier(orca, timers)
  const share = new Share({ ...guestIo, changed })

  /** @type {Run | null} The current share, or null when none is starting or live. */
  let run = null
  let teardown = Promise.resolve()
  /** Aborted by each stop, so that a start that is still checking opens nothing. */
  let checks = new AbortController()

  /**
   * @param {HostView} view
   * @returns {PluginView}
   */
  const withTunnel = (view) => ({
    ...view,
    tunnel: binary.state,
    installError: binary.installError,
  })

  /** @param {HostView} view */
  const post = (view) => orca.panels.post('share.changed', withTunnel(view))

  /** Its result is posted even when nothing changed, to correct a panel that outlived a worker. */
  const firstCheck = binary.check().then(() => {
    post(share.view)
    binary.onChange(() => post(share.view))
  })

  /** What every panel request returns. */
  async function currentView() {
    await firstCheck
    return withTunnel(share.view)
  }

  /** @param {HostView} view */
  function changed(view) {
    run?.source.setActive(view.guests.some((g) => g.status === 'approved' && g.connections > 0))
    post(view)
    showStatus(view)
    notifyJoins(view)
  }

  /** @param {string} terminalId */
  const readTerminal = (terminalId) =>
    orca.host.call('terminal.read', { terminalId, maxLines: MAX_LINES })

  /**
   * The workspace that lists this terminal, or null when it is not the focused one.
   * @param {string} terminalId
   * @returns {Promise<string | null>}
   */
  async function workspaceOf(terminalId) {
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    return (isListed(context?.terminals ?? [], terminalId) && context.workspaceId) || null
  }

  /**
   * Ends the share when its terminal is closed, watched or not.
   * @param {Terminal} terminal
   * @param {string | null} workspaceId
   */
  function watchTerminal(terminal, workspaceId) {
    if (!workspaceId) {
      log('terminal: not in the focused workspace, so closing it will not end the share')
      return { stop() {} }
    }
    return createTerminalWatch({
      async isOpen() {
        const { terminals, truncated } = await orca.host.call('terminal.list', { workspaceId })
        return truncated || isListed(terminals, terminal.id)
      },
      onClosed: () =>
        stop('terminal-closed', {
          code: 'terminal-closed',
          message: 'The terminal was closed, so the share ended.',
        }),
      timers,
    })
  }

  /**
   * Rejects when a share of this terminal could not work. Resolves with the terminal's workspace.
   * @param {Terminal} terminal
   * @param {TunnelKind} kind
   */
  async function checkStart(terminal, kind) {
    const { state } = await binary.check()
    if (kind.needsBinary && state !== 'ready') throw codedError('tunnel_missing', NOT_READY[state])
    await readTerminal(terminal.id).catch((/** @type {any} */ error) => {
      throw codedError('terminal_unreadable', `Orca cannot read this terminal: ${error.message}`)
    })
    return workspaceOf(terminal.id)
  }

  /**
   * Resolves once the share is starting. A stop during the checks cancels the start.
   * @param {Terminal} terminal
   * @param {TunnelKind} kind
   */
  async function start(terminal, kind) {
    const { signal } = checks
    const workspaceId = await checkStart(terminal, kind)
    if (signal.aborted) return teardown

    const server = createShareServer({ share, page: GUEST_PAGE, timers })
    const tunnel = kind.create({ binary, edge, log, timers })
    const source = createPollingSource({
      terminalId: terminal.id,
      read: readTerminal,
      onFrame: (frame) => share.frame(frame),
      onClosed: ({ message }) => stop('terminal-closed', { code: 'terminal-closed', message }),
      timers,
    })
    share.start(terminal, source.latest)
    run = { server, tunnel, source, watch: watchTerminal(terminal, workspaceId) }
    publish(run)
  }

  /**
   * Brings a starting share to live. Never rejects: a failure ends the share with `lastError`.
   * @param {Run} mine
   */
  async function publish(mine) {
    const { server, tunnel } = mine
    /** @param {any} error */
    const fail = (error) => {
      const code = error instanceof TunnelError ? error.code : 'start-failed'
      if (run === mine) stop('error', { code, message: error.message })
    }
    tunnel.onExit(() => fail(new TunnelError('tunnel-exited')))

    try {
      const origin = await server.listen()
      if (run !== mine) return
      const { publicUrl } = await tunnel.start(origin)
      if (run === mine) share.ready(`${publicUrl}/?k=${server.token}`)
    } catch (error) {
      fail(error)
    }
  }

  /**
   * Ends the current share, if there is one. Guests get their last message before the tunnel goes.
   * @param {import('./share.mjs').EndReason} reason
   * @param {import('./share.mjs').ShareError} [error]
   */
  function stop(reason, error) {
    checks.abort()
    checks = new AbortController()
    if (!run) return teardown
    const { server, tunnel, source, watch } = run
    run = null
    watch.stop()
    source.setActive(false)
    share.stop(reason, error)
    teardown = server
      .close()
      .then(() => tunnel.stop())
      .catch((failure) => orca.log(`teardown: ${failure.message}`))
      .then(() => share.stopped())
    return teardown
  }

  orca.panels.handle('share.view', currentView)
  /**
   * Answers with the share in phase `starting`. The outcome follows in `share.changed` and in
   * `share.view`: `live` with the link, or `idle` with `lastError`. Rejects with `invalid_params`,
   * `conflict`, `tunnel_missing` or `terminal_unreadable` when nothing was started.
   */
  orca.panels.handle('share.start', async (/** @type {unknown} */ input) => {
    await start(parseTerminal(input), parseTunnelKind(input, tunnels))
    return currentView()
  })
  orca.panels.handle('share.stop', async () => {
    await stop('stopped')
    return currentView()
  })
  /**
   * Answers with cloudflared in state `installing`. The outcome follows in `share.changed`: `ready`,
   * or `missing` with `installError`.
   */
  orca.panels.handle('tunnel.install', async () => {
    await firstCheck
    if (binary.state.state === 'unsupported') {
      throw codedError('tunnel_unsupported', NOT_READY.unsupported)
    }
    binary.install().catch(() => {}) // `installError` has the reason.
    return currentView()
  })
  orca.panels.handle('share.copyLink', async () => {
    const { link } = share.view
    if (!link) throw codedError('conflict', 'There is no link to copy.')
    try {
      await clipboard.copy(link)
    } catch (/** @type {any} */ error) {
      orca.log(`clipboard: ${error.message}`)
      throw codedError(
        'copy_unavailable',
        'Could not copy the link. Select it and copy it yourself.',
      )
    }
    return currentView()
  })
  for (const decision of /** @type {const} */ (['approve', 'deny', 'kick'])) {
    orca.panels.handle(`guest.${decision}`, async (/** @type {unknown} */ input) => {
      share.decide(parseGuestId(input), decision)
      return currentView()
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
