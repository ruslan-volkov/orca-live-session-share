import type { TestContext } from 'node:test'
import type {
  HostApi,
  HostMethodFor,
  HostParams,
  HostResult,
  PluginPanelEvents,
  PluginRequestArgs,
  PluginRequestOutput,
  PluginRequests,
} from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import type { BinaryState } from '../src/cloudflared-binary.ts'
import type { PluginView, StartInput, TunnelName } from '../src/protocol.ts'
import { READING_TIME_MS } from '../src/share.ts'
import type { Terminal } from '../src/share.ts'
import { createPlugin } from '../src/worker.ts'
import type { TunnelKind } from '../src/worker.ts'
import { manualTimers } from './timers.ts'

type WorkerMethod = HostMethodFor<'worker'>

/** The host methods that the plugin calls, with the parameters and results Orca gives them. */
type HostAnswers = { [M in WorkerMethod]?: (params: HostParams<M>) => HostResult<M> }

/** The members of Orca's worker API that the plugin uses. */
type UsedApi = Pick<OrcaWorkerApi, 'panels' | 'commands' | 'log'> & {
  readonly host: Pick<HostApi<'worker'>, 'call'>
}

/** What a test sets, reads and calls on the fake. */
type Controls = {
  screen: string[]
  readError: Error | null
  reads: number
  /** The focused workspace. A closed terminal leaves `terminals` and reads as no lines. */
  context: HostResult<'workspace.readContext'>
  listError: Error | null
  listTruncated: boolean
  posts: { event: string; payload: PluginPanelEvents[keyof PluginPanelEvents] }[]
  notifications: HostParams<'notifications.show'>[]
  copied: string[]
  statusBar: HostParams<'statusBar.update'>[]
  logs: string[]
  /** How long the host has read the list, over all presses. The plugin's clock is ahead by it. */
  readForMs: number
  /**
   * What a panel's `plugin.request` does. The host reads the list for long enough before each press
   * in it. A test of a hurried press gives the plugin its own clock.
   */
  request: <K extends keyof PluginRequests>(
    name: K,
    ...args: PluginRequestArgs<K>
  ) => Promise<PluginRequestOutput<K>>
  /** Runs a command of the plugin. */
  command: (id: string) => unknown
}

export type FakeOrca = OrcaWorkerApi & Controls

/** The view of a share that has its link. */
export type LiveView = PluginView & {
  phase: 'live'
  terminal: Terminal
  link: string
  requestedAt: number
  startedAt: number
}

/** A stand-in for the parts of Orca's worker API that the plugin uses. */
export function fakeOrca(): FakeOrca {
  const handlers = new Map<string, (input: never, context: never) => unknown>()
  const commands = new Map<string, () => unknown>()
  const answers: HostAnswers = {
    'terminal.read': () => {
      orca.reads++
      if (orca.readError) throw orca.readError
      return { lines: orca.screen, truncated: false }
    },
    'workspace.readContext': () => orca.context,
    'terminal.list': () => {
      if (orca.listError) throw orca.listError
      return { terminals: orca.context?.terminals ?? [], truncated: orca.listTruncated }
    },
    'notifications.show': (params) => {
      orca.notifications.push(params)
      return { delivered: true }
    },
    'statusBar.update': (params) => {
      orca.statusBar.push(params)
      return { ok: true }
    },
  }
  const orca: UsedApi & Controls = {
    screen: ['$ ready'],
    readError: null,
    reads: 0,
    context: {
      workspaceId: 'workspace-1',
      branch: 'main',
      displayName: 'my-project',
      terminals: [{ id: 'term-1', title: 'Fix the bug' }],
    },
    listError: null,
    listTruncated: false,
    posts: [],
    notifications: [],
    copied: [],
    statusBar: [],
    logs: [],
    readForMs: 0,
    request: (name, ...[input]) => {
      if (/^(guest|suggestion)\./.test(name)) orca.readForMs += READING_TIME_MS
      return handlers.get(name)!(input as never, {} as never) as Promise<
        PluginRequestOutput<typeof name>
      >
    },
    command: (id) => commands.get(id)!(),
    panels: {
      handle: (name: string, handler: (input: never, context: never) => unknown) => {
        handlers.set(name, handler)
        return { dispose: () => handlers.delete(name) }
      },
      post: (event: string, payload: PluginView) => orca.posts.push({ event, payload }),
    },
    commands: {
      register: (id, handler) => {
        // The plugin's commands read neither arguments nor a context.
        commands.set(id, handler as () => unknown)
        return { dispose: () => commands.delete(id) }
      },
    },
    log: (message) => orca.logs.push(message),
    host: {
      async call(method, ...[params]) {
        const answer = answers[method]
        if (!answer) throw new Error(`unexpected host call ${method}`)
        return answer(params as HostParams<typeof method>)
      },
    },
  }
  // `UsedApi` is checked member by member above. The plugin uses no other member of the API.
  return orca as FakeOrca
}

