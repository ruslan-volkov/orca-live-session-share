import { readFileSync } from 'node:fs'
import { setTimeout as sleep } from 'node:timers/promises'
import type { HostErrorCode, HostParams } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import { createClipboard } from './clipboard.ts'
import type { Clipboard } from './clipboard.ts'
import { createCloudflaredBinary } from './cloudflared-binary.ts'
import type { BinaryState, CloudflaredBinary } from './cloudflared-binary.ts'
import { createCloudflaredTunnel } from './cloudflared-tunnel.ts'
import type { Edge } from './edge.ts'
import { createLinkRace, DEFAULT_TUNNEL, FAST_TUNNEL } from './link-race.ts'
import { createPinggyTunnel, isUsable, SYSTEM_SSH } from './pinggy-tunnel.ts'
import type { Ssh } from './pinggy-tunnel.ts'
import type { PluginView, TunnelName } from './protocol.ts'
import { createShareServer, guestIo } from './server.ts'
import { Share } from './share.ts'
import type { EndReason, GuestView, HostView, ShareError, Terminal } from './share.ts'
import { createPollingSource, createTerminalWatch } from './terminal-source.ts'
import type { TerminalSource } from './terminal-source.ts'
import { createLocalTunnel } from './tunnel.ts'
import type { Tunnel } from './tunnel.ts'
import type { Timers } from './ws.ts'

/** The adapters of one share, from its start until all of them are closed. */
export type Run = {
  server: ReturnType<typeof createShareServer>
  race: ReturnType<typeof createLinkRace>
  source: TerminalSource
  watch: { stop: () => void }
}

export type TunnelKind = {
  needsBinary: boolean
  /** The request header that says where a guest is, or null when a guest could have written it. */
  countryHeader: string | null
  create: (options: {
    binary: CloudflaredBinary
    ssh: Ssh
    edge: Edge | undefined
    log: (message: string) => void
    timers: Timers
  }) => Tunnel
}

type Status = Required<Pick<HostParams<'statusBar.update'>, 'text' | 'tone' | 'tooltip'>>

const MAX_LINES = 200
const MAX_TITLE_LENGTH = 100
/** Orca takes a tooltip of at most 256 characters. The longest title leaves 71 for this name. */
const MAX_WORKSPACE_NAME_LENGTH = 60
const NOTIFICATION_INTERVAL_MS = 30_000
const GUEST_PAGE = readFileSync(new URL('../guest/index.html', import.meta.url), 'utf8')

/**
 * Cloudflare overwrites the header that it gives, and Pinggy passes on what a guest sent. `local` is
 * for development.
 */
const TUNNELS: Record<TunnelName, TunnelKind> = {
  cloudflared: {
    needsBinary: true,
    countryHeader: 'cf-ipcountry',
    create: createCloudflaredTunnel,
  },
  pinggy: { needsBinary: false, countryHeader: null, create: createPinggyTunnel },
  local: { needsBinary: false, countryHeader: null, create: createLocalTunnel },
}

const NOT_READY: Record<Exclude<BinaryState['state'], 'ready'>, string> = {
  missing: 'Sharing needs cloudflared, which is not installed yet. Install it first.',
  installing: 'cloudflared is still being installed. Try again when it is done.',
  unsupported:
    'Live Session Share cannot open a public link on this computer. It needs macOS or Linux on an x64 or arm64 processor.',
}

/** A panel gets the code of a handler's error only when it is one of Orca's own. */
const codedError = (code: HostErrorCode, message: string) =>
  Object.assign(new Error(message), { code })

const invalidParams = (message: string) => codedError('invalid_params', message)

function parseTerminal(input: unknown): Omit<Terminal, 'workspace'> {
  const { terminalId, title = '' } = (input ?? {}) as { terminalId?: unknown; title?: unknown }
  if (typeof terminalId !== 'string' || terminalId === '') {
    throw invalidParams('terminalId must be a non-empty string.')
  }
  if (typeof title !== 'string') throw invalidParams('title must be a string.')
  return { id: terminalId, title: title.trim().slice(0, MAX_TITLE_LENGTH) || 'Terminal' }
}

function parseTunnelName(input: unknown, tunnels: Record<TunnelName, TunnelKind>): TunnelName {
  const { tunnel = DEFAULT_TUNNEL } = input as { tunnel?: PropertyKey }
  if (!Object.hasOwn(tunnels, tunnel)) {
    throw invalidParams(`tunnel must be one of ${Object.keys(tunnels).join(', ')}.`)
  }
  return tunnel as TunnelName
}

