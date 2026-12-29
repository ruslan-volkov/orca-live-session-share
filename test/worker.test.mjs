import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, test } from 'node:test'
import { createCloudflaredBinary } from '../src/cloudflared-binary.mjs'
import { TunnelError } from '../src/tunnel.mjs'
import activate, { deactivate } from '../src/worker.mjs'
import {
  fakeCloudflared,
  forwardingEdge,
  HOSTNAME,
  OUTPUT,
  temporaryFolder,
  until,
} from '../test-support/cloudflared.mjs'
import { guestId, openGuest } from '../test-support/guests.mjs'
import {
  fakeOrca,
  hostView,
  INSTALLED,
  liveShare,
  loadPlugin,
  startShare,
  tunnelKind,
} from '../test-support/orca.mjs'
import {
  fakeSsh,
  HOST_IDENTITY,
  HOSTNAME as PINGGY_HOSTNAME,
  OUTPUT as SSH_OUTPUT,
} from '../test-support/ssh.mjs'
import { manualTimers } from '../test-support/timers.mjs'

const START = { terminalId: 'term-1', title: 'Fix the bug', tunnel: 'local' }

/** A tunnel whose start, stop and exit the test controls. It is down once `down` resolves. */
function fakeTunnel() {
  const started = Promise.withResolvers()
  const asked = Promise.withResolvers()
  const tunnel = {
    ...started,
    asked: asked.promise,
    stops: 0,
    down: Promise.resolve(),
    exit: () => {},
    api: {
      start: ({ port }) => {
        asked.resolve(port)
        return started.promise
      },
      stop: () => {
        tunnel.stops++
        return tunnel.down
      },
      onExit: (callback) => (tunnel.exit = callback),
    },
  }
  return tunnel
}

test('activate and deactivate: the plugin serves a share, then closes the port', async (t) => {
  const { HOME } = process.env
  process.env.HOME = await temporaryFolder(t)
  t.after(() => Object.assign(process.env, { HOME }))
  const orca = fakeOrca()
  activate(orca)
  assert.equal((await orca.request('share.view')).phase, 'idle')
  const { link, phase } = await startShare(orca, START)
  assert.equal(phase, 'live')
  assert.equal((await fetch(link)).status, 200)
  await deactivate()
  await assert.rejects(fetch(link), (error) => error.cause.code === 'ECONNREFUSED')
  assert.equal((await orca.request('share.view')).phase, 'idle')
  await deactivate()

  assert.equal((await orca.request('share.start', START)).phase, 'starting')
  await deactivate()
  assert.equal((await orca.request('share.view')).phase, 'idle', 'a starting share is stopped too')
})

test('the terminal is read only while an approved guest is connected', async (t) => {
  const { orca, timers, link } = await liveShare(t)
  const guest = await openGuest(link, { id: guestId(1) })
  await guest.next()
  await timers.advance(5_000)
  assert.equal(orca.reads, 0, 'pending')

  await orca.request('guest.approve', { id: guestId(1) })
  await timers.advance(1_000)
  assert.equal(orca.reads, 3, 'approved')

  await guest.leave()
  await hostView(orca, ({ guests }) => guests[0].connections === 0)
  await timers.advance(5_000)
  assert.equal(orca.reads, 3, 'gone')

  await openGuest(link, { id: guestId(1) })
  await hostView(orca, ({ guests }) => guests[0].connections === 1)
  await timers.advance(0)
  assert.equal(orca.reads, 4, 'back')

  await orca.request('share.stop')
  await timers.advance(5_000)
  assert.equal(orca.reads, 4, 'stopped')
})