/** A tunnel kind whose guests cannot be placed, unless `countryHeader` names a header. */
export const tunnelKind = (
  create: TunnelKind['create'],
  countryHeader: string | null = null,
): TunnelKind => ({
  needsBinary: false,
  countryHeader,
  create,
})

export const INSTALLED: Extract<BinaryState, { state: 'ready' }> = {
  state: 'ready',
  version: '2026.12.2',
  path: '/nonexistent/cloudflared',
}

type CreateOptions = NonNullable<Parameters<typeof createPlugin>[1]>

export type PluginOptions = Omit<CreateOptions, 'tunnels'> & {
  /** The kinds that the test starts. */
  tunnels?: Partial<Record<TunnelName, TunnelKind>>
  /** Makes the tunnel of the kind `local`, in place of `tunnels`. */
  createTunnel?: TunnelKind['create']
}

/** The plugin on a fake Orca, kept away from the real cache folder, clipboard and ssh. */
export function loadPlugin(
  orca: FakeOrca,
  {
    createTunnel,
    tunnels = createTunnel && { local: tunnelKind(createTunnel) },
    ...options
  }: PluginOptions = {},
) {
  return createPlugin(orca, {
    binary: {
      state: INSTALLED,
      installError: null,
      check: async () => INSTALLED,
      install: async () => {},
      onChange: () => {},
    },
    clipboard: { copy: async (text) => void orca.copied.push(text) },
    ssh: { path: '/nonexistent/ssh', knownHosts: '/nonexistent/known-hosts' },
    // A test names only the kinds that it starts, and `createPlugin` wants all of them.
    tunnels: tunnels as CreateOptions['tunnels'],
    now: () => Date.now() + orca.readForMs,
    ...options,
  })
}

/** The whole plugin on a fake Orca, with a share already live. Stops when the test ends. */
export async function liveShare(
  t: TestContext,
  { screen, ...options }: PluginOptions & { screen?: string[] } = {},
) {
  const orca = fakeOrca()
  if (screen) orca.screen = screen
  const timers = manualTimers()
  const plugin = loadPlugin(orca, { timers, ...options })
  t.after(async () => {
    const stopped = plugin.stop('stopped')
    await timers.advance(1_000)
    await stopped
  })
  const view = (await startShare(orca, {
    terminalId: 'term-1',
    title: 'Fix the bug',
    tunnel: 'local',
  })) as LiveView
  orca.reads = 0
  return { orca, timers, link: view.link, view }
}

/** Starts a share and returns the view of its outcome, `live` or `idle`. */
export async function startShare(orca: FakeOrca, input: StartInput) {
  await orca.request('share.start', input)
  return hostView(orca, ({ phase }) => phase === 'live' || phase === 'idle')
}

/** Polls until the host's view satisfies `condition`, and returns that view. */
export async function hostView<V extends PluginView = PluginView>(
  orca: FakeOrca,
  condition: ((view: PluginView) => view is V) | ((view: PluginView) => boolean),
): Promise<V> {
  for (let i = 0; i < 300; i++) {
    const view = await orca.request('share.view')
    if (condition(view)) return view as V
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`the host view never matched ${condition}`)
}
