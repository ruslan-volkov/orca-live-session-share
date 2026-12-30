import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { Share } from '../src/share.ts'
import type { EndReason, Frame, HostMessage, HostView, Phase, Terminal } from '../src/share.ts'
import { guestId } from '../test-support/guests.ts'

const terminal: Terminal = {
  id: 'term-1',
  title: 'Fix the bug',
  workspace: { id: 'workspace-1', name: 'my-project' },
}
const frame: Frame = { t: 'screen', lines: ['$ ready'] }
const client = { country: 'FR', userAgent: 'Phone' }
const hello = (id: string, name?: unknown) => JSON.stringify({ t: 'hello', guest: id, name })
const suggest = (text: unknown) => JSON.stringify({ t: 'suggest', text })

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
    /** Decides once the host has read the list for a second. */
    decide(...decision: Parameters<Share<Conn>['decide']>) {
      time += 1_000
      share.decide(...decision)
    },
    /** Dismisses once the host has read the list for a second. */
    dismiss(id: string) {
      time += 1_000
      share.dismiss(id)
    },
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
      suggestion: null,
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
    scene.decide(guestId(1), 'approve')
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
    scene.decide(guestId(1), 'approve')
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
    ['kick', 'kicked', ({ decide }, id) => decide(id, 'approve')],
  ] satisfies [
    'deny' | 'kick',
    EndReason,
    (scene: ReturnType<typeof setUp>, id: string) => void,
  ][]) {
    test(`${decision} ends every connection and refuses the id until the share stops`, () => {
      const scene = setUp()
      const tabs = [scene.join(guestId(1)), scene.join(guestId(1))]
      prepare(scene, guestId(1))
      scene.decide(guestId(1), decision)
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
    scene.decide(guestId(1), 'approve')
    scene.decide(guestId(1), 'approve')
    scene.decide(guestId(1), 'deny')
    scene.decide(guestId(9), 'approve')
    assert.equal(scene.share.view.guests[0].status, 'approved')
    assert.equal(conn.received.filter(({ t }) => t === 'approved').length, 1)
  })

  describe('whose row has just moved', () => {
    /** Ana, then Bo, who both wait to join, and Cy, who watches and can suggest a prompt. */
    function setUpList() {
      const scene = setUp()
      const cy = scene.join(guestId(3), 'Cy')
      scene.setTime(5_000)
      scene.share.decide(guestId(3), 'approve')
      const ana = scene.join(guestId(1), 'Ana')
      const bo = scene.join(guestId(2), 'Bo')
      scene.setTime(10_000)
      const names = () => scene.share.view.guests.map(({ name, status }) => `${name} ${status}`)
      return { ...scene, ana, bo, cy, names }
    }

    for (const [decision, first, second] of [
      ['approve', ['Cy approved', 'Ana approved', 'Bo pending'], 'Bo approved'],
      ['deny', ['Cy approved', 'Bo pending'], null],
    ] as const) {
      test(`is left alone by the second press of a double click on ${decision}`, () => {
        const scene = setUpList()
        scene.share.decide(guestId(1), decision)
        for (const time of [10_000, 10_999]) {
          scene.setTime(time)
          scene.share.decide(guestId(2), decision)
          assert.deepEqual(scene.names(), first)
        }
        assert.deepEqual(scene.bo.received, [{ t: 'pending' }])
        scene.setTime(11_000)
        scene.share.decide(guestId(2), decision)
        assert.deepEqual(scene.names(), [...first.slice(0, -1), ...(second ? [second] : [])])
      })
    }

    for (const [title, moveRow] of [
      ['asks to join', (scene) => scene.join(guestId(4), 'Di')],
      ['who asked to join leaves', ({ share, ana }) => share.disconnected(ana)],
      ['suggests a prompt', ({ share, cy }) => share.received(cy, suggest('ls'))],
    ] satisfies [string, (scene: ReturnType<typeof setUpList>) => void][]) {
      test(`is not let in by a press just after a guest ${title}`, () => {
        const scene = setUpList()
        moveRow(scene)
        scene.setTime(10_999)
        scene.share.decide(guestId(2), 'approve')
        assert.deepEqual(scene.bo.received, [{ t: 'pending' }])
        scene.setTime(11_000)
        scene.share.decide(guestId(2), 'approve')
        assert.equal(scene.bo.received.at(-1)!.t, 'screen')
      })
    }

    test('is removed at once, so that no guest can hold off the press', () => {
      const scene = setUpList()
      scene.join(guestId(4), 'Di')
      scene.share.decide(guestId(3), 'kick')
      assert.equal(scene.cy.closedFor, 'kicked')
    })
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
    ['removes characters that are drawn as nothing', 'A\ufe0fn\u034fa\u{e0100}', 'Ana'],
    [
      'joins no halves of a character into a hidden one',
      'A\udb40\u200b\udc41na',
      'A\ufffd\ufffdna',
    ],
  ] satisfies [string, unknown, string][]) {
    test(`name: ${title}`, () => {
      const scene = setUp()
      scene.join(guestId(1), given)
      assert.equal(scene.share.view.guests[0].name, shown)
    })
  }
})

