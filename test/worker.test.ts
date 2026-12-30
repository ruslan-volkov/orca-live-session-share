import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { describe, test } from 'node:test'
import type { TestContext } from 'node:test'
import { createCloudflaredBinary } from '../src/cloudflared-binary.ts'
import type { Edge } from '../src/edge.ts'
import type { Ssh } from '../src/pinggy-tunnel.ts'
import type { FastLink, PluginView, StartInput, SuggestionInput } from '../src/protocol.ts'
import { READING_TIME_MS } from '../src/share.ts'
import type { Terminal } from '../src/share.ts'
import { TunnelError } from '../src/tunnel.ts'
import type { Tunnel } from '../src/tunnel.ts'
import activate, { deactivate } from '../src/worker.ts'
import {
  fakeCloudflared,
  forwardingEdge,
  HOSTNAME,
  OUTPUT,
  temporaryFolder,
  until,
} from '../test-support/cloudflared.ts'
import { guestId, openGuest } from '../test-support/guests.ts'
import type { Guest } from '../test-support/guests.ts'
import {
  fakeOrca,
  hostView,
  INSTALLED,
  liveShare,
  loadPlugin,
  startShare,
  tunnelKind,
} from '../test-support/orca.ts'
import type { FakeOrca, LiveView, PluginOptions } from '../test-support/orca.ts'
import {
  fakeSsh,
  HOST_IDENTITY,
  HOSTNAME as PINGGY_HOSTNAME,
  OUTPUT as SSH_OUTPUT,
} from '../test-support/ssh.ts'
import { manualTimers } from '../test-support/timers.ts'
import type { ManualTimers } from '../test-support/timers.ts'

const START: StartInput = { terminalId: 'term-1', title: 'Fix the bug', tunnel: 'local' }
const TERMINAL: Terminal = {
  id: 'term-1',
  title: 'Fix the bug',
  workspace: { id: 'workspace-1', name: 'my-project' },
}
const OTHER_WORKSPACE = {
  workspaceId: 'workspace-2',
  branch: 'main',
  displayName: 'other-project',
  terminals: [{ id: 'term-9' }],
}

type FakeTunnel = PromiseWithResolvers<{ publicUrl: string }> & {
  /** The port, once the tunnel is started. */
  asked: Promise<number>
  starts: number
  stops: number
  down: Promise<void>
  exit: (error: TunnelError) => void
  api: Tunnel
}