describe('start', () => {
  test('publishes the terminal and the link', async (t) => {
    const { view } = await liveShare(t)
    assert.equal(view.phase, 'live')
    assert.deepEqual(view.terminal, { id: 'term-1', title: 'Fix the bug' })
    assert.ok(Math.abs(Date.now() - view.startedAt) < 5_000)
    assert.ok(Math.abs(view.startedAt - view.requestedAt) < 5_000)
  })

  test('refuses a second share and keeps the first', async (t) => {
    const { orca, link } = await liveShare(t)
    await assert.rejects(orca.request('share.start', { terminalId: 'term-2', tunnel: 'local' }), {
      code: 'conflict',
    })
    const view = await orca.request('share.view')
    assert.equal(view.link, link)
    assert.equal(view.terminal.id, 'term-1')
  })

  test('refuses bad input', async () => {
    const orca = fakeOrca()
    loadPlugin(orca)
    for (const input of [
      undefined,
      {},
      { terminalId: '' },
      { terminalId: 7 },
      { ...START, title: 1 },
      { ...START, tunnel: 'ngrok' },
      { ...START, tunnel: 'toString' },
      { ...START, tunnel: null },
    ]) {
      await assert.rejects(orca.request('share.start', input), { code: 'invalid_params' })
    }
    await assert.rejects(orca.request('guest.approve', {}), { code: 'invalid_params' })
    assert.equal((await orca.request('share.view')).phase, 'idle')
  })

  test('is refused when the terminal cannot be read, before anything opens', async () => {
    const orca = fakeOrca()
    const createTunnel = () => assert.fail('a tunnel was created')
    loadPlugin(orca, { createTunnel })
    orca.readError = Object.assign(new Error('no such terminal'), { code: 'action_failed' })
    await assert.rejects(orca.request('share.start', START), {
      code: 'terminal_unreadable',
      message: /no such terminal/,
    })
    assert.equal(orca.reads, 1)
    assert.ok(orca.posts.every(({ payload }) => payload.phase === 'idle'))
    assert.equal((await orca.request('share.view')).phase, 'idle')
  })

  test('answers while the tunnel is still pending, and the link follows in share.changed', async () => {
    const orca = fakeOrca()
    const tunnel = fakeTunnel()
    loadPlugin(orca, { createTunnel: () => tunnel.api })
    const view = await orca.request('share.start', START)
    assert.equal(view.phase, 'starting')
    assert.equal(view.link, null)
    assert.deepEqual(view.terminal, { id: 'term-1', title: 'Fix the bug' })
    await assert.rejects(orca.request('share.start', START), { code: 'conflict' })

    tunnel.resolve({ publicUrl: 'http://public.example' })
    await hostView(orca, ({ phase }) => phase === 'live')
    assert.deepEqual(
      orca.posts.map(({ event, payload }) => [event, payload.phase]),
      [
        ['share.changed', 'idle'],
        ['share.changed', 'starting'],
        ['share.changed', 'live'],
      ],
    )
    assert.match(orca.posts.at(-1).payload.link, /^http:\/\/public\.example\/\?k=[0-9a-f]{48}$/)
    await orca.request('share.stop')
  })

  test('a tunnel that cannot start leaves the share idle with the error', async () => {
    const orca = fakeOrca()
    const tunnel = fakeTunnel()
    loadPlugin(orca, { createTunnel: () => tunnel.api })
    assert.equal((await orca.request('share.start', START)).phase, 'starting')
    const port = await tunnel.asked
    tunnel.reject(new Error('no network'))
    await hostView(orca, ({ phase }) => phase === 'idle')
    const { event, payload } = orca.posts.at(-1)
    assert.equal(event, 'share.changed')
    assert.equal(payload.phase, 'idle')
    assert.deepEqual(payload.lastError, { code: 'start-failed', message: 'no network' })
    assert.equal(tunnel.stops, 1)
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`))
  })

  test('stop while starting wins, even if the tunnel comes up during the next share', async () => {
    const orca = fakeOrca()
    const tunnels = [fakeTunnel(), fakeTunnel()]
    let created = 0
    loadPlugin(orca, { createTunnel: () => tunnels[created++].api })
    await orca.request('share.start', START)
    await tunnels[0].asked
    const stopped = await orca.request('share.stop')
    assert.equal(stopped.phase, 'idle')
    assert.equal(stopped.lastError, null)
    assert.equal(tunnels[0].stops, 1)

    await orca.request('share.start', { terminalId: 'term-2', tunnel: 'local' })
    await tunnels[1].asked
    tunnels[0].resolve({ publicUrl: 'http://first.example' })
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal((await orca.request('share.view')).phase, 'starting')

    tunnels[1].resolve({ publicUrl: 'http://second.example' })
    const { link } = await hostView(orca, ({ phase }) => phase === 'live')
    assert.match(link, /^http:\/\/second\.example\/\?k=[0-9a-f]{48}$/)
    await orca.request('share.stop')
  })

  test('stop in the same turn as start opens nothing', async () => {
    const orca = fakeOrca()
    const tunnel = fakeTunnel()
    let asked = false
    tunnel.asked.then(() => (asked = true))
    loadPlugin(orca, { createTunnel: () => tunnel.api })
    const starting = orca.request('share.start', START)
    const stopping = orca.request('share.stop')
    assert.equal((await starting).phase, 'idle')
    assert.equal((await stopping).phase, 'idle')
    assert.equal(asked, false)
  })
})

describe('a share that breaks', () => {
  test('ends with the error when the tunnel goes down', async (t) => {
    const tunnel = fakeTunnel()
    tunnel.asked.then((port) => tunnel.resolve({ publicUrl: `http://127.0.0.1:${port}` }))
    const { orca, link } = await liveShare(t, { createTunnel: () => tunnel.api })
    const guest = await openGuest(link, { id: guestId(1) })
    await guest.next()
    const error = { code: 'tunnel-exited', message: 'The link closed. Share again.' }
    tunnel.exit(new TunnelError(error.code, error.message))
    assert.deepEqual(await guest.next(), { t: 'ended', reason: 'error' })
    const view = await hostView(orca, ({ phase }) => phase === 'idle')
    assert.deepEqual(view.lastError, error)
    tunnel.exit(new TunnelError(error.code, error.message))
    assert.equal((await orca.request('share.view')).phase, 'idle')
  })

  test('ends with terminal-closed after 5 failed reads', async (t) => {
    const { orca, link, timers } = await liveShare(t)
    const guest = await openGuest(link, { id: guestId(1) })
    await guest.next()
    orca.readError = Object.assign(new Error('no such terminal'), { code: 'action_failed' })
    await orca.request('guest.approve', { id: guestId(1) })
    assert.equal((await guest.next()).t, 'approved')
    await timers.advance(1_500)
    assert.equal((await orca.request('share.view')).phase, 'live')
    await timers.advance(500)
    assert.deepEqual(await guest.next(), { t: 'ended', reason: 'terminal-closed' })
    const view = await hostView(orca, ({ phase }) => phase === 'idle')
    assert.deepEqual(view.lastError, { code: 'terminal-closed', message: 'no such terminal' })
    assert.equal(orca.reads, 5)
  })

  describe('when its terminal is closed', () => {
    const CLOSED = {
      code: 'terminal-closed',
      message: 'The terminal was closed, so the share ended.',
    }
    /** Orca drops a closed terminal from its workspace and reads it as no lines, with no error. */
    const close = (orca) => {
      orca.context = { ...orca.context, terminals: [] }
      orca.screen = []
    }

    test('ends with terminal-closed, even with nobody watching', async (t) => {
      const { orca, timers } = await liveShare(t)
      close(orca)
      await timers.advance(2_000)
      assert.equal((await orca.request('share.view')).phase, 'live', 'one check is not enough')
      await timers.advance(2_000)
      const view = await hostView(orca, ({ phase }) => phase === 'idle')
      assert.deepEqual(view.lastError, CLOSED)
      assert.equal(orca.reads, 0, 'the terminal was never read')
    })

    test('tells a guest who is watching', async (t) => {
      const { orca, link, timers } = await liveShare(t)
      const guest = await openGuest(link, { id: guestId(1) })
      await guest.next()
      await orca.request('guest.approve', { id: guestId(1) })
      assert.equal((await guest.next()).t, 'approved')
      close(orca)
      await timers.advance(4_000)
      let message = await guest.next()
      while (message.t === 'screen') message = await guest.next()
      assert.deepEqual(message, { t: 'ended', reason: 'terminal-closed' })
    })

    test('keeps a share whose terminal is missing from one check at a time', async (t) => {
      const { orca, timers } = await liveShare(t)
      const { context } = orca
      for (let round = 0; round < 3; round++) {
        close(orca)
        await timers.advance(2_000)
        orca.context = context
        await timers.advance(2_000)
      }
      assert.equal((await orca.request('share.view')).phase, 'live')
    })

    test('keeps a share while Orca cannot list the terminals', async (t) => {
      const { orca, timers } = await liveShare(t)
      close(orca)
      orca.listError = Object.assign(new Error('busy'), { code: 'unavailable' })
      await timers.advance(10_000)
      assert.equal((await orca.request('share.view')).phase, 'live')
      orca.listError = null
      await timers.advance(4_000)
      assert.deepEqual((await hostView(orca, ({ phase }) => phase === 'idle')).lastError, CLOSED)
    })

    test('keeps a share while Orca lists only some of the terminals', async (t) => {
      const { orca, timers } = await liveShare(t)
      close(orca)
      orca.listTruncated = true
      await timers.advance(10_000)
      assert.equal((await orca.request('share.view')).phase, 'live')
    })

    for (const [where, context] of [
      ['another workspace', { workspaceId: 'workspace-2', terminals: [{ id: 'term-9' }] }],
      ['no workspace', null],
    ]) {
      test(`does not watch a terminal while ${where} is focused`, async (t) => {
        const orca = fakeOrca()
        orca.context = context
        const timers = manualTimers()
        const plugin = loadPlugin(orca, { timers })
        t.after(async () => {
          const stopped = plugin.stop('stopped')
          await timers.advance(1_000)
          await stopped
        })
        assert.equal((await startShare(orca, START)).phase, 'live')
        await timers.advance(10_000)
        assert.equal((await orca.request('share.view')).phase, 'live')
      })
    }

    test('stops watching when the share stops', async (t) => {
      const { orca, timers } = await liveShare(t)
      await orca.request('share.stop')
      close(orca)
      assert.equal((await startShare(orca, { ...START, terminalId: 'term-2' })).phase, 'live')
      await timers.advance(10_000)
      assert.equal((await orca.request('share.view')).phase, 'live', 'the old watch is gone')
    })
  })
})