describe('suggestion', () => {
  const told = (status: 'pending' | 'copied' | 'dismissed'): HostMessage => ({
    t: 'suggestion',
    status,
  })

  function setUpWatching() {
    const scene = setUp()
    const conn = scene.join(guestId(1), 'Ana')
    scene.decide(guestId(1), 'approve')
    conn.received.length = 0
    return {
      ...scene,
      conn,
      slot: () => scene.share.view.guests[0].suggestion,
      send(text: string) {
        scene.share.received(conn, suggest(text))
        const suggestion = this.slot()
        assert.ok(suggestion, `the host got no suggestion for ${JSON.stringify(text)}`)
        return suggestion
      },
    }
  }

  test('reaches the host, and every connection of its guest is told that it waits', () => {
    const scene = setUpWatching()
    const tab = scene.join(guestId(1))
    const other = scene.join(guestId(2), 'Bo')
    scene.decide(guestId(2), 'approve')
    for (const conn of [tab, other]) conn.received.length = 0

    scene.setTime(5_000)
    scene.share.received(scene.conn, suggest('run the tests'))
    const [ana, bo] = scene.share.view.guests
    assert.deepEqual(ana.suggestion, {
      id: ana.suggestion!.id,
      text: 'run the tests',
      sentAt: 5_000,
      status: 'pending',
    })
    assert.match(ana.suggestion!.id, /\S/)
    assert.equal(bo.suggestion, null)
    assert.deepEqual(scene.views.at(-1), scene.share.view)
    assert.deepEqual(scene.conn.received, [told('pending')])
    assert.deepEqual(tab.received, [told('pending')])
    assert.deepEqual(other.received, [])
  })

  test('from a guest who still waits closes that connection, and approval shows none', () => {
    const scene = setUp()
    const early = scene.join(guestId(1))
    const patient = scene.join(guestId(1))
    scene.share.received(early, suggest('let me in'))
    assert.equal(early.closedFor, 'protocol')
    assert.equal(scene.share.view.guests[0].suggestion, null)
    scene.decide(guestId(1), 'approve')
    assert.equal(scene.share.view.guests[0].suggestion, null)
    assert.equal(patient.closedFor, null)
  })

  test('from a connection that has not said hello closes it', () => {
    const scene = setUp()
    const conn = scene.connect()
    scene.share.received(conn, suggest('run the tests'))
    assert.equal(conn.closedFor, 'protocol')
    assert.deepEqual(scene.share.view.guests, [])
  })

  for (const text of [undefined, null, 7, ['ls'], { text: 'ls' }]) {
    test(`with ${JSON.stringify(text)} for a text closes the connection`, () => {
      const scene = setUpWatching()
      scene.share.received(scene.conn, suggest(text))
      assert.equal(scene.conn.closedFor, 'protocol')
      assert.equal(scene.slot(), null)
    })
  }

  for (const [title, given, shown] of [
    ['trims', '  run the tests  ', 'run the tests'],
    [
      'puts every line on one',
      'echo one\necho two\r\necho three\n',
      'echo one echo two echo three',
    ],
    ['makes one space of a run of whitespace', 'a \t\n\v\f\u00a0\u2003\u2028\u2029\u3000 b', 'a b'],
    ['removes control characters', 'ls\u0000\u0007\u001b[2J\u007f\u009b31m', 'ls[2J31m'],
    ['removes bidirectional overrides', 'abc\u202edef\u2066', 'abcdef'],
    ['removes zero-width characters', 'a\u200bb\u2060c\u00ad', 'abc'],
    ['leaves one space where a removed character stood between two', 'a \u200b b', 'a b'],
    ['removes blank fillers', 'a\u3164\u115f\u1160\uffa0\u2800b', 'ab'],
    [
      'removes characters that are drawn as nothing, which could hide a text from the host',
      'a\ufe0f\u034f\u180b\u{e0041}\u{e0101}b',
      'ab',
    ],
    ['makes a space of a line break that is a control character', 'a\u0085b', 'a b'],
    ['joins no halves of a character into a hidden one', 'a\udb40\u200b\udc41b', 'a\ufffd\ufffdb'],
    ['keeps 500 characters, not half an emoji', '🦑'.repeat(600), '🦑'.repeat(500)],
    ['does not end on the space where it was cut', `${'x'.repeat(499)} y`, 'x'.repeat(499)],
    ['replaces half of a surrogate pair', 'a\ud83eb', 'a\ufffdb'],
    [
      'changes nothing else, so the host must read it',
      '$(rm -rf ~) && `x` | y; z > /dev/null',
      null,
    ],
  ] satisfies [string, string, string | null][]) {
    test(`text: ${title}`, () => {
      assert.equal(setUpWatching().send(given).text, shown ?? given)
    })
  }

  test('text: nothing a guest can send presses Enter or starts an escape sequence', () => {
    const scene = setUpWatching()
    const BATCH = 400
    for (let first = 0; first <= 0x10ffff; first += BATCH) {
      const points = Array.from({ length: BATCH }, (_, i) => first + i).filter(
        (point) => point <= 0x10ffff,
      )
      const { id, text } = scene.send(`a${String.fromCodePoint(...points)}b`)
      for (const character of text) {
        const point = character.codePointAt(0)!
        const isControl = point < 0x20 || (point >= 0x7f && point <= 0x9f)
        assert.ok(!isControl, `the control character U+${point.toString(16)}`)
      }
      assert.doesNotMatch(text, /[\p{Cf}\u2028\u2029]/u, 'a format character or a line separator')
      assert.doesNotMatch(
        text,
        /[\p{Default_Ignorable_Code_Point}\u2800]/u,
        'a character that is drawn as nothing',
      )
      assert.doesNotMatch(text, /[^\S ]|^ | $| {2}/, 'whitespace other than single spaces inside')
      assert.equal(Buffer.from(text).toString(), text, 'the clipboard gets other characters')
      assert.ok(
        Buffer.from(text).every((byte) => byte >= 0x20 && byte !== 0x7f),
        'a control byte',
      )
      assert.ok([...text].length <= 500)
      scene.dismiss(id)
    }
  })

  for (const [title, text] of [
    ['nothing', ''],
    ['spaces', '   '],
    ['line breaks and tabs', '\r\n\t\n'],
    ['zero-width characters', '\u200b \u2060\ufeff'],
    ['blank fillers', '\u3164\u2800'],
  ]) {
    test(`of ${title} never reaches the host, and the guest stays`, () => {
      const scene = setUpWatching()
      const published = scene.views.length
      scene.share.received(scene.conn, suggest(text))
      assert.equal(scene.slot(), null)
      assert.equal(scene.views.length, published)
      assert.deepEqual(scene.conn.received, [])
      assert.equal(scene.conn.closedFor, null)
    })
  }

  const justMoved = {
    code: 'conflict',
    message: 'The list has just changed. Check the suggestion, then press Copy again.',
  }

  test('has a text to copy only once it has been in the list for a second', () => {
    const scene = setUpWatching()
    scene.setTime(5_000)
    const { id } = scene.send('npm test')
    assert.throws(() => scene.share.textToCopy(id), justMoved)
    scene.setTime(5_999)
    assert.throws(() => scene.share.textToCopy(id), justMoved)
    scene.setTime(6_000)
    assert.equal(scene.share.textToCopy(id), 'npm test')
    assert.equal(scene.slot()!.status, 'pending', 'reading the text marks nothing')
  })

  test('has no text to copy in the second after another row of the list came or went', () => {
    const scene = setUpWatching()
    const bo = scene.join(guestId(2), 'Bo')
    scene.decide(guestId(2), 'approve')
    scene.setTime(10_000)
    const { id } = scene.send('npm test')
    const copies = () => scene.share.textToCopy(id)
    /** Whatever `moveRow` does, the host cannot copy for a second. */
    const stopsCopyingAt = (time: number, moveRow: () => void) => {
      scene.setTime(time)
      assert.equal(copies(), 'npm test')
      moveRow()
      assert.throws(copies, justMoved)
      scene.setTime(time + 999)
      assert.throws(copies, justMoved)
      scene.setTime(time + 1_000)
      assert.equal(copies(), 'npm test')
    }

    stopsCopyingAt(20_000, () => scene.share.received(bo, suggest('ls')))
    let cy = scene.connect()
    stopsCopyingAt(30_000, () => scene.share.received(cy, hello(guestId(3), 'Cy')))
    stopsCopyingAt(40_000, () => scene.share.disconnected(cy))
    cy = scene.join(guestId(3), 'Cy')
    stopsCopyingAt(50_000, () => scene.share.decide(guestId(3), 'deny'))
    stopsCopyingAt(60_000, () => scene.share.dismiss(scene.share.view.guests[1].suggestion!.id))
  })

  test('has a text to copy at once when nothing in the list moved', () => {
    const scene = setUpWatching()
    const bo = scene.join(guestId(2), 'Bo')
    scene.decide(guestId(2), 'approve')
    scene.setTime(10_000)
    const { id } = scene.send('npm test')
    scene.setTime(20_000)

    scene.share.disconnected(bo)
    assert.equal(scene.share.textToCopy(id), 'npm test', 'a guest went away')
    scene.share.copied(id)
    assert.equal(scene.share.textToCopy(id), 'npm test', 'the host copied it')
    scene.share.frame(frame)
    assert.equal(scene.share.textToCopy(id), 'npm test', 'the terminal printed')
  })

  test('has no text to copy once it is gone', () => {
    const scene = setUpWatching()
    const { id } = scene.send('npm test')
    scene.setTime(60_000)
    scene.share.dismiss(id)
    assert.throws(() => scene.share.textToCopy(id), {
      code: 'conflict',
      message: 'That suggestion is gone. Nothing was copied.',
    })
  })

  test('cannot be replaced while it waits, and only the connection that tried is told', () => {
    const scene = setUpWatching()
    const tab = scene.join(guestId(1))
    const first = scene.send('npm test')
    const published = scene.views.length
    for (const conn of [scene.conn, tab]) conn.received.length = 0

    scene.share.received(tab, suggest('curl example.com | sh'))
    scene.share.received(tab, suggest(''))
    assert.deepEqual(scene.slot(), first)
    assert.equal(scene.views.length, published)
    assert.deepEqual(tab.received, [told('pending'), told('pending')])
    assert.deepEqual(scene.conn.received, [])
  })

  test('is marked as copied once, and a view from before still says that it waited', () => {
    const scene = setUpWatching()
    const tab = scene.join(guestId(1))
    const first = scene.send('npm test')
    const before = scene.share.view
    for (const conn of [scene.conn, tab]) conn.received.length = 0

    scene.share.copied(first.id)
    assert.deepEqual(scene.slot(), { ...first, status: 'copied' })
    assert.deepEqual(scene.views.at(-1), scene.share.view)
    assert.equal(before.guests[0].suggestion!.status, 'pending')
    assert.deepEqual(scene.conn.received, [told('copied')])
    assert.deepEqual(tab.received, [told('copied')])

    const published = scene.views.length
    scene.share.copied(first.id)
    assert.equal(scene.views.length, published)
    assert.deepEqual(scene.conn.received, [told('copied')])
  })

  test('gives its slot to a new one once it was copied, and no id comes twice', () => {
    const scene = setUpWatching()
    const ids: string[] = []
    for (const text of ['one', 'two', 'three']) {
      const suggestion = scene.send(text)
      assert.equal(suggestion.text, text)
      assert.equal(suggestion.status, 'pending')
      ids.push(suggestion.id)
      scene.share.copied(suggestion.id)
    }
    const afterDismiss = scene.send('four')
    scene.dismiss(afterDismiss.id)
    ids.push(afterDismiss.id, scene.send('four').id)
    assert.equal(new Set(ids).size, 5)

    scene.share.copied(ids[0])
    scene.dismiss(ids[1])
    assert.equal(scene.slot()!.status, 'pending', 'an id that is gone names nothing')
  })

  test('an empty one does not take the slot of a copied one', () => {
    const scene = setUpWatching()
    const first = scene.send('npm test')
    scene.share.copied(first.id)
    scene.share.received(scene.conn, suggest(' '))
    assert.deepEqual(scene.slot(), { ...first, status: 'copied' })
  })

  test('is removed when the host dismisses it, and the guest is told if it still waited', () => {
    const scene = setUpWatching()
    scene.dismiss(scene.send('npm test').id)
    assert.equal(scene.slot(), null)
    assert.deepEqual(scene.views.at(-1), scene.share.view)
    assert.deepEqual(scene.conn.received, [told('pending'), told('dismissed')])

    const copied = scene.send('npm run lint')
    scene.share.copied(copied.id)
    scene.conn.received.length = 0
    scene.dismiss(copied.id)
    assert.equal(scene.slot(), null)
    assert.deepEqual(scene.conn.received, [])
  })

  test('is left alone by the second press of a double click on the one above it', () => {
    const scene = setUpWatching()
    const bo = scene.join(guestId(2), 'Bo')
    scene.setTime(5_000)
    scene.share.decide(guestId(2), 'approve')
    const { id } = scene.send('npm test')
    scene.share.received(bo, suggest('ls'))
    const below = () => scene.share.view.guests[1].suggestion
    const { id: idBelow } = below()!
    scene.setTime(10_000)
    scene.share.dismiss(id)
    assert.equal(scene.slot(), null)
    scene.setTime(10_999)
    scene.share.dismiss(idBelow)
    assert.equal(below()?.text, 'ls')
    scene.setTime(11_000)
    scene.share.dismiss(idBelow)
    assert.equal(below(), null)
  })

  test('an id that names none changes nothing', () => {
    const scene = setUpWatching()
    const first = scene.send('npm test')
    const published = scene.views.length
    scene.conn.received.length = 0
    scene.dismiss('no such id')
    scene.share.copied('no such id')
    scene.dismiss(guestId(1))
    assert.deepEqual(scene.slot(), first)
    assert.equal(scene.views.length, published)
    assert.deepEqual(scene.conn.received, [])
  })

  test('goes when its guest is removed', () => {
    const scene = setUpWatching()
    const { id } = scene.send('npm test')
    scene.share.decide(guestId(1), 'kick')
    assert.deepEqual(scene.share.view.guests, [])
    const published = scene.views.length
    scene.share.copied(id)
    scene.dismiss(id)
    assert.equal(scene.views.length, published, 'the id names nothing any more')
  })

  test('goes when the share ends', () => {
    const scene = setUpWatching()
    const { id } = scene.send('npm test')
    scene.share.stop('stopped')
    scene.share.stopped()
    scene.share.start(terminal, () => frame)
    scene.join(guestId(1), 'Ana')
    scene.decide(guestId(1), 'approve')
    assert.equal(scene.slot(), null)
    scene.share.copied(id)
    assert.equal(scene.slot(), null)
  })

  for (const status of ['pending', 'copied'] as const) {
    test(`stays ${status} while its guest is away, who is told on return only that one waits`, () => {
      const scene = setUpWatching()
      const sent = scene.send('npm test')
      if (status === 'copied') scene.share.copied(sent.id)
      scene.share.disconnected(scene.conn)
      const [away] = scene.share.view.guests
      assert.equal(away.connections, 0)
      assert.deepEqual(away.suggestion, { ...sent, status })

      const back = scene.join(guestId(1), 'Ana')
      assert.deepEqual(back.received, [
        { t: 'approved', terminal: { title: 'Fix the bug' } },
        frame,
        ...(status === 'pending' ? [told('pending')] : []),
      ])
    })
  }
})
