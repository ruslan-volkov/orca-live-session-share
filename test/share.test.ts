import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Share } from '../src/share.ts'
import type { EndReason, Frame, HostMessage, HostView, Phase } from '../src/share.ts'
import { guestId } from '../test-support/guests.ts'

const terminal = { id: 'term-1', title: 'Fix the bug' }
const frame: Frame = { t: 'screen', lines: ['$ ready'] }
const client = { country: 'FR', userAgent: 'Phone' }
const hello = (id: string, name?: unknown) => JSON.stringify({ t: 'hello', guest: id, name })

type Conn = { received: HostMessage[]; closedFor: EndReason | 'protocol' | null }

/** A share whose guests are plain objects that record what reached them. */
function setUp({ phase = 'live' }: { phase?: Phase } = {}) {
  const views: HostView[] = []
  let time = 1_000
  const share = new Share<Conn>(
    {
      send: (conn, message) => conn.received.push(message),
      close: (conn, reason) => (conn.closedFor = reason),
      changed: (view) => views.push(view),
    },
    { now: () => time },
  )
  if (phase !== 'idle') share.start(terminal, () => frame)
  if (phase === 'live') share.ready('http://host/?k=token')
  return {
    share,
    views,
    setTime: (value: number) => (time = value),
    connect() {
      const conn: Conn = { received: [], closedFor: null }
      share.connected(conn, client)
      return conn
    },
    join(id: string, name?: unknown) {
      const conn = this.connect()
      share.received(conn, hello(id, name))
      return conn
    },
  }
}

describe('phase', () => {
  test('goes idle, starting, live, stopping, idle and publishes each step', () => {
    const { share, views, setTime } = setUp({ phase: 'idle' })
    assert.equal(share.view.phase, 'idle')
    share.start(terminal, () => null)
    setTime(9_000)
    share.ready('http://host/?k=token')
    share.stop('stopped')
    share.stopped()
    const starting = {
      phase: 'starting',
      terminal,
      link: null,
      requestedAt: 1_000,
      startedAt: null,
      lastError: null,
      guests: [],
    }
    assert.deepEqual(views, [
      starting,
      { ...starting, phase: 'live', link: 'http://host/?k=token', startedAt: 9_000 },
      { ...starting, phase: 'stopping', startedAt: 9_000 },
      { ...starting, phase: 'idle', terminal: null, requestedAt: null },
    ])
  })

  test('refuses a step the phase does not allow', () => {
    const { share } = setUp({ phase: 'live' })
    assert.throws(() => share.start(terminal, () => null), { code: 'conflict' })
    assert.throws(() => share.ready('http://other/'), { code: 'conflict' })
    assert.throws(() => share.stopped(), { code: 'conflict' })
    assert.equal(share.view.phase, 'live')
  })

  for (const phase of ['starting', 'live'] as const) {
    test(`a failure while ${phase} ends idle with the error, until the next start`, () => {
      const { share } = setUp({ phase })
      const error = { code: 'tunnel-exited', message: 'The tunnel went down.' }
      share.stop('error', error)
      assert.equal(share.view.phase, 'stopping')
      share.stopped()
      assert.equal(share.view.phase, 'idle')
      assert.deepEqual(share.view.lastError, error)
      share.start(terminal, () => null)
      assert.equal(share.view.lastError, null)
    })
  }

  test('a connection outside a share is ended and never joins the next one', () => {
    const { share, connect } = setUp({ phase: 'idle' })
    const conn = connect()
    assert.deepEqual(conn.received, [{ t: 'ended', reason: 'stopped' }])
    share.start(terminal, () => frame)
    share.received(conn, hello(guestId(1), 'Ana'))
    assert.deepEqual(share.view.guests, [])
  })
})