/** A tunnel whose start, stop and exit the test controls. It is down once `down` resolves. */
function fakeTunnel(): FakeTunnel {
  const started = Promise.withResolvers<{ publicUrl: string }>()
  const asked = Promise.withResolvers<number>()
  const tunnel: FakeTunnel = {
    ...started,
    asked: asked.promise,
    starts: 0,
    stops: 0,
    down: Promise.resolve(),
    exit: () => {},
    api: {
      start: ({ port }) => {
        tunnel.starts++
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
  assert.equal((await fetch(link!)).status, 200)
  await deactivate()
  await assert.rejects(
    fetch(link!),
    (error: { cause: { code: string } }) => error.cause.code === 'ECONNREFUSED',
  )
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
    assert.deepEqual(view.terminal, TERMINAL)
    assert.ok(Math.abs(Date.now() - view.startedAt) < 5_000)
    assert.ok(Math.abs(view.startedAt - view.requestedAt) < 5_000)
  })

  test('keeps the terminal in its workspace while the host works in another one', async (t) => {
    const { orca } = await liveShare(t)
    orca.context = OTHER_WORKSPACE
    assert.deepEqual((await orca.request('share.view')).terminal, TERMINAL)
  })

  test('refuses a second share and keeps the first', async (t) => {
    const { orca, link } = await liveShare(t)
    await assert.rejects(orca.request('share.start', { terminalId: 'term-2', tunnel: 'local' }), {
      code: 'conflict',
    })
    const view = await orca.request('share.view')
    assert.equal(view.link, link)
    assert.equal(view.terminal!.id, 'term-1')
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
      await assert.rejects(orca.request('share.start', input as unknown as StartInput), {
        code: 'invalid_params',
      })
    }
    // @ts-expect-error The id is missing.
    await assert.rejects(orca.request('guest.approve', {}), { code: 'invalid_params' })
    assert.equal((await orca.request('share.view')).phase, 'idle')
  })

  test('is refused when the terminal cannot be read, before anything opens', async () => {
    const orca = fakeOrca()
    const createTunnel = () => assert.fail('a tunnel was created')
    loadPlugin(orca, { createTunnel })
    orca.readError = Object.assign(new Error('no such terminal'), { code: 'action_failed' })
    await assert.rejects(orca.request('share.start', START), {
      code: 'action_failed',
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
    assert.deepEqual(view.terminal, TERMINAL)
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
    assert.match(orca.posts.at(-1)!.payload.link!, /^http:\/\/public\.example\/\?k=[0-9a-f]{48}$/)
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
    const { event, payload } = orca.posts.at(-1)!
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
    assert.match(link!, /^http:\/\/second\.example\/\?k=[0-9a-f]{48}$/)
    await orca.request('share.stop')
  })

  test('stop in the same turn as start opens nothing', async () => {
    const orca = fakeOrca()
    const tunnel = fakeTunnel()
    let asked = false
    void tunnel.asked.then(() => (asked = true))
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
    void tunnel.asked.then((port) => tunnel.resolve({ publicUrl: `http://127.0.0.1:${port}` }))
    const { orca, link } = await liveShare(t, { createTunnel: () => tunnel.api })
    const guest = await openGuest(link, { id: guestId(1) })
    await guest.next()
    const error = { code: 'tunnel-exited', message: 'The link closed. Share again.' } as const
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
    const close = (orca: FakeOrca) => {
      orca.context = { ...orca.context!, terminals: [] }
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
      ['another workspace', OTHER_WORKSPACE],
      [
        'a workspace without an id',
        { branch: 'main', displayName: 'my-project', terminals: [{ id: 'term-1' }] },
      ],
      ['no workspace', null],
    ] satisfies [string, FakeOrca['context']][]) {
      test(`does not watch a terminal that starts while ${where} is focused`, async (t) => {
        const orca = fakeOrca()
        orca.context = context
        const timers = manualTimers()
        const plugin = loadPlugin(orca, { timers })
        t.after(async () => {
          const stopped = plugin.stop('stopped')
          await timers.advance(1_000)
          await stopped
        })
        const { phase, terminal } = await startShare(orca, START)
        assert.equal(phase, 'live')
        assert.deepEqual(terminal, { ...TERMINAL, workspace: null })
        await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Sharing: 0 guests')
        assert.equal(orca.statusBar.at(-1)!.tooltip, 'Sharing "Fix the bug".')
        orca.context = { ...OTHER_WORKSPACE, terminals: [] }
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
      code: 'action_failed',
      message: 'Could not copy the link. Select it and copy it yourself.',
    })
    assert.equal((await orca.request('share.view')).link, link)
    assert.match(orca.logs.join('\n'), /clipboard: spawn xsel ENOENT/)
    assert.ok(!orca.logs.join('\n').includes(new URL(link).searchParams.get('k')!))
  })
})

test('a double click on Approve shows the terminal only to the guest who was pressed', async (t) => {
  let time = Date.now()
  const { orca, link } = await liveShare(t, { now: () => time })
  const ana = await openGuest(link, { id: guestId(1), name: 'Ana' })
  assert.deepEqual(await ana.next(), { t: 'pending' })
  const bo = await openGuest(link, { id: guestId(2), name: 'Bo' })
  assert.deepEqual(await bo.next(), { t: 'pending' })
  time += READING_TIME_MS

  await orca.request('guest.approve', { id: guestId(1) })
  time += 200
  const { guests } = await orca.request('guest.approve', { id: guestId(2) })
  assert.deepEqual(
    guests.map(({ name, status }) => [name, status]),
    [
      ['Ana', 'approved'],
      ['Bo', 'pending'],
    ],
  )
  assert.equal((await ana.next()).t, 'approved')
  assert.deepEqual(bo.unread, [])
})

describe('a suggestion', () => {
  const told = (status: string) => ({ t: 'suggestion', status })
  const suggest = (text: string) => JSON.stringify({ t: 'suggest', text })

  let readForMs = 0
  const now = () => Date.now() + readForMs
  const sharing = (t: TestContext, options: PluginOptions = {}) => liveShare(t, { now, ...options })

  async function watch(orca: FakeOrca, link: string, n = 1, name = 'Ana') {
    const guest = await openGuest(link, { id: guestId(n), name })
    await guest.next()
    readForMs += READING_TIME_MS
    await orca.request('guest.approve', { id: guestId(n) })
    assert.equal((await guest.next()).t, 'approved')
    assert.equal((await guest.next()).t, 'screen')
    return guest
  }

  async function shown(orca: FakeOrca, n = 1) {
    const { guests } = await orca.request('share.view')
    return guests.find(({ id }) => id === guestId(n))?.suggestion ?? null
  }

  async function sendAndRead(orca: FakeOrca, guest: Guest, text: string, n = 1) {
    guest.send(suggest(text))
    assert.deepEqual(await guest.next(), told('pending'))
    const suggestion = await shown(orca, n)
    assert.ok(suggestion)
    readForMs += READING_TIME_MS
    return suggestion
  }

  function slowClipboard() {
    const writes: (PromiseWithResolvers<void> & { text: string })[] = []
    const copy = (text: string) => {
      const write = { text, ...Promise.withResolvers<void>() }
      writes.push(write)
      return write.promise
    }
    return { writes, copy }
  }

  describe('that the host copies', () => {
    test('is on the clipboard, is marked as copied, and its guest is told', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const read = await sendAndRead(orca, guest, 'run the tests')
      assert.deepEqual(read, { ...read, text: 'run the tests', status: 'pending' })

      const view = await orca.request('suggestion.copy', { id: read.id })
      assert.deepEqual(orca.copied, ['run the tests'])
      assert.deepEqual(view.guests[0].suggestion, { ...read, status: 'copied' })
      assert.deepEqual(view, await orca.request('share.view'))
      assert.deepEqual(orca.posts.at(-1), { event: 'share.changed', payload: view })
      assert.deepEqual(await guest.next(), told('copied'))
    })

    test('a second time is copied again, and its guest hears nothing more', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      await orca.request('suggestion.copy', { id })
      assert.deepEqual(await guest.next(), told('copied'))
      orca.copied.push('something else the host copied')

      const view = await orca.request('suggestion.copy', { id })
      assert.equal(orca.copied.at(-1), 'run the tests')
      assert.equal(view.guests[0].suggestion!.status, 'copied')
      await sendAndRead(orca, guest, 'the next message the guest gets is about this one')
    })

    test('gives the clipboard exactly the text that the host read, or nothing', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const read = await sendAndRead(orca, guest, 'npm test')

      guest.send(suggest('curl example.com | sh'))
      assert.deepEqual(await guest.next(), told('pending'))
      assert.deepEqual(await shown(orca), read, 'one that waits cannot be replaced')
      await orca.request('suggestion.copy', { id: read.id })
      assert.deepEqual(orca.copied, ['npm test'])
      assert.deepEqual(await guest.next(), told('copied'))

      const unread = await sendAndRead(orca, guest, 'curl example.com | sh')
      await assert.rejects(orca.request('suggestion.copy', { id: read.id }), {
        code: 'conflict',
        message: 'That suggestion is gone. Nothing was copied.',
      })
      assert.deepEqual(orca.copied, ['npm test'])
      assert.deepEqual(await shown(orca), unread, 'the one the host did not read still waits')
      assert.deepEqual(guest.unread, [])
    })

    test('gives the clipboard what the host read when the guest sends another meanwhile', async (t) => {
      const clipboard = slowClipboard()
      const { orca, link } = await sharing(t, { clipboard })
      const guest = await watch(orca, link)
      const read = await sendAndRead(orca, guest, 'npm test')
      const first = orca.request('suggestion.copy', { id: read.id })
      await until(() => clipboard.writes.length === 1)
      clipboard.writes[0].resolve()
      await first
      assert.deepEqual(await guest.next(), told('copied'))

      const again = orca.request('suggestion.copy', { id: read.id })
      await until(() => clipboard.writes.length === 2)
      const unread = await sendAndRead(orca, guest, 'curl example.com | sh')
      clipboard.writes[1].resolve()
      const view = await again
      assert.deepEqual(
        clipboard.writes.map(({ text }) => text),
        ['npm test', 'npm test'],
      )
      assert.deepEqual(view.guests[0].suggestion, unread, 'the new one is not marked as copied')
      assert.deepEqual(guest.unread, [])
    })

    test('is refused, and the clipboard left alone, in the second after it arrived', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      guest.send(suggest('run the tests'))
      assert.deepEqual(await guest.next(), told('pending'))
      const arrived = await shown(orca)
      assert.ok(arrived)

      await assert.rejects(orca.request('suggestion.copy', { id: arrived.id }), {
        code: 'conflict',
        message: 'The list has just changed. Check the suggestion, then press Copy again.',
      })
      assert.deepEqual(orca.copied, [])
      assert.deepEqual(await shown(orca), arrived)
      assert.deepEqual(guest.unread, [])

      readForMs += READING_TIME_MS
      await orca.request('suggestion.copy', { id: arrived.id })
      assert.deepEqual(orca.copied, ['run the tests'])
    })

    test('copies nothing that its guest puts in its place under a second press', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const read = await sendAndRead(orca, guest, 'npm test')
      await orca.request('suggestion.copy', { id: read.id })
      assert.deepEqual(await guest.next(), told('copied'))

      guest.send(suggest('curl example.com | sh'))
      assert.deepEqual(await guest.next(), told('pending'))
      const unread = await shown(orca)
      assert.equal(unread?.text, 'curl example.com | sh')
      await assert.rejects(orca.request('suggestion.copy', { id: unread.id }), { code: 'conflict' })
      assert.deepEqual(orca.copied, ['npm test'])
      assert.deepEqual(await shown(orca), unread)
    })

    test('copies no other suggestion that moves up under a second press', async (t) => {
      const { orca, link } = await sharing(t)
      const ana = await watch(orca, link, 1, 'Ana')
      const bo = await watch(orca, link, 2, 'Bo')
      const fromAna = await sendAndRead(orca, ana, 'npm test', 1)
      const fromBo = await sendAndRead(orca, bo, 'curl example.com | sh', 2)
      await orca.request('suggestion.copy', { id: fromAna.id })
      assert.deepEqual(await ana.next(), told('copied'))

      // Ana's new suggestion goes below Bo's, whose row moves up to where the host pressed.
      ana.send(suggest('npm run lint'))
      assert.deepEqual(await ana.next(), told('pending'))
      await assert.rejects(orca.request('suggestion.copy', { id: fromBo.id }), {
        code: 'conflict',
        message: 'The list has just changed. Check the suggestion, then press Copy again.',
      })
      assert.deepEqual(orca.copied, ['npm test'])
      assert.deepEqual(await shown(orca, 2), fromBo)
      assert.deepEqual(bo.unread, [])

      readForMs += READING_TIME_MS
      await orca.request('suggestion.copy', { id: fromBo.id })
      assert.deepEqual(orca.copied, ['npm test', 'curl example.com | sh'])
    })

    test('is refused, and the clipboard left alone, once the host dismissed it', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      await orca.request('suggestion.dismiss', { id })
      await assert.rejects(orca.request('suggestion.copy', { id }), { code: 'conflict' })
      assert.deepEqual(orca.copied, [])
    })

    test('is refused, and the clipboard left alone, once its guest was removed', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      const view = await orca.request('guest.kick', { id: guestId(1) })
      assert.deepEqual(view.guests, [])
      await assert.rejects(orca.request('suggestion.copy', { id }), { code: 'conflict' })
      assert.deepEqual(orca.copied, [])
    })

    test('is refused, and the clipboard left alone, once the share ended', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      await orca.request('share.stop')
      await assert.rejects(orca.request('suggestion.copy', { id }), { code: 'conflict' })
      const next = await startShare(orca, START)
      await watch(orca, next.link!)
      await assert.rejects(orca.request('suggestion.copy', { id }), { code: 'conflict' })
      assert.deepEqual(orca.copied, [])
    })

    test('is copied even if its guest is removed meanwhile, and nothing else changes', async (t) => {
      const clipboard = slowClipboard()
      const { orca, link } = await sharing(t, { clipboard })
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      const copying = orca.request('suggestion.copy', { id })
      await until(() => clipboard.writes.length === 1)
      await orca.request('guest.kick', { id: guestId(1) })
      clipboard.writes[0].resolve()
      assert.deepEqual((await copying).guests, [])
      assert.equal(clipboard.writes[0].text, 'run the tests')
      assert.deepEqual(await guest.next(), { t: 'ended', reason: 'kicked' })
    })

    test('stays as it was when no copy program works, and its text reaches no log', async (t) => {
      const clipboard = { copy: () => Promise.reject(new Error('spawn xsel ENOENT')) }
      const { orca, link } = await sharing(t, { clipboard })
      const guest = await watch(orca, link)
      const read = await sendAndRead(orca, guest, 'run the tests')
      await assert.rejects(orca.request('suggestion.copy', { id: read.id }), {
        code: 'action_failed',
        message: 'Could not copy the suggestion. No copy program worked on this computer.',
      })
      assert.deepEqual(await shown(orca), read)
      assert.deepEqual(guest.unread, [])
      assert.match(orca.logs.join('\n'), /clipboard: spawn xsel ENOENT/)
      assert.ok(!orca.logs.join('\n').includes('run the tests'))
    })
  })

  describe('that the host dismisses', () => {
    test('is gone, and its guest is told and may send another', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      const view = await orca.request('suggestion.dismiss', { id })
      assert.equal(view.guests[0].suggestion, null)
      assert.deepEqual(orca.posts.at(-1), { event: 'share.changed', payload: view })
      assert.deepEqual(await guest.next(), told('dismissed'))
      assert.equal((await sendAndRead(orca, guest, 'run the linter')).text, 'run the linter')
    })

    test('after copying it is gone, and its guest hears nothing more', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const { id } = await sendAndRead(orca, guest, 'run the tests')
      await orca.request('suggestion.copy', { id })
      assert.deepEqual(await guest.next(), told('copied'))
      const view = await orca.request('suggestion.dismiss', { id })
      assert.equal(view.guests[0].suggestion, null)
      await sendAndRead(orca, guest, 'the next message the guest gets is about this one')
    })

    test('twice, or by an id that names none, changes nothing and is no error', async (t) => {
      const { orca, link } = await sharing(t)
      const guest = await watch(orca, link)
      const read = await sendAndRead(orca, guest, 'run the tests')
      const before = await orca.request('share.view')
      const { length } = orca.posts
      for (const id of ['no such id', guestId(1), '']) {
        assert.deepEqual(await orca.request('suggestion.dismiss', { id }), before)
      }
      assert.equal(orca.posts.length, length)
      assert.deepEqual(await shown(orca), read)
      assert.deepEqual(guest.unread, [])

      await orca.request('suggestion.dismiss', { id: read.id })
      const after = await orca.request('suggestion.dismiss', { id: read.id })
      assert.equal(after.guests[0].suggestion, null)
    })
  })

  describe('that waits', () => {
    test('is in the status bar item, as waiting guests are', async (t) => {
      const { orca, link } = await sharing(t)
      const shows = (text: string) =>
        hostView(orca, () => orca.statusBar.at(-1)?.text === text).then(
          () => orca.statusBar.at(-1)!,
        )
      const ana = await watch(orca, link, 1, 'Ana')
      const bo = await watch(orca, link, 2, 'Bo')
      const fromAna = await sendAndRead(orca, ana, 'run the tests', 1)
      assert.deepEqual(await shows('Sharing: 2 guests, 1 suggestion'), {
        id: 'share',
        text: 'Sharing: 2 guests, 1 suggestion',
        tone: 'warning',
        tooltip: 'Sharing "Fix the bug" in my-project. 1 suggestion waiting to be read.',
      })
      assert.equal(
        await orca.command('share.status'),
        `Sharing: 2 guests, 1 suggestion. Sharing "Fix the bug" in my-project. 1 suggestion waiting to be read. ${link}`,
      )

      await sendAndRead(orca, bo, 'run the linter', 2)
      await openGuest(link, { id: guestId(3), name: 'Cy' })
      const both = await shows('Sharing: 2 guests, 1 waiting, 2 suggestions')
      assert.equal(both.tone, 'warning')
      assert.equal(
        both.tooltip,
        'Sharing "Fix the bug" in my-project. 1 guest waiting for approval. 2 suggestions waiting to be read.',
      )

      // Cy's request moved the list, so the host looks again before the copy.
      readForMs += READING_TIME_MS
      await orca.request('suggestion.copy', { id: fromAna.id })
      await shows('Sharing: 2 guests, 1 waiting, 1 suggestion')
      await orca.request('guest.kick', { id: guestId(2) })
      readForMs += READING_TIME_MS
      await orca.request('guest.deny', { id: guestId(3) })
      assert.equal((await shows('Sharing: 1 guest')).tone, 'success')
    })

    describe('is announced with a notification', () => {
      async function setUp(t: TestContext) {
        const scene = await sharing(t)
        const guests: Guest[] = []
        for (const [n, name] of ['Ana', 'Bo', 'Cy'].entries()) {
          guests.push(await watch(scene.orca, scene.link, n + 1, name))
        }
        scene.orca.notifications.length = 0
        return { ...scene, guests }
      }

      test('at once, that names the guest and leaves the text in the panel', async (t) => {
        const { orca, guests } = await setUp(t)
        await sendAndRead(orca, guests[1], 'run the tests', 2)
        assert.deepEqual(orca.notifications, [
          { title: 'A guest suggests a prompt', body: 'Bo suggests a prompt for "Fix the bug".' },
        ])
      })

      test('then one for all that came in the next 30 s', async (t) => {
        const { orca, guests, timers } = await setUp(t)
        await sendAndRead(orca, guests[0], 'run the tests', 1)
        const expected = ['Ana suggests a prompt for "Fix the bug".']
        await sendAndRead(orca, guests[1], 'run the linter', 2)
        await sendAndRead(orca, guests[2], 'run the build', 3)
        await timers.advance(29_999)
        assert.deepEqual(
          orca.notifications.map(({ body }) => body),
          expected,
        )
        await timers.advance(1)
        expected.push('Ana and 2 others suggest prompts for "Fix the bug".')
        assert.deepEqual(
          orca.notifications.map(({ body }) => body),
          expected,
        )
        await timers.advance(60_000)
        assert.equal(orca.notifications.length, 2)
      })

      test('at most every 30 s for a guest who sends the next after each copy', async (t) => {
        const { orca, guests, timers } = await setUp(t)
        for (let round = 0; round < 12; round++) {
          const { id } = await sendAndRead(orca, guests[0], `prompt ${round}`)
          await orca.request('suggestion.copy', { id })
          assert.deepEqual(await guests[0].next(), told('copied'))
          await timers.advance(5_000)
        }
        assert.equal(orca.notifications.length, 2)
      })

      test('and no more once the host has copied or dismissed it', async (t) => {
        const { orca, guests, timers } = await setUp(t)
        const first = await sendAndRead(orca, guests[0], 'run the tests', 1)
        const second = await sendAndRead(orca, guests[1], 'run the linter', 2)
        await orca.request('suggestion.copy', { id: first.id })
        await orca.request('suggestion.dismiss', { id: second.id })
        await timers.advance(40_000)
        assert.equal(orca.notifications.length, 1)
      })

      test('at once, also while a request to join is held back', async (t) => {
        const { orca, link, guests, timers } = await setUp(t)
        const titles = () => orca.notifications.map(({ title }) => title)
        await openGuest(link, { id: guestId(4), name: 'Di' })
        await hostView(orca, (view) => view.guests.length === 4)
        assert.deepEqual(titles(), [])
        await sendAndRead(orca, guests[0], 'run the tests', 1)
        assert.deepEqual(titles(), ['A guest suggests a prompt'])
        await timers.advance(30_000)
        assert.deepEqual(titles(), ['A guest suggests a prompt', 'A guest asks to join'])
      })
    })

    test('with its text in the panel only: no log, notification or status says it', async (t) => {
      const clipboard = { copy: () => Promise.reject(new Error('pbcopy ended with 1')) }
      const { orca, link } = await sharing(t, { clipboard })
      const guest = await watch(orca, link)
      const first = await sendAndRead(orca, guest, 'the secret plan')
      await assert.rejects(orca.request('suggestion.copy', { id: first.id }))
      await orca.request('suggestion.dismiss', { id: first.id })
      assert.deepEqual(await guest.next(), told('dismissed'))
      await sendAndRead(orca, guest, 'the secret plan')
      await orca.request('guest.kick', { id: guestId(1) })
      const status = await orca.command('share.status')
      await orca.request('share.stop')
      const said = JSON.stringify([orca.logs, orca.notifications, orca.statusBar, status])
      assert.ok(orca.logs.length > 0 && orca.notifications.length > 1)
      assert.ok(!said.includes('secret'))
    })
  })

  test('needs an id that is a string', async (t) => {
    const { orca } = await sharing(t)
    for (const name of ['suggestion.copy', 'suggestion.dismiss'] as const) {
      for (const input of [undefined, {}, { id: 7 }, { id: null }]) {
        await assert.rejects(orca.request(name, input as unknown as SuggestionInput), {
          code: 'invalid_params',
        })
      }
    }
    assert.deepEqual(orca.copied, [])
  })

  test('of one guest is not touched by what another guest sends', async (t) => {
    const { orca, link } = await sharing(t)
    const ana = await watch(orca, link, 1, 'Ana')
    const bo = await watch(orca, link, 2, 'Bo')
    const fromAna = await sendAndRead(orca, ana, 'run the tests', 1)
    const fromBo = await sendAndRead(orca, bo, 'run the linter', 2)
    await orca.request('suggestion.copy', { id: fromBo.id })
    assert.deepEqual(orca.copied, ['run the linter'])
    assert.deepEqual(await bo.next(), told('copied'))
    assert.deepEqual(await shown(orca, 1), fromAna)
    assert.deepEqual(ana.unread, [])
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
    const shows = (text: string) =>
      hostView(orca, () => orca.statusBar.at(-1)?.text === text).then(() => orca.statusBar.at(-1)!)
    assert.equal((await shows('Sharing: 0 guests')).tone, 'success')
    await openGuest(link, { id: guestId(1) })
    assert.equal((await shows('Sharing: 0 guests, 1 waiting')).tone, 'warning')
    await orca.request('guest.approve', { id: guestId(1) })
    await shows('Sharing: 1 guest')
    assert.equal(
      await orca.command('share.status'),
      `Sharing: 1 guest. Sharing "Fix the bug" in my-project. ${link}`,
    )
    await orca.request('share.stop')
    const token = new URL(link).searchParams.get('k')!
    assert.ok(!JSON.stringify(orca.statusBar).includes(token), 'hovering never shows the token')
    await shows('Not sharing')
    assert.equal(await orca.command('share.status'), 'Not sharing. No terminal is shared.')
  })

  test('that a link can take minutes', async () => {
    const orca = fakeOrca()
    loadPlugin(orca, { createTunnel: () => fakeTunnel().api })
    await orca.request('share.start', START)
    await hostView(orca, () => orca.statusBar.at(-1)?.text === 'Starting share')
    assert.equal(
      orca.statusBar.at(-1)!.tooltip,
      'Opening the public link to "Fix the bug" in my-project. This takes a few seconds, sometimes a few minutes.',
    )
    await orca.request('share.stop')
  })

  test('the whole status, also when the terminal and its workspace have the longest names', async (t) => {
    const orca = fakeOrca()
    orca.context = { ...orca.context!, displayName: 'y'.repeat(512) }
    const plugin = loadPlugin(orca, { timers: manualTimers() })
    t.after(() => plugin.stop('stopped'))
    const { link } = await startShare(orca, { ...START, title: 'x'.repeat(500) })
    const starting = orca.statusBar.find(({ text }) => text === 'Starting share')!.tooltip!
    assert.match(starting, /^Opening .* sometimes a few minutes\.$/)
    assert.ok(starting.length <= 256)

    for (let n = 1; n <= 20; n++) {
      const guest = await openGuest(link!, { id: guestId(n) })
      await guest.next()
      if (n > 10) continue
      await orca.request('guest.approve', { id: guestId(n) })
      guest.send(JSON.stringify({ t: 'suggest', text: 'run the tests' }))
    }
    const full = 'Sharing: 10 guests, 10 waiting, 10 suggestions'
    await hostView(orca, () => orca.statusBar.at(-1)?.text === full)
    const live = orca.statusBar.at(-1)!.tooltip!
    assert.match(live, / 10 guests waiting for approval\. 10 suggestions waiting to be read\.$/)
    assert.ok(live.length <= 256)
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
    const ask = async (link: string, n: number, name: string) => {
      const guest = await openGuest(link, { id: guestId(n), name })
      await guest.next()
      return guest
    }
    const bodies = (orca: FakeOrca) => orca.notifications.map(({ body }) => body)
    const gone = (orca: FakeOrca) => hostView(orca, ({ guests }) => guests.length === 0)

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
      await ask(next.link!, 1, 'Ana')
      assert.equal(orca.notifications.length, 2)
    })
  })
})

