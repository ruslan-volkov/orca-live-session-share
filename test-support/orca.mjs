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
    posts: [],
    notifications: [],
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

/** The whole plugin on a fake Orca, with a share already live. Stops when the test ends. */
export async function liveShare(t, { screen, createTunnel } = {}) {
  const orca = fakeOrca()
  if (screen) orca.screen = screen
  const timers = manualTimers()
  const plugin = createPlugin(orca, { timers, createTunnel })
  t.after(async () => {
    const stopped = plugin.stop('stopped')
    await timers.advance(1_000)
    await stopped
  })
  const view = await orca.request('share.start', { terminalId: 'term-1', title: 'Fix the bug' })
  return { orca, timers, link: view.link, view }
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