describe('guest', () => {
  test('waits, is approved, and is listed with what the host needs to decide', () => {
    const scene = setUp()
    const conn = scene.join(guestId(1), 'Ana')
    assert.deepEqual(conn.received, [{ t: 'pending' }])
    const listed = {
      id: guestId(1),
      name: 'Ana',
      status: 'pending',
      requestedAt: 1_000,
      approvedAt: null,
      connections: 1,
      country: 'FR',
      userAgent: 'Phone',
    }
    assert.deepEqual(scene.share.view.guests, [listed])

    scene.setTime(2_000)
    scene.share.decide(guestId(1), 'approve')
    assert.deepEqual(conn.received.slice(1), [
      { t: 'approved', terminal: { title: 'Fix the bug' } },
      frame,
    ])
    assert.deepEqual(scene.share.view.guests, [
      { ...listed, status: 'approved', approvedAt: 2_000 },
    ])
  })

  test('sends frames to approved guests only', () => {
    const scene = setUp()
    const approved = scene.join(guestId(1))
    const pending = scene.join(guestId(2))
    const silent = scene.connect()
    scene.share.decide(guestId(1), 'approve')
    const next: Frame = { t: 'screen', lines: ['$ next'] }
    scene.share.frame(next)
    assert.deepEqual(approved.received.at(-1), next)
    assert.deepEqual(pending.received, [{ t: 'pending' }])
    assert.deepEqual(silent.received, [])
  })

  test('leaves the list when a pending guest closes its last connection', () => {
    const scene = setUp()
    const first = scene.join(guestId(1))
    const second = scene.join(guestId(1))
    scene.share.disconnected(first)
    assert.equal(scene.share.view.guests[0].connections, 1)
    scene.share.disconnected(second)
    assert.deepEqual(scene.share.view.guests, [])
  })

  test('stays approved at zero connections and resumes without asking', () => {
    const scene = setUp()
    const conn = scene.join(guestId(1), 'Ana')
    scene.share.decide(guestId(1), 'approve')
    scene.share.disconnected(conn)
    const [away] = scene.share.view.guests
    assert.equal(away.status, 'approved')
    assert.equal(away.connections, 0)

    const back = scene.join(guestId(1), 'Somebody else')
    assert.deepEqual(
      back.received.map(({ t }) => t),
      ['approved', 'screen'],
    )
    const [guest] = scene.share.view.guests
    assert.equal(guest.connections, 1)
    assert.equal(guest.name, 'Ana', 'the name the host approved does not change')
  })

  for (const [decision, reason, prepare] of [
    ['deny', 'denied', () => {}],
    ['kick', 'kicked', (share, id) => share.decide(id, 'approve')],
  ] satisfies ['deny' | 'kick', EndReason, (share: Share<Conn>, id: string) => void][]) {
    test(`${decision} ends every connection and refuses the id until the share stops`, () => {
      const scene = setUp()
      const tabs = [scene.join(guestId(1)), scene.join(guestId(1))]
      prepare(scene.share, guestId(1))
      scene.share.decide(guestId(1), decision)
      for (const tab of [...tabs, scene.join(guestId(1))]) {
        assert.deepEqual(tab.received.at(-1), { t: 'ended', reason })
        assert.equal(tab.closedFor, reason)
      }
      assert.deepEqual(scene.share.view.guests, [])

      scene.share.stop('stopped')
      scene.share.stopped()
      scene.share.start(terminal, () => frame)
      assert.deepEqual(scene.join(guestId(1)).received, [{ t: 'pending' }])
    })
  }

  test('ignores a decision its status does not allow', () => {
    const scene = setUp()
    const conn = scene.join(guestId(1))
    scene.share.decide(guestId(1), 'kick')
    assert.equal(scene.share.view.guests[0].status, 'pending')
    scene.share.decide(guestId(1), 'approve')
    scene.share.decide(guestId(1), 'approve')
    scene.share.decide(guestId(1), 'deny')
    scene.share.decide(guestId(9), 'approve')
    assert.equal(scene.share.view.guests[0].status, 'approved')
    assert.equal(conn.received.filter(({ t }) => t === 'approved').length, 1)
  })
})

describe('hello', () => {
  for (const [title, text] of [
    ['text that is not JSON', 'hello'],
    ['another message type', JSON.stringify({ t: 'input', guest: guestId(1) })],
    ['JSON that is not an object', 'null'],
    ['a missing guest id', JSON.stringify({ t: 'hello', name: 'Ana' })],
    ['an uppercase guest id', hello('A'.repeat(32), 'Ana')],
    ['a guest id of the wrong length', hello('a'.repeat(33), 'Ana')],
  ]) {
    test(`${title} closes the connection`, () => {
      const scene = setUp()
      const conn = scene.connect()
      scene.share.received(conn, text)
      assert.equal(conn.closedFor, 'protocol')
      assert.deepEqual(scene.share.view.guests, [])
    })
  }

  test('a second message closes the connection and lists it as gone', () => {
    const scene = setUp()
    const conn = scene.join(guestId(1))
    scene.share.received(conn, hello(guestId(2)))
    assert.equal(conn.closedFor, 'protocol')
    assert.deepEqual(scene.share.view.guests, [])
  })

  for (const [title, given, shown] of [
    ['trims', '  Ana  ', 'Ana'],
    ['removes control characters', 'A\u0000n\u001b[31ma\n', 'An[31ma'],
    ['removes bidirectional overrides', 'Ana\u202egnp', 'Anagnp'],
    ['keeps 32 characters, not half an emoji', '🦑'.repeat(40), '🦑'.repeat(32)],
    ['removes zero-width characters', 'A\u200bn\u2060a\u00ad', 'Ana'],
    ['removes the Arabic letter mark', 'Ana\u061c', 'Ana'],
    ['falls back when empty', ' \t ', 'Guest'],
    ['falls back when only zero-width characters are left', '\u200b\u200d\u2060', 'Guest'],
    ['falls back when only blank fillers are left', '\u3164\u115f\u1160\uffa0\u2800', 'Guest'],
    ['falls back when missing', undefined, 'Guest'],
    ['falls back when it is not text', { a: 1 }, 'Guest'],
  ] satisfies [string, unknown, string][]) {
    test(`name: ${title}`, () => {
      const scene = setUp()
      scene.join(guestId(1), given)
      assert.equal(scene.share.view.guests[0].name, shown)
    })
  }
})