function parseId(input: unknown) {
  const { id } = (input ?? {}) as { id?: unknown }
  if (typeof id !== 'string') throw invalidParams('id must be a string.')
  return id
}

const isListed = (terminals: { id: string }[], terminalId: string) =>
  terminals.some(({ id }) => id === terminalId)

const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`

const placeOf = ({ title, workspace }: Terminal) =>
  workspace ? `"${title}" in ${workspace.name}` : `"${title}"`

function statusOf({ phase, terminal, lastError, guests }: HostView): Status {
  const watching = guests.filter((g) => g.status === 'approved' && g.connections > 0).length
  const waiting = guests.filter((g) => g.status === 'pending').length
  const suggested = guests.filter((g) => g.suggestion?.status === 'pending').length
  const place = terminal && placeOf(terminal)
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
        tooltip: `Opening the public link to ${place}. This takes a few seconds, sometimes a few minutes.`,
      }
    case 'stopping':
      return { text: 'Stopping share', tone: 'accent', tooltip: `Sharing ${place}.` }
    case 'live': {
      const text = [`Sharing: ${plural(watching, 'guest')}`]
      const tooltip = [`Sharing ${place}.`]
      if (waiting > 0) {
        text.push(`${waiting} waiting`)
        tooltip.push(`${plural(waiting, 'guest')} waiting for approval.`)
      }
      if (suggested > 0) {
        text.push(plural(suggested, 'suggestion'))
        tooltip.push(`${plural(suggested, 'suggestion')} waiting to be read.`)
      }
      return {
        text: text.join(', '),
        tone: text.length > 1 ? 'warning' : 'success',
        tooltip: tooltip.join(' '),
      }
    }
  }
}

/**
 * Keeps the status bar item equal to the latest view, one update at a time. A refused update is
 * sent again, because an item that wrongly says "Not sharing" hides a running share. The result
 * never rejects: the log gets any other error.
 */
function createStatusBar(orca: OrcaWorkerApi) {
  let next: HostView | null = null
  let updating = false

  return async function show(view: HostView) {
    next = view
    if (updating) return
    updating = true
    while (next) {
      const current = next as HostView
      next = null
      const { text, tone, tooltip } = statusOf(current)
      const item = { id: 'share', text, tone, tooltip: tooltip.slice(0, 256) }
      try {
        await orca.host.call('statusBar.update', item)
      } catch (error: any) {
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

type WaitingKind = {
  idOf: (guest: GuestView) => string | null
  describe: (guests: GuestView[], terminalTitle?: string) => HostParams<'notifications.show'>
}

const JOIN_REQUESTS: WaitingKind = {
  idOf: ({ id, status }) => (status === 'pending' ? id : null),
  describe: (guests, terminalTitle) =>
    guests.length === 1
      ? {
          title: 'A guest asks to join',
          body: `${guests[0].name} wants to watch "${terminalTitle}".`,
        }
      : {
          title: 'Guests ask to join',
          body: `${guests.length} guests are waiting to watch "${terminalTitle}".`,
        },
}

/** The host reads a suggestion's text in the panel, beside the button that copies it. */
const SUGGESTIONS: WaitingKind = {
  idOf: ({ suggestion }) => (suggestion?.status === 'pending' ? suggestion.id : null),
  describe: ([{ name }, ...others], terminalTitle) =>
    others.length === 0
      ? {
          title: 'A guest suggests a prompt',
          body: `${name} suggests a prompt for "${terminalTitle}".`,
        }
      : {
          title: 'Guests suggest prompts',
          body: `${name} and ${plural(others.length, 'other')} suggest prompts for "${terminalTitle}".`,
        },
}

/**
 * Tells the host about what starts to wait for them: at once, then at most every 30 s, because
 * anyone with the link can ask to join again and again, and a guest whose suggestion was copied
 * can send the next one.
 */
function createNotifier(orca: OrcaWorkerApi, timers: Timers, { idOf, describe }: WaitingKind) {
  let announced = new Set<string>()
  let pause: ReturnType<typeof setTimeout> | null = null
  let latest: HostView

  return function notify(view: HostView) {
    latest = view
    const waiting = view.guests.filter((guest) => idOf(guest) !== null)
    const ids = view.guests.flatMap((guest) => idOf(guest) ?? [])
    announced = new Set(ids.filter((id) => announced.has(id)))
    if (view.phase === 'idle' && pause) {
      timers.clearTimeout(pause)
      pause = null
    }
    if (pause || announced.size === ids.length) return
    orca.host
      .call('notifications.show', describe(waiting, view.terminal?.title))
      .catch((error) => orca.log(`notification: ${error.message}`))
    announced = new Set(ids)
    pause = timers.setTimeout(() => {
      pause = null
      notify(latest)
    }, NOTIFICATION_INTERVAL_MS)
  }
}

export function createPlugin(
  orca: OrcaWorkerApi,
  {
    timers = globalThis,
    binary = createCloudflaredBinary({ log: (message) => orca.log(message), timers }),
    clipboard = createClipboard(),
    ssh = SYSTEM_SSH,
    edge,
    tunnels = TUNNELS,
    now = Date.now,
  }: {
    binary?: CloudflaredBinary
    clipboard?: Clipboard
    ssh?: Ssh
    edge?: Edge
    tunnels?: Record<TunnelName, TunnelKind>
    timers?: Timers
    now?: () => number
  } = {},
) {
  const log = (message: string) => orca.log(message)
  const showStatus = createStatusBar(orca)
  const notifyJoins = createNotifier(orca, timers, JOIN_REQUESTS)
  const notifySuggestions = createNotifier(orca, timers, SUGGESTIONS)
  const share = new Share({ ...guestIo, changed }, { now })

  /** The current share, or null when the phase is `idle`. */
  let run: Run | null = null
  let teardown = Promise.resolve()
  /** Aborted by each stop, so that a start that is still checking opens nothing. */
  let checks = new AbortController()

  function withTunnel(view: HostView): PluginView {
    return {
      ...view,
      tunnel: binary.state,
      installError: binary.installError,
      via: run?.race.via ?? null,
      fastLink: run && view.phase === 'starting' ? run.race.fastLink : { state: 'none' },
    }
  }

  const post = (view: HostView) => orca.panels.post('share.changed', withTunnel(view))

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

  /** Rejects with `refusal`, which the panel shows. The log gets the reason and never the text. */
  async function copy(text: string, refusal: string) {
    try {
      await clipboard.copy(text)
    } catch (error: any) {
      log(`clipboard: ${error.message}`)
      throw codedError('action_failed', refusal)
    }
  }

  function changed(view: HostView) {
    run?.source.setActive(view.guests.some((g) => g.status === 'approved' && g.connections > 0))
    post(view)
    void showStatus(view)
    notifyJoins(view)
    notifySuggestions(view)
  }

  const readTerminal = (terminalId: string) =>
    orca.host.call('terminal.read', { terminalId, maxLines: MAX_LINES })

  /** The workspace that lists this terminal, or null when it is not the focused one. */
  async function workspaceOf(terminalId: string): Promise<Terminal['workspace']> {
    const context = await orca.host.call('workspace.readContext').catch(() => null)
    if (!context?.workspaceId || !isListed(context.terminals, terminalId)) return null
    const name = context.displayName.trim().slice(0, MAX_WORKSPACE_NAME_LENGTH)
    return { id: context.workspaceId, name }
  }

  /** Ends the share when its terminal is closed, watched or not. */
  function watchTerminal({ id, workspace }: Terminal) {
    if (!workspace) {
      log('terminal: not in the focused workspace, so closing it will not end the share')
      return { stop() {} }
    }
    return createTerminalWatch({
      async isOpen() {
        const { terminals, truncated } = await orca.host.call('terminal.list', {
          workspaceId: workspace.id,
        })
        return truncated || isListed(terminals, id)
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
   */
  async function checkStart(terminalId: string, kind: TunnelKind) {
    const { state } = await binary.check()
    if (kind.needsBinary && state !== 'ready') throw codedError('action_failed', NOT_READY[state])
    await readTerminal(terminalId).catch((error) => {
      throw codedError('action_failed', `Orca cannot read this terminal: ${error.message}`)
    })
    return workspaceOf(terminalId)
  }

  function createTunnel(via: TunnelName) {
    // Two tunnels can start at the same time, so each line of the log names its own.
    const named = (message: string) => log(`${via} ${message}`)
    return tunnels[via].create({ binary, ssh, edge, log: named, timers })
  }

  /** Resolves once the share is starting. A stop during the checks cancels the start. */
  async function start(target: Omit<Terminal, 'workspace'>, via: TunnelName) {
    const { signal } = checks
    const workspace = await checkStart(target.id, tunnels[via])
    if (signal.aborted) return teardown
    if (run) throw codedError('conflict', `Cannot start a share that is ${share.view.phase}.`)

    const terminal = { ...target, workspace }
    const server = createShareServer({
      share,
      page: GUEST_PAGE,
      countryHeader: () => (run?.race.via ? tunnels[run.race.via].countryHeader : null),
      timers,
    })
    const source = createPollingSource({
      terminalId: terminal.id,
      read: readTerminal,
      onFrame: (frame) => share.frame(frame),
      onClosed: ({ message }) => stop('terminal-closed', { code: 'terminal-closed', message }),
      timers,
    })
    const watch = watchTerminal(terminal)
    const race = createLinkRace({
      origin: server.listen(),
      createTunnel,
      canOpenFastLink: () => isUsable(ssh),
      onReady: (publicUrl) => share.ready(`${publicUrl}/?k=${server.token}`),
      onFailed: (error) => stop('error', error),
      onFastLinkChanged: () => post(share.view),
      timers,
    })
    run = { server, race, source, watch }
    race.open(via)
    share.start(terminal, source.latest)
  }

  /** Opens a Pinggy tunnel next to those that are starting. The server and its token stay. */
  function useFastLink() {
    if (!run || share.view.phase !== 'starting') {
      throw codedError('conflict', 'No share is waiting for its link.')
    }
    if (run.race.fastLink.state === 'opening') {
      throw codedError('conflict', 'Pinggy is already opening the link.')
    }
    if (!isUsable(ssh)) {
      throw codedError(
        'conflict',
        "Pinggy needs this computer's ssh program (/usr/bin/ssh), which cannot be used here. Keep waiting for the Cloudflare link.",
      )
    }
    run.race.open(FAST_TUNNEL)
    post(share.view)
  }

  /**
   * Ends the current share, if there is one. Guests get their last message before the tunnel goes.
   */
  function stop(reason: EndReason, error?: ShareError) {
    checks.abort()
    checks = new AbortController()
    if (!run || share.view.phase === 'stopping') return teardown
    const { server, race, source, watch } = run
    watch.stop()
    source.setActive(false)
    share.stop(reason, error)
    teardown = race
      .stop({ after: server.close() })
      .catch((failure) => log(`teardown: ${failure.message}`))
      .then(() => {
        run = null
        share.stopped()
      })
    return teardown
  }

  orca.panels.handle('share.view', currentView)
  /**
   * Answers with the share in phase `starting`. The outcome follows in `share.changed` and in
   * `share.view`: `live` with the link, or `idle` with `lastError`. When nothing was started, it
   * rejects with `invalid_params`, with `conflict`, or with `action_failed` if cloudflared is not
   * ready or Orca cannot read the terminal.
   */
  orca.panels.handle('share.start', async (input) => {
    await start(parseTerminal(input), parseTunnelName(input, tunnels))
    return currentView()
  })
  /**
   * Answers with the share still in phase `starting` and `fastLink` in state `opening`. The outcome
   * follows as after `share.start`, or `fastLink` becomes `failed` while the share waits on. Then it
   * may be sent again. Rejects with `conflict` when no tunnel was opened.
   */
  orca.panels.handle('share.useFastLink', async () => {
    useFastLink()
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
      throw codedError('action_failed', NOT_READY.unsupported)
    }
    binary.install().catch(() => {}) // `installError` has the reason.
    return currentView()
  })
  orca.panels.handle('share.copyLink', async () => {
    const { link } = share.view
    if (!link) throw codedError('conflict', 'There is no link to copy.')
    await copy(link, 'Could not copy the link. Select it and copy it yourself.')
    return currentView()
  })
  /**
   * Copies the text that the view shows under this id, then answers with the suggestion as
   * `copied`. The text is read before the clipboard is written and the mark goes by id, so a guest
   * who sends a new suggestion meanwhile changes neither. Rejects with `conflict` when no
   * suggestion has the id or the panel's list has just changed, and with `action_failed` when the
   * clipboard fails. Then nothing changed.
   */
  orca.panels.handle('suggestion.copy', async (input) => {
    const id = parseId(input)
    await copy(
      share.textToCopy(id),
      'Could not copy the suggestion. No copy program worked on this computer.',
    )
    share.copied(id)
    return currentView()
  })
  orca.panels.handle('suggestion.dismiss', async (input) => {
    share.dismiss(parseId(input))
    return currentView()
  })
  for (const decision of ['approve', 'deny', 'kick'] as const) {
    orca.panels.handle(`guest.${decision}`, async (input) => {
      share.decide(parseId(input), decision)
      return currentView()
    })
  }
  orca.commands.register('share.status', async () => {
    const { text, tooltip } = statusOf(share.view)
    return [`${text}.`, tooltip, share.view.link].filter(Boolean).join(' ')
  })

  // Orca keeps the item's last text until it restarts, even if the worker died while sharing.
  void showStatus(share.view)
  return { stop }
}

let plugin: ReturnType<typeof createPlugin> | null = null

export default function activate(orca: OrcaWorkerApi) {
  plugin = createPlugin(orca)
}

export async function deactivate() {
  await plugin?.stop('stopped')
}
