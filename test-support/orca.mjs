import { createPlugin } from '../src/worker.mjs'
import { manualTimers } from './timers.mjs'

/** A stand-in for the parts of Orca's worker API that the plugin uses. */
export function fakeOrca() {
  const handlers = new Map()
  const commands = new Map()
  const orca = {
    screen: ['$ ready'],
    readError: null,
    reads: 0,
    /** The focused workspace. A closed terminal leaves `terminals` and reads as no lines. */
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
    request: (name, input) => handlers.get(name)(input, {}),
    command: (id) => commands.get(id)(),
    panels: {
      handle: (name, handler) => handlers.set(name, handler),
      post: (event, payload) => orca.posts.push({ event, payload }),
    },
    commands: { register: (id, handler) => commands.set(id, handler) },
    log: (message) => orca.logs.push(message),
    host: {
      async call(method, params) {
        if (method === 'terminal.read') {
          orca.reads++
          if (orca.readError) throw orca.readError
          return { lines: orca.screen, truncated: false }
        }
        if (method === 'workspace.readContext') return orca.context
        if (method === 'terminal.list') {
          if (orca.listError) throw orca.listError
          return { terminals: orca.context?.terminals ?? [], truncated: orca.listTruncated }
        }
        if (method === 'notifications.show') {
          orca.notifications.push(params)
          return { delivered: true }
        }
        if (method === 'statusBar.update') {
          orca.statusBar.push(params)
          return { ok: true }
        }
        throw new Error(`unexpected host call ${method}`)
      },
    },
  }
  return orca
}

/** A tunnel kind whose guests cannot be placed, unless `countryHeader` names a header. */
export const tunnelKind = (create, countryHeader = null) => ({
  needsBinary: false,
  countryHeader,
  create,
})

export const INSTALLED = {
  state: 'ready',
  version: '2026.12.2',
  path: '/nonexistent/cloudflared',
}

/** The plugin on a fake Orca, kept away from the real cache folder, clipboard and ssh. */
export function loadPlugin(orca, { createTunnel, ...options } = {}) {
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
    tunnels: createTunnel && { local: tunnelKind(createTunnel) },
    ...options,
  })
}

/** The whole plugin on a fake Orca, with a share already live. Stops when the test ends. */
export async function liveShare(t, { screen, ...options } = {}) {
  const orca = fakeOrca()
  if (screen) orca.screen = screen
  const timers = manualTimers()
  const plugin = loadPlugin(orca, { timers, ...options })
  t.after(async () => {
    const stopped = plugin.stop('stopped')
    await timers.advance(1_000)
    await stopped
  })
  const view = await startShare(orca, {
    terminalId: 'term-1',
    title: 'Fix the bug',
    tunnel: 'local',
  })
  orca.reads = 0
  return { orca, timers, link: view.link, view }
}

/** Starts a share and returns the view of its outcome, `live` or `idle`. */
export async function startShare(orca, input) {
  await orca.request('share.start', input)
  return hostView(orca, ({ phase }) => phase === 'live' || phase === 'idle')
}

/** Polls until the host's view satisfies `condition`, and returns that view. */
export async function hostView(orca, condition) {
  for (let i = 0; i < 300; i++) {
    const view = await orca.request('share.view')
    if (condition(view)) return view
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`the host view never matched ${condition}`)
}