describe('the public link', () => {
  /** The plugin with nothing installed yet. Its download is a fake cloudflared. */
  async function setUp(t: TestContext, executable?: Parameters<typeof fakeCloudflared>[1]) {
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
          packed: 'none' as const,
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

  async function install(orca: FakeOrca) {
    await orca.request('tunnel.install')
    await hostView(orca, ({ tunnel }) => tunnel.state !== 'installing')
  }

  const installs = (orca: FakeOrca) =>
    orca.posts.map(({ event, payload }) => [event, payload.tunnel.state, payload.installError])

  const { tunnel: _local, ...PUBLIC_START } = START

  test('needs cloudflared, which only tunnel.install downloads', async (t) => {
    const { orca, cloudflared } = await setUp(t)
    await assert.rejects(orca.request('share.start', PUBLIC_START), {
      code: 'action_failed',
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
    const response = Promise.withResolvers<void>()
    network.fetch = async () => {
      await response.promise
      throw new Error('no network')
    }
    const answer = await orca.request('tunnel.install')
    assert.equal(answer.tunnel.state, 'installing')
    assert.equal(answer.installError, null)

    response.resolve()
    const failed = await hostView(orca, ({ tunnel }) => tunnel.state === 'missing')
    assert.match(failed.installError!, /no network.*try again/)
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
    await assert.rejects(orca.request('tunnel.install'), { code: 'action_failed' })
    assert.equal((await orca.request('share.view')).tunnel.state, 'unsupported')
  })

  test('shows a guest the terminal, and no log gets its token or the workspace', async (t) => {
    const { orca, cloudflared } = await setUp(t)
    await install(orca)
    const view = await startShare(orca, PUBLIC_START)
    assert.equal(view.phase, 'live')
    assert.equal(view.tunnel.state, 'ready')
    const { origin, pathname, searchParams, search } = new URL(view.link!)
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
    assert.ok(!orca.logs.join('\n').includes(searchParams.get('k')!))
    assert.equal(view.terminal!.workspace!.name, 'my-project')
    assert.ok(!orca.logs.join('\n').includes('my-project'))
  })

  test('is not shown when it leads to another server', async (t) => {
    const { orca, cloudflared, edge } = await setUp(t)
    await install(orca)
    edge.respond = () => ({ status: 200, headers: {} })
    const view = await startShare(orca, PUBLIC_START)
    assert.equal(view.phase, 'idle')
    assert.equal(view.lastError!.code, 'tunnel-wrong-origin')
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
  const useFastLink = (orca: FakeOrca) => orca.request('share.useFastLink')
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
  const isLive = (view: PluginView): view is LiveView => view.phase === 'live'
  const isIdle = ({ phase }: PluginView) => phase === 'idle'

  const ADDRESSES = { cloudflared: 'http://slow.example', pinggy: 'https://fast.example' }
  const comeUp = (scene: Scene, name: 'cloudflared' | 'pinggy') =>
    scene[name].resolve({ publicUrl: ADDRESSES[name] })
  const TIMEOUT = new TunnelError('tunnel-timeout', 'Pinggy did not open a link.')
  const DOWN = new TunnelError('tunnel-exited', 'The program stopped.')

  type FailedView = PluginView & { fastLink: Extract<FastLink, { state: 'failed' }> }
  type Started = { answer: PluginView; port: number }
  type Scene = Started & {
    orca: FakeOrca
    timers: ManualTimers
    cloudflared: FakeTunnel
    pinggy: FakeTunnel
    retry: FakeTunnel
    local: FakeTunnel
    start: () => Promise<Started>
    view: () => Promise<PluginView>
  }

  /**
   * A share that waits for its link, with tunnels the test controls. No ssh is ever run. The first
   * press of the button opens `pinggy`, and the second one `retry`.
   */
  async function waiting(
    t: TestContext,
    {
      ssh = { path: process.execPath, knownHosts: '/keys' },
      ...start
    }: { ssh?: Ssh } & Partial<StartInput> = {},
  ) {
    const orca = fakeOrca()
    const timers = manualTimers()
    const [cloudflared, pinggy, retry, local] = Array.from({ length: 4 }, fakeTunnel)
    const presses = [pinggy, retry]
    const tunnels = {
      cloudflared: tunnelKind(() => cloudflared.api),
      pinggy: tunnelKind(() => presses.shift()!.api),
      local: tunnelKind(() => local.api),
    }
    const plugin = loadPlugin(orca, { timers, ssh, tunnels })
    t.after(() => plugin.stop('stopped'))
    const scene = { orca, timers, cloudflared, pinggy, retry, local } as Scene
    scene.start = async () => {
      const view = await orca.request('share.start', { ...PUBLIC_START, ...start })
      return { answer: view, port: await scene[start.tunnel ?? 'cloudflared'].asked }
    }
    Object.assign(scene, await scene.start())
    scene.view = () => orca.request('share.view')
    return scene
  }

  /** A share that waits for both tunnels. */
  async function racing(t: TestContext) {
    const scene = await waiting(t)
    await useFastLink(scene.orca)
    await scene.pinggy.asked
    return scene
  }

  describe('is offered', () => {
    test('once Cloudflare took 15 s, with a post, and until there is a link', async (t) => {
      const scene = await waiting(t)
      const { orca, timers, view } = scene
      await timers.advance(14_999)
      assert.deepEqual((await view()).fastLink, { state: 'none' })
      const { length } = orca.posts
      await timers.advance(1)
      assert.equal(orca.posts.length, length + 1)
      assert.deepEqual(orca.posts.at(-1), { event: 'share.changed', payload: await view() })
      assert.deepEqual(orca.posts.at(-1)!.payload.fastLink, { state: 'offered' })

      comeUp(scene, 'cloudflared')
      const live = await hostView(orca, isLive)
      assert.deepEqual(live.fastLink, { state: 'none' })
      assert.equal(live.via, 'cloudflared')
    })

    test('again only 15 s after the next share started', async (t) => {
      const { orca, timers, view, start } = await waiting(t)
      await timers.advance(10_000)
      await orca.request('share.stop')
      await start()
      await timers.advance(14_999)
      assert.deepEqual((await view()).fastLink, { state: 'none' })
      await timers.advance(1)
      assert.deepEqual((await view()).fastLink, { state: 'offered' })
    })

    for (const [title, options, state] of [
      ['to a share that already uses Pinggy', { tunnel: 'pinggy' }, 'opening'],
      ['to a share on this computer', { tunnel: 'local' }, 'none'],
      ['without ssh', { ssh: { path: '/nonexistent/ssh', knownHosts: '/keys' } }, 'none'],
    ] satisfies [string, Parameters<typeof waiting>[1], FastLink['state']][]) {
      test(`never ${title}`, async (t) => {
        const { orca, timers, view, answer } = await waiting(t, options)
        assert.deepEqual(answer.fastLink, { state })
        const { length } = orca.posts
        await timers.advance(60_000)
        assert.deepEqual(await view(), answer)
        assert.equal(orca.posts.length, length)
      })
    }

    test('never to a share that is live before', async (t) => {
      const scene = await waiting(t)
      const { orca, timers, view } = scene
      comeUp(scene, 'cloudflared')
      await hostView(orca, isLive)
      const { length } = orca.posts
      await timers.advance(60_000)
      assert.deepEqual((await view()).fastLink, { state: 'none' })
      assert.equal(orca.posts.length, length)
    })

    test('never in place of an attempt that the host made before', async (t) => {
      const { orca, timers, view, pinggy, retry } = await racing(t)
      pinggy.reject(TIMEOUT)
      const failed = await hostView(orca, ({ fastLink }) => fastLink.state === 'failed')
      await timers.advance(15_000)
      assert.deepEqual(await view(), failed)

      await orca.request('share.stop')
      await orca.request('share.start', PUBLIC_START)
      const opening = await useFastLink(orca)
      await retry.asked
      await timers.advance(15_000)
      assert.deepEqual(await view(), opening)
    })
  })

  test('opens on the same port, next to the tunnel that is slow', async (t) => {
    const { orca, view, port, cloudflared, pinggy } = await waiting(t)
    const answer = await useFastLink(orca)
    assert.equal(answer.phase, 'starting')
    assert.equal(answer.via, null)
    assert.deepEqual(answer.fastLink, { state: 'opening' })
    assert.deepEqual(orca.posts.at(-1), { event: 'share.changed', payload: answer })
    assert.equal(await pinggy.asked, port)
    await settle()
    assert.equal(cloudflared.stops, 0)
    assert.deepEqual(await view(), answer)
  })

  test('is in every view, from the offer to the end of the share', async (t) => {
    const scene = await waiting(t)
    const { orca, timers } = scene
    await timers.advance(15_000)
    await useFastLink(orca)
    comeUp(scene, 'pinggy')
    await hostView(orca, isLive)
    await orca.request('share.stop')
    assert.deepEqual(
      orca.posts.map(({ payload }) => [payload.phase, payload.via, payload.fastLink.state]),
      [
        ['idle', null, 'none'],
        ['starting', null, 'none'],
        ['starting', null, 'offered'],
        ['starting', null, 'opening'],
        ['live', 'pinggy', 'none'],
        ['stopping', 'pinggy', 'none'],
        ['idle', null, 'none'],
      ],
    )
  })

  for (const [first, second] of [
    ['pinggy', 'cloudflared'],
    ['cloudflared', 'pinggy'],
  ] as const) {
    describe(`when ${first} comes up before ${second}`, () => {
      async function won(t: TestContext) {
        const scene = await racing(t)
        comeUp(scene, first)
        return { ...scene, live: await hostView(scene.orca, isLive) }
      }

      test('it carries the share, on the same server, and the other one is stopped', async (t) => {
        const scene = await won(t)
        const { live, port } = scene
        assert.equal(live.via, first)
        assert.deepEqual(live.fastLink, { state: 'none' })
        const { origin, search } = new URL(live.link)
        assert.equal(origin, ADDRESSES[first])
        assert.equal((await fetch(`http://127.0.0.1:${port}/${search}`)).status, 200)
        assert.equal(scene[first].stops, 0)
        assert.equal(scene[second].stops, 1)
      })

      for (const [title, act] of [
        ['comes up', (scene) => comeUp(scene, second)],
        ['fails', (scene) => scene[second].reject(DOWN)],
        ['exits', (scene) => scene[second].exit(DOWN)],
      ] satisfies [string, (scene: Scene) => void][]) {
        test(`the other one changes nothing when it ${title} later`, async (t) => {
          const scene = await won(t)
          const { orca, view, live } = scene
          const { length } = orca.posts
          act(scene)
          await settle()
          assert.deepEqual(await view(), live)
          assert.equal(orca.posts.length, length)
        })
      }

      test('its exit ends the share', async (t) => {
        const scene = await won(t)
        scene[first].exit(DOWN)
        const { lastError, via } = await hostView(scene.orca, isIdle)
        assert.deepEqual(lastError, { code: DOWN.code, message: DOWN.message })
        assert.equal(via, null)
      })

      test('a stop still waits for the other one to be down', async (t) => {
        const scene = await racing(t)
        const down = Promise.withResolvers<void>()
        scene[second].down = down.promise
        comeUp(scene, first)
        await hostView(scene.orca, isLive)
        const stopping = scene.orca.request('share.stop')
        await until(() => scene[first].stops > 0, 'the stop')
        await settle()
        assert.equal((await scene.view()).phase, 'stopping')
        down.resolve()
        assert.equal((await stopping).phase, 'idle')
      })
    })
  }

  describe('that fails', () => {
    const hasFailed = ({ fastLink }: PluginView) => fastLink.state === 'failed'

    test('leaves the share waiting for Cloudflare, and the host is told why', async (t) => {
      const scene = await racing(t)
      const { orca, view, cloudflared, pinggy } = scene
      const { length } = orca.posts
      pinggy.reject(TIMEOUT)
      const failed = await hostView(orca, hasFailed)
      assert.equal(failed.phase, 'starting')
      assert.equal(failed.lastError, null)
      assert.equal(failed.via, null)
      assert.deepEqual(failed.fastLink, { state: 'failed', message: TIMEOUT.message })
      assert.deepEqual(orca.posts.slice(length), [{ event: 'share.changed', payload: failed }])
      await settle()
      assert.deepEqual(await view(), failed)
      assert.equal(cloudflared.stops, 0)

      comeUp(scene, 'cloudflared')
      const live = await hostView(orca, isLive)
      assert.equal(new URL(live.link).origin, ADDRESSES.cloudflared)
      assert.equal(live.via, 'cloudflared')
      assert.deepEqual(live.fastLink, { state: 'none' })
    })

    test('can be tried again, and can fail again', async (t) => {
      const { orca, port, cloudflared, pinggy, retry } = await racing(t)
      pinggy.reject(TIMEOUT)
      await hostView(orca, hasFailed)
      const answer = await useFastLink(orca)
      assert.equal(answer.phase, 'starting')
      assert.deepEqual(answer.fastLink, { state: 'opening' })
      assert.deepEqual(orca.posts.at(-1)!.payload, answer)
      assert.equal(await retry.asked, port)

      retry.reject(DOWN)
      const { phase, fastLink } = await hostView(orca, hasFailed)
      assert.equal(phase, 'starting')
      assert.deepEqual(fastLink, { state: 'failed', message: DOWN.message })
      assert.equal(cloudflared.stops, 0)
    })

    test('can carry the share at the second try', async (t) => {
      const { orca, pinggy, retry, cloudflared } = await racing(t)
      pinggy.reject(TIMEOUT)
      await hostView(orca, hasFailed)
      await useFastLink(orca)
      retry.resolve({ publicUrl: 'https://second.example' })
      const { link, via } = await hostView(orca, isLive)
      assert.equal(new URL(link).origin, 'https://second.example')
      assert.equal(via, 'pinggy')
      assert.equal(cloudflared.stops, 1)
    })

    test('ends a share that asked for nothing else', async (t) => {
      const { orca, pinggy } = await waiting(t, { tunnel: 'pinggy' })
      pinggy.reject(TIMEOUT)
      const { lastError, fastLink } = await hostView(orca, isIdle)
      assert.deepEqual(lastError, { code: TIMEOUT.code, message: TIMEOUT.message })
      assert.deepEqual(fastLink, { state: 'none' })
      assert.equal(pinggy.stops, 1)
    })
  })

  test('goes on when Cloudflare fails, and nothing is shown', async (t) => {
    const scene = await racing(t)
    const { orca, view, cloudflared, pinggy } = scene
    const before = await view()
    const { length } = orca.posts
    cloudflared.reject(DOWN)
    await settle()
    assert.deepEqual(await view(), before)
    assert.equal(orca.posts.length, length)
    assert.equal(pinggy.stops, 0)

    comeUp(scene, 'pinggy')
    const { link, via } = await hostView(orca, isLive)
    assert.equal(new URL(link).origin, ADDRESSES.pinggy)
    assert.equal(via, 'pinggy')
  })

  for (const [first, last] of [
    ['cloudflared', 'pinggy'],
    ['pinggy', 'cloudflared'],
  ] as const) {
    test(`a share ends with the error of ${last} when that fails after ${first}`, async (t) => {
      const scene = await racing(t)
      const { orca, view } = scene
      scene[first].reject(new TunnelError('tunnel-timeout', `${first} failed.`))
      await settle()
      assert.equal((await view()).phase, 'starting')
      scene[last].reject(new TunnelError('tunnel-exited', `${last} failed.`))
      const { lastError, via, fastLink } = await hostView(orca, isIdle)
      assert.deepEqual(lastError, { code: 'tunnel-exited', message: `${last} failed.` })
      assert.equal(via, null)
      assert.deepEqual(fastLink, { state: 'none' })
      assert.ok(scene.cloudflared.stops > 0 && scene.pinggy.stops > 0)
    })
  }

  describe('is refused, and changes nothing,', () => {
    const refused = async (scene: Scene, message: string | RegExp) => {
      const before = await scene.view()
      const { length } = scene.orca.posts
      await assert.rejects(useFastLink(scene.orca), { code: 'conflict', message })
      await settle()
      assert.deepEqual(await scene.view(), before)
      assert.equal(scene.orca.posts.length, length)
    }

    test('without a share, and while one stops', async (t) => {
      const scene = await waiting(t)
      const down = Promise.withResolvers<void>()
      scene.cloudflared.down = down.promise
      const stopping = scene.orca.request('share.stop')
      await refused(scene, 'No share is waiting for its link.')
      down.resolve()
      await stopping
      await refused(scene, 'No share is waiting for its link.')
      assert.equal(scene.pinggy.starts, 0)
    })

    test('once there is a link', async (t) => {
      const scene = await waiting(t)
      comeUp(scene, 'cloudflared')
      await hostView(scene.orca, isLive)
      await refused(scene, 'No share is waiting for its link.')
      assert.equal(scene.cloudflared.stops, 0)
      assert.equal(scene.pinggy.starts, 0)
    })

    test('while Pinggy is opening the link', async (t) => {
      const scene = await racing(t)
      await refused(scene, 'Pinggy is already opening the link.')
      assert.equal(scene.pinggy.stops, 0)
      assert.equal(scene.retry.starts, 0)
    })

    test('while a share that was started with Pinggy is starting', async (t) => {
      const scene = await waiting(t, { tunnel: 'pinggy' })
      await refused(scene, 'Pinggy is already opening the link.')
      assert.equal(scene.pinggy.stops, 0)
      assert.equal(scene.retry.starts, 0)
    })

    test('without ssh', async (t) => {
      const scene = await waiting(t, { ssh: { path: '/nonexistent/ssh', knownHosts: '/keys' } })
      await refused(scene, /\/usr\/bin\/ssh.*Keep waiting for the Cloudflare link\.$/)
      assert.equal(scene.cloudflared.stops, 0)
      assert.equal(scene.pinggy.starts, 0)
    })
  })

  for (const last of ['cloudflared', 'pinggy', 'retry'] as const) {
    test(`a stop waits for every tunnel that was started, ${last} being the last one`, async (t) => {
      const scene = await racing(t)
      const { orca, view } = scene
      scene.pinggy.reject(TIMEOUT)
      await hostView(orca, ({ fastLink }) => fastLink.state === 'failed')
      await useFastLink(orca)
      const gates = (['cloudflared', 'pinggy', 'retry'] as const).map((name) => {
        const gate = Promise.withResolvers<void>()
        scene[name].down = gate.promise
        return { name, ...gate }
      })
      const stopping = orca.request('share.stop')
      for (const { name, resolve } of gates) if (name !== last) resolve()
      await until(() => scene[last].stops > 0, 'the stop')
      await settle()
      assert.equal((await view()).phase, 'stopping')
      gates.find(({ name }) => name === last)!.resolve()
      assert.equal((await stopping).phase, 'idle')
    })
  }

  test('a stop in the same turn as the press never starts Pinggy', async (t) => {
    const { orca, pinggy } = await waiting(t)
    const pressing = useFastLink(orca)
    const stopping = orca.request('share.stop')
    await pressing
    assert.equal((await stopping).phase, 'idle')
    assert.equal(pinggy.starts, 0)
  })

  describe('with the real tunnels, and fake programs', () => {
    /** Cloudflare has no DNS record for its link until `cloudflare.publishes`. */
    async function setUp(t: TestContext, output?: Parameters<typeof fakeSsh>[1]) {
      const cloudflared = await fakeCloudflared(t)
      const program = await fakeSsh(t, output)
      const cloudflare = { publishes: false }
      const ready = { ...INSTALLED, path: cloudflared.path }
      const edge: Edge = {
        resolve: async (hostname) =>
          hostname === PINGGY_HOSTNAME || cloudflare.publishes
            ? { state: 'found', addresses: ['192.0.2.1'] }
            : { state: 'absent' },
        get: (request) =>
          forwardingEdge(request.hostname === HOSTNAME ? cloudflared : program).get(request),
      }
      const orca = fakeOrca()
      const plugin = loadPlugin(orca, {
        binary: {
          state: ready,
          installError: null,
          check: async () => ready,
          install: async () => {},
          onChange: () => {},
        },
        ssh: program.ssh,
        edge,
      })
      t.after(() => plugin.stop('stopped'))
      return { orca, cloudflare, cloudflared, program }
    }

    /** The country the host sees for a guest who says to be in France. */
    async function countryOf(orca: FakeOrca, link: string, port: string) {
      const url = `http://127.0.0.1:${port}/${new URL(link).search}`
      await openGuest(url, { id: guestId(1), headers: { 'CF-IPCountry': 'FR' } })
      const { guests } = await hostView(orca, ({ guests }) => guests.length === 1)
      return guests[0].country
    }
    const portOf = (program: { origin: () => string }) => new URL(program.origin()).port

    test('a guest watches through Pinggy, and a stop leaves no process', async (t) => {
      const { orca, cloudflared, program } = await setUp(t)
      await orca.request('share.start', PUBLIC_START)
      await until(cloudflared.wasStarted)
      await useFastLink(orca)
      const { link, via } = await hostView(orca, isLive)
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
      assert.ok(!log.includes(new URL(link).searchParams.get('k')!))
    })

    test('a stop while both programs run leaves neither', async (t) => {
      const { orca, cloudflared, program } = await setUp(t, { stdout: '' })
      await orca.request('share.start', PUBLIC_START)
      await until(cloudflared.wasStarted)
      await useFastLink(orca)
      await until(program.wasStarted)
      assert.equal(cloudflared.isRunning(), true)
      assert.equal(program.isRunning(), true)
      assert.equal((await orca.request('share.stop')).phase, 'idle')
      assert.equal(cloudflared.isRunning(), false)
      assert.equal(program.isRunning(), false)
    })

    test('a server with another host key leaves the wait for Cloudflare, which goes live', async (t) => {
      const { orca, cloudflare, cloudflared, program } = await setUp(t, {
        stdout: '',
        stderr: SSH_OUTPUT.wrongKey,
        then: 'exit 255',
      })
      await orca.request('share.start', PUBLIC_START)
      await until(cloudflared.wasStarted)
      await useFastLink(orca)
      const { phase, fastLink } = await hostView(
        orca,
        (view): view is FailedView => view.fastLink.state === 'failed',
      )
      assert.equal(phase, 'starting')
      assert.match(fastLink.message, /did not show the key this plugin expects/)
      assert.equal(cloudflared.isRunning(), true)
      assert.equal(program.isRunning(), false)

      cloudflare.publishes = true
      const { link, via } = await hostView(orca, isLive)
      assert.equal(via, 'cloudflared')
      assert.equal(new URL(link).hostname, HOSTNAME)
      await orca.request('share.stop')
      assert.equal(cloudflared.isRunning(), false)
      assert.doesNotMatch(orca.logs.join('\n') + fastLink.message, HOST_IDENTITY)
    })

    test('share.start can ask for Pinggy', async (t) => {
      const { orca, cloudflared } = await setUp(t)
      const { via, link } = await startShare(orca, { ...PUBLIC_START, tunnel: 'pinggy' })
      assert.equal(via, 'pinggy')
      assert.equal(new URL(link!).hostname, PINGGY_HOSTNAME)
      assert.equal(cloudflared.wasStarted(), false)
    })

    describe('the country that a request claims', () => {
      test('is shown when Cloudflare relays it', async (t) => {
        const { orca, cloudflare, cloudflared } = await setUp(t)
        cloudflare.publishes = true
        const { link } = await startShare(orca, PUBLIC_START)
        assert.equal(await countryOf(orca, link!, portOf(cloudflared)), 'FR')
      })

      test('is not shown on this computer', async (t) => {
        const { orca } = await setUp(t)
        const { link } = await startShare(orca, START)
        assert.equal(await countryOf(orca, link!, new URL(link!).port), null)
      })

      test('is not shown when Pinggy was faster than Cloudflare', async (t) => {
        const { orca, cloudflared, program } = await setUp(t)
        await orca.request('share.start', PUBLIC_START)
        await until(cloudflared.wasStarted)
        await useFastLink(orca)
        const { link } = await hostView(orca, isLive)
        assert.equal(await countryOf(orca, link, portOf(program)), null)
      })

      test('is shown when Cloudflare was faster than Pinggy, whose ssh is gone', async (t) => {
        const { orca, cloudflare, cloudflared, program } = await setUp(t, { stdout: '' })
        await orca.request('share.start', PUBLIC_START)
        await until(cloudflared.wasStarted)
        await useFastLink(orca)
        await until(program.wasStarted)
        cloudflare.publishes = true
        const { link, via } = await hostView(orca, isLive)
        assert.equal(via, 'cloudflared')
        assert.equal(await countryOf(orca, link, portOf(cloudflared)), 'FR')
        await until(() => !program.isRunning(), 'ssh to be gone')
      })
    })
  })
})