describe('the link', () => {
  test('is copied to the clipboard on request', async (t) => {
    const { orca, link, view } = await liveShare(t)
    assert.deepEqual(orca.copied, [])
    assert.deepEqual(await orca.request('share.copyLink'), view)
    assert.deepEqual(orca.copied, [link])
  })

  test('is not copied while there is none', async () => {
    const orca = fakeOrca()
    loadPlugin(orca, { createTunnel: () => fakeTunnel().api })
    const refused = () => assert.rejects(orca.request('share.copyLink'), { code: 'conflict' })
    await refused()
    await orca.request('share.start', START)
    await refused()
    await orca.request('share.stop')
    await refused()
    assert.deepEqual(orca.copied, [])
  })

  test('is still shown when no copy program works, and its token reaches no log', async (t) => {
    const clipboard = { copy: () => Promise.reject(new Error('spawn xsel ENOENT')) }
    const { orca, link } = await liveShare(t, { clipboard })
    await assert.rejects(orca.request('share.copyLink'), {
      code: 'copy_unavailable',
      message: 'Could not copy the link. Select it and copy it yourself.',
    })
    assert.equal((await orca.request('share.view')).link, link)
    assert.match(orca.logs.join('\n'), /clipboard: spawn xsel ENOENT/)
    assert.ok(!orca.logs.join('\n').includes(new URL(link).searchParams.get('k')))
  })
})

