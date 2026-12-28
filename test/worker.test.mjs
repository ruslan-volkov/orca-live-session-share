import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, test } from 'node:test'
import { createCloudflaredBinary } from '../src/cloudflared-binary.mjs'
import activate, { deactivate } from '../src/worker.mjs'
import {
  fakeCloudflared,
  forwardingEdge,
  HOSTNAME,
  OUTPUT,
  temporaryFolder,
} from '../test-support/cloudflared.mjs'
import { guestId, openGuest } from '../test-support/guests.mjs'
import { fakeOrca, hostView, liveShare, loadPlugin, startShare } from '../test-support/orca.mjs'

const START = { terminalId: 'term-1', title: 'Fix the bug', tunnel: 'local' }

/** A tunnel whose start, stop and exit the test controls. */
function fakeTunnel() {
  const started = Promise.withResolvers()
  const asked = Promise.withResolvers()
  const tunnel = {
    ...started,
    asked: asked.promise,
    stops: 0,
    exit: () => {},
    api: {
      start: ({ port }) => {
        asked.resolve(port)
        return started.promise
      },
      stop: async () => void tunnel.stops++,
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
    assert.deepEqual(orca.posts, [])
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
    tunnel.exit()
    assert.deepEqual(await guest.next(), { t: 'ended', reason: 'error' })
    const view = await hostView(orca, ({ phase }) => phase === 'idle')
    assert.equal(view.lastError.code, 'tunnel-exited')
    tunnel.exit()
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
      fetch: async () => new Response(content),
    }
    /** Starts the worker. A second call is a restart: nothing in memory survives. */
    function boot() {
      const orca = fakeOrca()
      const binary = createCloudflaredBinary({ ...options, log: orca.log })
      const plugin = loadPlugin(orca, { binary, edge })
      t.after(() => plugin.stop('stopped'))
      return orca
    }
    return { orca: boot(), boot, cloudflared, edge }
  }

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
    assert.deepEqual(orca.posts, [])
    assert.equal(orca.reads, 0)
    assert.equal(cloudflared.wasStarted(), false)

    const after = await orca.request('tunnel.install')
    assert.equal(after.tunnel.state, 'ready')
    assert.deepEqual(
      orca.posts.map(({ event, payload }) => [event, payload.phase, payload.tunnel.state]),
      [
        ['share.changed', 'idle', 'installing'],
        ['share.changed', 'idle', 'ready'],
      ],
    )
  })

  test('shows a guest the terminal, and its token reaches no log', async (t) => {
    const { orca, cloudflared } = await setUp(t)
    await orca.request('tunnel.install')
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
    await orca.request('tunnel.install')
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
    await orca.request('tunnel.install')
    const { phase, lastError } = await startShare(orca, PUBLIC_START)
    assert.equal(phase, 'idle')
    assert.deepEqual(lastError, {
      code: 'tunnel-rate-limited',
      message: 'Cloudflare refused a new tunnel. Wait a few minutes and try again.',
    })
  })

  test('is known to be possible from the first view after a restart', async (t) => {
    const { orca, boot } = await setUp(t)
    await orca.request('tunnel.install')
    assert.equal((await boot().request('share.view')).tunnel.state, 'ready')
  })
})
