import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import activate, { createPlugin, deactivate } from '../src/worker.mjs'
import { guestId, openGuest } from '../test-support/guests.mjs'
import { fakeOrca, hostView, liveShare } from '../test-support/orca.mjs'

const START = { terminalId: 'term-1', title: 'Fix the bug' }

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
      start: (port) => {
        asked.resolve(port)
        return started.promise
      },
      stop: async () => void tunnel.stops++,
      onExit: (callback) => (tunnel.exit = callback),
    },
  }
  return tunnel
}

test('activate and deactivate: the plugin serves a share, then closes the port', async () => {
  const orca = fakeOrca()
  activate(orca)
  assert.equal((await orca.request('share.view')).phase, 'idle')
  const { link, phase } = await orca.request('share.start', START)
  assert.equal(phase, 'live')
  assert.equal((await fetch(link)).status, 200)
  await deactivate()
  await assert.rejects(fetch(link), (error) => error.cause.code === 'ECONNREFUSED')
  assert.equal((await orca.request('share.view')).phase, 'idle')
  await deactivate()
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
    await assert.rejects(orca.request('share.start', { terminalId: 'term-2' }), {
      code: 'conflict',
    })
    const view = await orca.request('share.view')
    assert.equal(view.link, link)
    assert.equal(view.terminal.id, 'term-1')
  })

  test('refuses bad input', async () => {
    const orca = fakeOrca()
    createPlugin(orca)
    for (const input of [undefined, {}, { terminalId: '' }, { terminalId: 7 }, { ...START, title: 1 }]) {
      await assert.rejects(orca.request('share.start', input), { code: 'invalid_params' })
    }
    await assert.rejects(orca.request('guest.approve', {}), { code: 'invalid_params' })
    assert.equal((await orca.request('share.view')).phase, 'idle')
  })

  test('a tunnel that cannot start leaves the share idle with the error', async () => {
    const orca = fakeOrca()
    const tunnel = fakeTunnel()
    createPlugin(orca, { createTunnel: () => tunnel.api })
    const starting = orca.request('share.start', START)
    const port = await tunnel.asked
    tunnel.reject(new Error('no network'))
    const view = await starting
    assert.equal(view.phase, 'idle')
    assert.deepEqual(view.lastError, { code: 'start-failed', message: 'no network' })
    assert.equal(tunnel.stops, 1)
    await assert.rejects(fetch(`http://127.0.0.1:${port}/`))
  })

  test('stop while starting wins, even if the tunnel comes up during the next share', async () => {
    const orca = fakeOrca()
    const tunnels = [fakeTunnel(), fakeTunnel()]
    let created = 0
    createPlugin(orca, { createTunnel: () => tunnels[created++].api })
    const first = orca.request('share.start', START)
    await tunnels[0].asked
    assert.equal((await orca.request('share.stop')).phase, 'idle')

    const second = orca.request('share.start', { terminalId: 'term-2' })
    await tunnels[1].asked
    tunnels[0].resolve({ publicUrl: 'http://first.example' })
    assert.equal((await first).phase, 'starting')
    assert.equal((await orca.request('share.view')).link, null)

    tunnels[1].resolve({ publicUrl: 'http://second.example' })
    assert.match((await second).link, /^http:\/\/second\.example\/\?k=[0-9a-f]{48}$/)
    await orca.request('share.stop')
  })

  test('stop in the same turn as start opens nothing', async () => {
    const orca = fakeOrca()
    const tunnel = fakeTunnel()
    let asked = false
    tunnel.asked.then(() => (asked = true))
    createPlugin(orca, { createTunnel: () => tunnel.api })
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

  test('the status bar is corrected at activation, in case the last worker died sharing', async () => {
    const orca = fakeOrca()
    createPlugin(orca)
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
    createPlugin(orca)
    await orca.request('share.start', START)
    await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Sharing: 0 guests')
    await orca.request('share.stop')
    await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Not sharing')
  })

  test('with one notification for each guest who asks to join', async (t) => {
    const { orca, link } = await liveShare(t)
    await (await openGuest(link, { id: guestId(1), name: 'Ana' })).next()
    await (await openGuest(link, { id: guestId(1), name: 'Ana' })).next()
    await (await openGuest(link, { id: guestId(2), name: 'Bo' })).next()
    await orca.request('guest.approve', { id: guestId(1) })
    assert.deepEqual(
      orca.notifications.map(({ body }) => body),
      ['Ana wants to watch "Fix the bug".', 'Bo wants to watch "Fix the bug".'],
    )
  })
})