describe('the host is told', () => {
  test('through panel posts, with the same view a request returns', async (t) => {
    const { orca, link } = await liveShare(t)
    await (await openGuest(link, { id: guestId(1), name: 'Ana' })).next()
    const view = await orca.request('share.view')
    assert.deepEqual(orca.posts.at(-1), { event: 'share.changed', payload: view })
    assert.deepEqual(structuredClone(view), JSON.parse(JSON.stringify(view)))
  })

  test('through the status bar item', async (t) => {
    const { orca, link } = await liveShare(t)
    const shows = (text) =>
      hostView(orca, () => orca.statusBar.at(-1)?.text === text).then(() => orca.statusBar.at(-1))
    assert.equal((await shows('Sharing: 0 guests')).tone, 'success')
    await openGuest(link, { id: guestId(1) })
    assert.equal((await shows('Sharing: 0 guests, 1 waiting')).tone, 'warning')
    await orca.request('guest.approve', { id: guestId(1) })
    await shows('Sharing: 1 guest')
    assert.equal(
      await orca.command('share.status'),
      `Sharing: 1 guest. Sharing "Fix the bug". ${link}`,
    )
    await orca.request('share.stop')
    const token = new URL(link).searchParams.get('k')
    assert.ok(!JSON.stringify(orca.statusBar).includes(token), 'hovering never shows the token')
    await shows('Not sharing')
    assert.equal(await orca.command('share.status'), 'Not sharing. No terminal is shared.')
  })

  test('that a link can take minutes, also when the terminal has the longest title', async () => {
    const orca = fakeOrca()
    loadPlugin(orca, { createTunnel: () => fakeTunnel().api })
    await orca.request('share.start', { ...START, title: 'x'.repeat(500) })
    await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Starting share')
    const { tooltip } = orca.statusBar.at(-1)
    assert.match(tooltip, /public link.*a few seconds, sometimes a few minutes\.$/)
    assert.ok(tooltip.length <= 256)
    await orca.request('share.stop')
  })

  test('the status bar is corrected at activation, in case the last worker died sharing', async () => {
    const orca = fakeOrca()
    loadPlugin(orca)
    assert.equal(orca.statusBar.at(-1)?.text, 'Not sharing')
  })

  test('the status bar catches up after a rate limit', async () => {
    const orca = fakeOrca()
    const call = orca.host.call
    let refusals = 2
    orca.host.call = async (method, params) => {
      if (method === 'statusBar.update' && refusals-- > 0) {
        throw Object.assign(new Error('slow down'), { code: 'rate_limited', retryAfterMs: 5 })
      }
      return call(method, params)
    }
    loadPlugin(orca)
    await startShare(orca, START)
    await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Sharing: 0 guests')
    await orca.request('share.stop')
    await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Not sharing')
  })

  describe('with a notification when guests ask to join', () => {
    const ask = async (link, n, name) => {
      const guest = await openGuest(link, { id: guestId(n), name })
      await guest.next()
      return guest
    }
    const bodies = (orca) => orca.notifications.map(({ body }) => body)
    const gone = (orca) => hostView(orca, ({ guests }) => guests.length === 0)

    test('at once for the first, then one for all who came in the next 30 s', async (t) => {
      const { orca, link, timers } = await liveShare(t)
      await ask(link, 1, 'Ana')
      const expected = ['Ana wants to watch "Fix the bug".']
      assert.deepEqual(bodies(orca), expected)
      await ask(link, 2, 'Bo')
      await ask(link, 3, 'Cy')
      await timers.advance(29_999)
      assert.deepEqual(bodies(orca), expected)
      await timers.advance(1)
      expected.push('3 guests are waiting to watch "Fix the bug".')
      assert.deepEqual(bodies(orca), expected)
      await ask(link, 4, 'Di')
      await timers.advance(29_999)
      assert.deepEqual(bodies(orca), expected)
      await timers.advance(1)
      expected.push('4 guests are waiting to watch "Fix the bug".')
      assert.deepEqual(bodies(orca), expected)
    })

    test('at most every 30 s for one person who asks again and again', async (t) => {
      const { orca, link, timers } = await liveShare(t)
      for (let n = 1; n <= 12; n++) {
        const guest = await ask(link, n, 'Mallory')
        await guest.leave()
        await gone(orca)
        await timers.advance(5_000)
      }
      assert.equal(orca.notifications.length, 2)
    })

    test('and nothing more once the host has answered', async (t) => {
      const { orca, link, timers } = await liveShare(t)
      await ask(link, 1, 'Ana')
      await ask(link, 2, 'Bo')
      await orca.request('guest.approve', { id: guestId(2) })
      await timers.advance(40_000)
      assert.equal(orca.notifications.length, 1)
    })

    test('at once again in the next share', async (t) => {
      const { orca, link } = await liveShare(t)
      await ask(link, 1, 'Ana')
      await orca.request('share.stop')
      const next = await startShare(orca, START)
      await ask(next.link, 1, 'Ana')
      assert.equal(orca.notifications.length, 2)
    })
  })
})

describe('the public link', () => {
  /** The plugin with nothing installed yet. Its download is a fake cloudflared. */
  async function setUp(t, executable) {
    const cloudflared = await fakeCloudflared(t, executable)
    const network = { fetch: async () => new Response(content) }
    const content = Buffer.from(`#!/bin/sh\nexec '${cloudflared.path}' "$@"\n`)
    const edge = forwardingEdge(cloudflared)
    const options = {
      folder: await temporaryFolder(t),
      platform: 'test',
      releases: {
        test: {
          file: 'cloudflared-test',
          packed: 'none',
          sha256: createHash('sha256').update(content).digest('hex'),
          downloadBytes: content.length,
        },
      },
      fetch: () => network.fetch(),
    }
    /** Starts the worker. A second call is a restart: nothing in memory survives. */
    function boot() {
      const orca = fakeOrca()
      const binary = createCloudflaredBinary({ ...options, log: orca.log })
      const plugin = loadPlugin(orca, { binary, edge })
      t.after(() => plugin.stop('stopped'))
      return orca
    }
    return { orca: boot(), boot, cloudflared, edge, network }
  }

  async function install(orca) {
    await orca.request('tunnel.install')
    await hostView(orca, ({ tunnel }) => tunnel.state !== 'installing')
  }

  const installs = (orca) =>
    orca.posts.map(({ event, payload }) => [event, payload.tunnel.state, payload.installError])

  const { tunnel: _local, ...PUBLIC_START } = START

  test('needs cloudflared, which only tunnel.install downloads', async (t) => {
    const { orca, cloudflared } = await setUp(t)
    await assert.rejects(orca.request('share.start', PUBLIC_START), {
      code: 'tunnel_missing',
      message: /Install it first/,
    })
    const before = await orca.request('share.view')
    assert.equal(before.phase, 'idle')
    assert.equal(before.lastError, null)
    assert.equal(before.tunnel.state, 'missing')
    assert.equal(orca.reads, 0)
    assert.equal(cloudflared.wasStarted(), false)

    await install(orca)
    assert.ok(orca.posts.every(({ payload }) => payload.phase === 'idle'))
    assert.deepEqual(installs(orca), [
      ['share.changed', 'missing', null],
      ['share.changed', 'installing', null],
      ['share.changed', 'ready', null],
    ])
  })

  test('install answers while the download runs, and its failure follows in the view', async (t) => {
    const { orca, network } = await setUp(t)
    const { fetch } = network
    const response = Promise.withResolvers()
    network.fetch = async () => {
      await response.promise
      throw new Error('no network')
    }
    const answer = await orca.request('tunnel.install')
    assert.equal(answer.tunnel.state, 'installing')
    assert.equal(answer.installError, null)

    response.resolve()
    const failed = await hostView(orca, ({ tunnel }) => tunnel.state === 'missing')
    assert.match(failed.installError, /no network.*try again/)
    network.fetch = fetch
    await install(orca)
    assert.deepEqual(installs(orca), [
      ['share.changed', 'missing', null],
      ['share.changed', 'installing', null],
      ['share.changed', 'missing', failed.installError],
      ['share.changed', 'installing', null],
      ['share.changed', 'ready', null],
    ])
  })

  test('install is refused at once where cloudflared does not run', async () => {
    const orca = fakeOrca()
    const options = { platform: 'win32-x64', folder: '/nonexistent', log: orca.log }
    loadPlugin(orca, { binary: createCloudflaredBinary(options) })
    await assert.rejects(orca.request('tunnel.install'), { code: 'tunnel_unsupported' })
    assert.equal((await orca.request('share.view')).tunnel.state, 'unsupported')
  })

  test('shows a guest the terminal, and its token reaches no log', async (t) => {
    const { orca, cloudflared } = await setUp(t)
    await install(orca)
    const view = await startShare(orca, PUBLIC_START)
    assert.equal(view.phase, 'live')
    assert.equal(view.tunnel.state, 'ready')
    const { origin, pathname, searchParams, search } = new URL(view.link)
    assert.equal(origin + pathname, `https://${HOSTNAME}/`)

    const guest = await openGuest(`${cloudflared.origin()}/${search}`, { id: guestId(1) })
    assert.deepEqual(await guest.next(), { t: 'pending' })
    await orca.request('guest.approve', { id: guestId(1) })
    assert.equal((await guest.next()).t, 'approved')
    assert.deepEqual(await guest.next(), { t: 'screen', lines: ['$ ready'] })

    await orca.request('share.stop')
    assert.deepEqual(await guest.next(), { t: 'ended', reason: 'stopped' })
    assert.equal(cloudflared.isRunning(), false)
    assert.ok(orca.logs.length > 0)
    assert.ok(!orca.logs.join('\n').includes(searchParams.get('k')))
  })

  test('is not shown when it leads to another server', async (t) => {
    const { orca, cloudflared, edge } = await setUp(t)
    await install(orca)
    edge.respond = () => ({ status: 200, headers: {} })
    const view = await startShare(orca, PUBLIC_START)
    assert.equal(view.phase, 'idle')
    assert.equal(view.lastError.code, 'tunnel-wrong-origin')
    assert.ok(orca.posts.every(({ payload }) => payload.link === null))
    assert.equal(cloudflared.isRunning(), false)
  })

  test('tells the host what to do when Cloudflare refuses', async (t) => {
    const output = OUTPUT.requesting + OUTPUT.refused
    const { orca } = await setUp(t, { output, then: 'exit 1' })
    await install(orca)
    const { phase, lastError } = await startShare(orca, PUBLIC_START)
    assert.equal(phase, 'idle')
    assert.deepEqual(lastError, {
      code: 'tunnel-rate-limited',
      message: 'Cloudflare refused a new tunnel. Wait a few minutes and try again.',
    })
  })

  test('is known to be possible from the first view after a restart', async (t) => {
    const { orca, boot } = await setUp(t)
    await install(orca)
    assert.equal((await boot().request('share.view')).tunnel.state, 'ready')
  })

  test('a restarted worker posts its view once, for a panel that stayed open', async (t) => {
    const { orca, boot } = await setUp(t)
    await install(orca)
    const { posts, request } = boot()
    const view = await request('share.view')
    assert.equal(view.tunnel.state, 'ready')
    assert.deepEqual(posts, [{ event: 'share.changed', payload: view }])
  })
})

describe('the fast link', () => {
  const { tunnel: _local, ...PUBLIC_START } = START
  const useFastLink = (orca) => orca.request('share.useFastLink')
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))

  /** A share that waits for its link, with tunnels the test controls. No ssh is ever run. */
  async function waiting(t, { ssh = { path: process.execPath, knownHosts: '/keys' }, ...start } = {}) {
    const orca = fakeOrca()
    const timers = manualTimers()
    const [cloudflared, pinggy, local] = [fakeTunnel(), fakeTunnel(), fakeTunnel()]
    const byName = { cloudflared, pinggy, local }
    const tunnels = Object.fromEntries(
      Object.entries(byName).map(([name, tunnel]) => [name, tunnelKind(() => tunnel.api)]),
    )
    const plugin = loadPlugin(orca, { timers, ssh, tunnels })
    t.after(() => plugin.stop('stopped'))
    const scene = { orca, timers, ...byName }
    scene.start = async () => {
      const view = await orca.request('share.start', { ...PUBLIC_START, ...start })
      return { view, port: await byName[start.tunnel ?? 'cloudflared'].asked }
    }
    Object.assign(scene, await scene.start())
    scene.view = () => orca.request('share.view')
    return scene
  }

  describe('is offered', () => {
    test('once Cloudflare took 15 s, with a post, and until there is a link', async (t) => {
      const { orca, timers, view, cloudflared } = await waiting(t)
      await timers.advance(14_999)
      assert.equal((await view()).fastLinkOffered, false)
      const { length } = orca.posts
      await timers.advance(1)
      assert.equal(orca.posts.length, length + 1)
      assert.deepEqual(orca.posts.at(-1), { event: 'share.changed', payload: await view() })
      assert.equal(orca.posts.at(-1).payload.fastLinkOffered, true)

      cloudflared.resolve({ publicUrl: 'http://slow.example' })
      const live = await hostView(orca, ({ phase }) => phase === 'live')
      assert.equal(live.fastLinkOffered, false)
      assert.equal(live.via, 'cloudflared')
    })

    test('again only 15 s after the next share started', async (t) => {
      const { orca, timers, view, start } = await waiting(t)
      await timers.advance(10_000)
      await orca.request('share.stop')
      await start()
      await timers.advance(14_999)
      assert.equal((await view()).fastLinkOffered, false)
      await timers.advance(1)
      assert.equal((await view()).fastLinkOffered, true)
    })

    for (const [title, options] of [
      ['to a share that already uses Pinggy', { tunnel: 'pinggy' }],
      ['to a share on this computer', { tunnel: 'local' }],
      ['without ssh', { ssh: { path: '/nonexistent/ssh', knownHosts: '/keys' } }],
    ]) {
      test(`never ${title}`, async (t) => {
        const { orca, timers, view } = await waiting(t, options)
        const { length } = orca.posts
        await timers.advance(60_000)
        assert.equal((await view()).fastLinkOffered, false)
        assert.equal(orca.posts.length, length)
      })
    }

    test('never to a share that is live before', async (t) => {
      const { orca, timers, view, cloudflared } = await waiting(t)
      cloudflared.resolve({ publicUrl: 'http://quick.example' })
      await hostView(orca, ({ phase }) => phase === 'live')
      const { length } = orca.posts
      await timers.advance(60_000)
      assert.equal((await view()).fastLinkOffered, false)
      assert.equal(orca.posts.length, length)
    })
  })

  test('replaces the tunnel, and keeps the server and its token', async (t) => {
    const { orca, timers, port, cloudflared, pinggy } = await waiting(t)
    await timers.advance(15_000)
    const answer = await useFastLink(orca)
    assert.equal(answer.phase, 'starting')
    assert.equal(answer.via, 'pinggy')
    assert.equal(answer.fastLinkOffered, false)
    assert.equal(cloudflared.stops, 1)
    assert.equal(await pinggy.asked, port)

    pinggy.resolve({ publicUrl: 'https://fast.example' })
    const { link } = await hostView(orca, ({ phase }) => phase === 'live')
    const { origin, search } = new URL(link)
    assert.equal(origin, 'https://fast.example')
    assert.equal((await fetch(`http://127.0.0.1:${port}/${search}`)).status, 200)
    await orca.request('share.stop')
    assert.deepEqual(
      orca.posts.map(({ payload }) => [payload.phase, payload.via, payload.fastLinkOffered]),
      [
        ['idle', null, false],
        ['starting', 'cloudflared', false],
        ['starting', 'cloudflared', true],
        ['starting', 'pinggy', false],
        ['live', 'pinggy', false],
        ['stopping', 'pinggy', false],
        ['idle', null, false],
      ],
    )
  })

  test('can be asked for before it is offered', async (t) => {
    const { orca, pinggy } = await waiting(t)
    assert.equal((await useFastLink(orca)).via, 'pinggy')
    await pinggy.asked
  })

  describe('is refused, and changes nothing,', () => {
    const refused = async (scene, message) => {
      const before = await scene.view()
      await assert.rejects(useFastLink(scene.orca), { code: 'conflict', message })
      assert.deepEqual(await scene.view(), before)
    }

    test('without a share, and while one stops', async (t) => {
      const scene = await waiting(t)
      const down = Promise.withResolvers()
      scene.cloudflared.down = down.promise
      const stopping = scene.orca.request('share.stop')
      await refused(scene, 'No share is waiting for its link.')
      down.resolve()
      await stopping
      await refused(scene, 'No share is waiting for its link.')
      assert.equal(scene.pinggy.stops, 0)
    })

    test('once there is a link', async (t) => {
      const scene = await waiting(t)
      scene.cloudflared.resolve({ publicUrl: 'http://slow.example' })
      await hostView(scene.orca, ({ phase }) => phase === 'live')
      await refused(scene, 'No share is waiting for its link.')
      assert.equal(scene.cloudflared.stops, 0)
    })

    test('when Pinggy is already in use', async (t) => {
      const scene = await waiting(t)
      await useFastLink(scene.orca)
      await refused(scene, 'Pinggy is already opening the link.')
      assert.equal(scene.pinggy.stops, 0)
    })

    test('without ssh', async (t) => {
      const scene = await waiting(t, { ssh: { path: '/nonexistent/ssh', knownHosts: '/keys' } })
      await refused(scene, /\/usr\/bin\/ssh.*Keep waiting for the Cloudflare link\.$/)
      assert.equal(scene.cloudflared.stops, 0)
    })
  })

  const DOWN = new TunnelError('tunnel-exited', 'cloudflared stopped.')
  for (const [title, act] of [
    ['comes up late', (tunnel) => tunnel.resolve({ publicUrl: 'http://slow.example' })],
    ['fails late', (tunnel) => tunnel.reject(DOWN)],
    ['exits late', (tunnel) => tunnel.exit(DOWN)],
  ]) {
    test(`a replaced tunnel that ${title} changes nothing`, async (t) => {
      const { orca, view, cloudflared, pinggy } = await waiting(t)
      const starting = await useFastLink(orca)
      const { length } = orca.posts
      act(cloudflared)
      await settle()
      assert.deepEqual(await view(), starting)

      pinggy.resolve({ publicUrl: 'https://fast.example' })
      const live = await hostView(orca, ({ phase }) => phase === 'live')
      assert.match(live.link, /^https:\/\/fast\.example\//)
      cloudflared.exit(DOWN)
      await settle()
      assert.deepEqual(await view(), live)
      assert.equal(orca.posts.length, length + 1)
    })
  }

  for (const last of ['cloudflared', 'pinggy']) {
    test(`a stop during the switch waits for both tunnels, ${last} being the last one`, async (t) => {
      const scene = await waiting(t)
      const { orca, view, cloudflared, pinggy } = scene
      const gates = { cloudflared: Promise.withResolvers(), pinggy: Promise.withResolvers() }
      cloudflared.down = gates.cloudflared.promise
      pinggy.down = gates.pinggy.promise
      await useFastLink(orca)
      const stopping = orca.request('share.stop')
      gates[last === 'pinggy' ? 'cloudflared' : 'pinggy'].resolve()
      await until(() => pinggy.stops > 0, 'the stop')
      await settle()
      assert.equal((await view()).phase, 'stopping')
      gates[last].resolve()
      assert.equal((await stopping).phase, 'idle')
    })
  }

  test('a stop in the same turn as the switch never starts Pinggy', async (t) => {
    const { orca, pinggy } = await waiting(t)
    let asked = false
    pinggy.asked.then(() => (asked = true))
    const switching = useFastLink(orca)
    const stopping = orca.request('share.stop')
    await switching
    assert.equal((await stopping).phase, 'idle')
    assert.equal(asked, false)
  })

  test('that fails ends the share with its message', async (t) => {
    const { orca, cloudflared, pinggy } = await waiting(t)
    await useFastLink(orca)
    pinggy.reject(new TunnelError('tunnel-timeout', 'Pinggy did not open a link.'))
    const { lastError, via } = await hostView(orca, ({ phase }) => phase === 'idle')
    assert.deepEqual(lastError, { code: 'tunnel-timeout', message: 'Pinggy did not open a link.' })
    assert.equal(via, null)
    assert.ok(cloudflared.stops > 0 && pinggy.stops > 0)
  })

  describe('with the real tunnels, and fake programs', () => {
    /** Cloudflare has no DNS record for its link until `publishes`. */
    async function setUp(t, { publishes = false, ...output } = {}) {
      const cloudflared = await fakeCloudflared(t)
      const program = await fakeSsh(t, output)
      const ready = { ...INSTALLED, path: cloudflared.path }
      const edge = {
        resolve: async (hostname) =>
          hostname === PINGGY_HOSTNAME || publishes
            ? { state: 'found', addresses: ['192.0.2.1'] }
            : { state: 'absent' },
        get: (request) =>
          forwardingEdge(request.hostname === HOSTNAME ? cloudflared : program).get(request),
      }
      const orca = fakeOrca()
      const plugin = loadPlugin(orca, {
        binary: { state: ready, installError: null, check: async () => ready, onChange: () => {} },
        ssh: program.ssh,
        edge,
      })
      t.after(() => plugin.stop('stopped'))
      return { orca, cloudflared, program }
    }

    /** The country the host sees for a guest who says to be in France. */
    async function countryOf(orca, link, port) {
      const url = `http://127.0.0.1:${port}/${new URL(link).search}`
      await openGuest(url, { id: guestId(1), headers: { 'CF-IPCountry': 'FR' } })
      const { guests } = await hostView(orca, ({ guests }) => guests.length === 1)
      return guests[0].country
    }
    const portOf = (program) => new URL(program.origin()).port

    test('a guest watches through Pinggy, and a stop leaves no process', async (t) => {
      const { orca, cloudflared, program } = await setUp(t)
      await orca.request('share.start', PUBLIC_START)
      await until(cloudflared.wasStarted)
      await useFastLink(orca)
      const { link, via } = await hostView(orca, ({ phase }) => phase === 'live')
      assert.equal(via, 'pinggy')
      assert.equal(new URL(link).hostname, PINGGY_HOSTNAME)
      assert.equal(program.origin(), cloudflared.origin())
      await until(() => !cloudflared.isRunning(), 'cloudflared to be gone')

      const guest = await openGuest(`${program.origin()}/${new URL(link).search}`, {
        id: guestId(1),
      })
      assert.deepEqual(await guest.next(), { t: 'pending' })
      await orca.request('guest.approve', { id: guestId(1) })
      assert.equal((await guest.next()).t, 'approved')
      assert.deepEqual(await guest.next(), { t: 'screen', lines: ['$ ready'] })

      await orca.request('share.stop')
      assert.equal(program.isRunning(), false)
      const log = orca.logs.join('\n')
      assert.match(log, /tunnel: up/)
      assert.doesNotMatch(log, HOST_IDENTITY)
      assert.ok(!log.includes(new URL(link).searchParams.get('k')))
    })

    test('a stop while both programs run leaves neither', async (t) => {
      const { orca, cloudflared, program } = await setUp(t, { stdout: '' })
      await orca.request('share.start', PUBLIC_START)
      await until(cloudflared.wasStarted)
      await useFastLink(orca)
      await until(program.wasStarted)
      assert.equal((await orca.request('share.stop')).phase, 'idle')
      assert.equal(cloudflared.isRunning(), false)
      assert.equal(program.isRunning(), false)
    })

    test('a server with another host key ends the share, and the host is told', async (t) => {
      const { orca, cloudflared } = await setUp(t, {
        stdout: '',
        stderr: SSH_OUTPUT.wrongKey,
        then: 'exit 255',
      })
      await orca.request('share.start', PUBLIC_START)
      await useFastLink(orca)
      const { lastError } = await hostView(orca, ({ phase }) => phase === 'idle')
      assert.equal(lastError.code, 'tunnel-unverified')
      assert.match(lastError.message, /did not show the key this plugin expects/)
      assert.ok(!cloudflared.wasStarted() || !cloudflared.isRunning())
    })

    test('share.start can ask for Pinggy', async (t) => {
      const { orca, cloudflared } = await setUp(t)
      const { via, link } = await startShare(orca, { ...PUBLIC_START, tunnel: 'pinggy' })
      assert.equal(via, 'pinggy')
      assert.equal(new URL(link).hostname, PINGGY_HOSTNAME)
      assert.equal(cloudflared.wasStarted(), false)
    })

    describe('the country that a request claims', () => {
      test('is shown when Cloudflare relays it', async (t) => {
        const { orca, cloudflared } = await setUp(t, { publishes: true })
        const { link } = await startShare(orca, PUBLIC_START)
        assert.equal(await countryOf(orca, link, portOf(cloudflared)), 'FR')
      })

      test('is not shown on this computer', async (t) => {
        const { orca } = await setUp(t)
        const { link } = await startShare(orca, START)
        assert.equal(await countryOf(orca, link, new URL(link).port), null)
      })

      test('is not shown when Pinggy replaced Cloudflare', async (t) => {
        const { orca, cloudflared, program } = await setUp(t)
        await orca.request('share.start', PUBLIC_START)
        await until(cloudflared.wasStarted)
        await useFastLink(orca)
        const { link } = await hostView(orca, ({ phase }) => phase === 'live')
        assert.equal(await countryOf(orca, link, portOf(program)), null)
      })
    })
  })
})
