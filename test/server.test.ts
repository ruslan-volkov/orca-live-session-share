import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import net from 'node:net'
import { describe, test } from 'node:test'
import { createKeyPair } from '../src/seal.ts'
import type { Seal } from '../src/seal.ts'
import { createShareServer } from '../src/server.ts'
import type { GuestConnection } from '../src/server.ts'
import type { EndReason, Share } from '../src/share.ts'
import { createLocalTunnel, PROOF_HEADER } from '../src/tunnel.ts'
import {
  agreeWithHost,
  clientFrame,
  guestId,
  OPCODE,
  openGuest,
  openRawGuest,
  socketUrl,
  upgradeStatus,
} from '../test-support/guests.ts'
import type { Guest, RawGuest } from '../test-support/guests.ts'
import { hostView, INSTALLED, liveShare, startShare, tunnelKind } from '../test-support/orca.ts'
import type { FakeOrca } from '../test-support/orca.ts'

const APPROVED = { t: 'approved', terminal: { title: 'Fix the bug' } }
const TAG_BYTES = 16
const SEAL_BYTES = 12 + TAG_BYTES
const HELLO = JSON.stringify({ t: 'hello', guest: guestId(1), name: 'Ana' })
const PENDING_SUGGESTION = { t: 'suggestion', status: 'pending' }
const suggest = (text: string) => JSON.stringify({ t: 'suggest', text })
const screen = (...lines: string[]) => ({ t: 'screen', lines })

/** The same address with another token, or with none. */
function withToken(link: string, token: string | null) {
  const url = new URL(link)
  if (token === null) url.searchParams.delete('k')
  else url.searchParams.set('k', token)
  return url
}

async function join(link: string, id: string, name?: string) {
  const guest = await openGuest(link, { id, name })
  assert.deepEqual(await guest.next(), { t: 'pending' })
  return guest
}

/** A guest who is approved and already has the current screen. */
async function joinApproved(orca: FakeOrca, link: string, id: string, name?: string) {
  const guest = await join(link, id, name)
  await orca.request('guest.approve', { id })
  assert.deepEqual(await guest.next(), APPROVED)
  assert.equal((await guest.next()).t, 'screen')
  return guest
}

async function assertEnded(guest: Guest, reason: EndReason) {
  assert.deepEqual(await guest.next(), { t: 'ended', reason })
  await guest.closed()
}

async function assertRefused(link: string, id: string, reason: EndReason) {
  await assertEnded(await openGuest(link, { id }), reason)
}

describe('token', () => {
  test('the link opens the guest page', async (t) => {
    const { link } = await liveShare(t)
    assert.match(link, /^http:\/\/127\.0\.0\.1:\d+\/\?k=[0-9a-f]{48}$/)
    const response = await fetch(link)
    assert.equal(response.status, 200)
    assert.match(await response.text(), /<title>Live Session Share<\/title>/)
  })

  for (const [title, change] of [
    ['no token', () => null],
    ['an empty token', () => ''],
    [
      'a wrong token of the right length',
      (token) => token.replace(/^./, (c) => (c === '0' ? '1' : '0')),
    ],
    ['a token of another length', (token) => token.slice(1)],
    ['a token with the right character count but more bytes', (token) => `é${token.slice(1)}`],
  ] satisfies [string, (token: string) => string | null][]) {
    test(`${title} gives 404 and no upgrade`, async (t) => {
      const { link } = await liveShare(t)
      const url = withToken(link, change(new URL(link).searchParams.get('k')!))
      assert.equal((await fetch(url)).status, 404)
      assert.equal(await upgradeStatus(socketUrl(url)), 404)
      const socket = new WebSocket(socketUrl(url))
      const { code } = await new Promise<CloseEvent>((resolve) =>
        socket.addEventListener('close', resolve),
      )
      assert.equal(code, 1006)
    })
  }

  test('a valid token opens only the page and the socket', async (t) => {
    const { link } = await liveShare(t)
    const at = (pathname: string, url = link) => Object.assign(new URL(url), { pathname })
    const socket = socketUrl(link)
    assert.equal(await upgradeStatus(socket), 101)
    assert.equal(await upgradeStatus(at('/', socket)), 404)
    assert.equal(await upgradeStatus(socket, { 'Sec-WebSocket-Version': '8' }), 404)
    assert.equal((await fetch(at('/ws'))).status, 404)
    assert.equal((await fetch(at('/src/worker.ts'))).status, 404)
    assert.equal((await fetch(link, { method: 'POST', body: 'x' })).status, 404)
  })

  test('a malformed request target gives 404 and leaves the share running', async (t) => {
    const { link } = await liveShare(t)
    const socket = net.connect(Number(new URL(link).port), '127.0.0.1')
    await once(socket, 'connect')
    socket.write('GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n')
    const [reply] = await once(socket, 'data')
    assert.match(reply.toString(), /^HTTP\/1\.1 404 /)
    assert.equal((await fetch(link)).status, 200)
  })
})

describe('encryption', () => {
  /** AES-GCM encrypts byte by byte, so this changes one letter of `TEXT` and leaves it valid JSON. */
  const changeLetter = (sealed: Buffer) => {
    sealed[sealed.length - TAG_BYTES - 5] ^= 1
    return sealed
  }

  const key = createKeyPair().publicKey
  for (const [title, given] of [
    ['no key', null],
    ['an empty key', Buffer.alloc(0)],
    ['a key that is cut short', key.subarray(0, 64)],
    ['a key that is no point of the curve', Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)])],
    ['the point at infinity', Buffer.from([0])],
  ] satisfies [string, Buffer | null][]) {
    test(`${title} gives 404 and leaves the share running`, async (t) => {
      const { link } = await liveShare(t)
      const url = new URL(socketUrl(link))
      if (given) url.searchParams.set('g', given.toString('base64url'))
      else url.searchParams.delete('g')
      assert.equal(await upgradeStatus(url), 404)
      assert.equal(await upgradeStatus(socketUrl(link)), 101)
    })
  }

  const TEXT = suggest('run the tests')
  for (const [title, change] of [
    ['sealed with the key of another connection', (_, other) => other.seal(TEXT)],
    ['with one letter changed', ({ seal }) => changeLetter(seal(TEXT))],
    ['cut short', ({ seal }) => seal(TEXT).subarray(0, -1)],
    ['of 4 bytes', ({ seal }) => seal(TEXT).subarray(0, 4)],
    ['of no bytes', () => Buffer.alloc(0)],
    ['in the clear', () => Buffer.from(TEXT)],
  ] satisfies [string, (own: Seal, other: Seal) => Buffer][]) {
    test(`a message ${title} ends its connection only`, async (t) => {
      const { link, orca } = await liveShare(t)
      const guest = await joinApproved(orca, link, guestId(1))
      const other = await joinApproved(orca, link, guestId(2))
      guest.sendBytes(change(guest.seal, other.seal))
      assert.equal((await guest.closed()).code, 1008)
      assert.deepEqual(guest.unread, [])

      other.send(TEXT)
      assert.deepEqual(await other.next(), PENDING_SUGGESTION)
    })
  }

  test('two connections of one guest cannot read each other', async (t) => {
    const { link } = await liveShare(t)
    const [one, two] = [await openRawGuest(link), await openRawGuest(link)]
    for (const guest of [one, two]) {
      guest.write(clientFrame(OPCODE.binary, guest.seal.seal(HELLO)))
      const { payload } = await guest.next()
      const readers = [one, two].filter(({ seal }) => seal.open(payload) !== null)
      assert.deepEqual(readers, [guest])
      guest.socket.destroy()
    }
  })

  test('no key that opens a message reaches the plugin log', async (t) => {
    const pairs = t.mock.method(crypto, 'createECDH')
    const derivations = t.mock.method(crypto, 'hkdfSync')
    syncBuiltinESMExports()
    t.after(() => {
      t.mock.restoreAll()
      syncBuiltinESMExports()
    })
    const clipboard = { copy: () => Promise.reject(new Error('pbcopy ended with 1')) }
    const { link, orca } = await liveShare(t, { clipboard })
    const guest = await joinApproved(orca, link, guestId(1))
    guest.sendBytes(Buffer.from('in the clear'))
    await guest.closed()
    await assert.rejects(orca.request('share.copyLink'))
    await orca.request('share.stop')

    assert.equal(derivations.mock.callCount(), 2, 'by the host and by the guest')
    const secrets = [
      pairs.mock.calls[0].result!.getPrivateKey(),
      ...derivations.mock.calls.flatMap(({ arguments: [, shared], result }) => [
        Buffer.from(shared as Buffer),
        Buffer.from(result!),
      ]),
    ]
    const log = orca.logs.join('\n')
    assert.ok(log.length > 0)
    for (const secret of secrets) {
      for (const encoding of ['hex', 'base64', 'base64url'] as const) {
        assert.ok(!log.includes(secret.toString(encoding)))
      }
    }
  })
})

describe('responses', () => {
  test('prove which share they come from on the probe path only', async (t) => {
    // No guest comes, so the server needs nothing else of its share.
    const share = { connected() {}, disconnected() {} } as unknown as Share<GuestConnection>
    const servers = [0, 1].map(() => createShareServer({ share, page: 'the page' }))
    const [mine, other] = await Promise.all(servers.map((server) => server.listen()))
    t.after(() => Promise.all(servers.map((server) => server.close())))
    const get = (path: string) => fetch(`http://127.0.0.1:${mine.port}${path}`)
    const probe = await get(mine.probePath)
    assert.equal(probe.status, 404)
    assert.equal(probe.headers.get(PROOF_HEADER), mine.proof)
    assert.ok(!(await probe.text()).includes(mine.proof))
    for (const path of ['/', `/?k=${servers[0].token}`, other.probePath, `${mine.probePath}?x`]) {
      assert.equal((await get(path)).headers.get(PROOF_HEADER), null, path)
    }
    assert.notEqual(mine.proof, other.proof)
  })

  test('carry the security headers, refusals included', async (t) => {
    const { link } = await liveShare(t)
    for (const url of [link, withToken(link, null)]) {
      const { headers } = await fetch(url)
      assert.equal(headers.get('cache-control'), 'no-store')
      assert.equal(headers.get('referrer-policy'), 'no-referrer')
      assert.equal(headers.get('x-content-type-options'), 'nosniff')
      assert.match(headers.get('content-security-policy')!, /default-src 'none'/)
    }
  })

  test('allow only the inline script and style of the page, with a new nonce each time', async (t) => {
    const { link } = await liveShare(t)
    const nonces: string[] = []
    for (let i = 0; i < 2; i++) {
      const response = await fetch(link)
      const policy = response.headers.get('content-security-policy')!
      const [, nonce] = policy.match(/script-src 'nonce-([^']+)';/)!
      assert.ok(policy.includes(`style-src 'nonce-${nonce}'`))
      assert.ok(policy.includes("connect-src 'self'"))
      const html = await response.text()
      const tags = html.match(/<(script|style|link|img|iframe)\b[^>]*>/g)
      assert.deepEqual(tags, [
        `<style nonce="${nonce}">`,
        `<script type="module" nonce="${nonce}">`,
      ])
      nonces.push(nonce)
    }
    assert.notEqual(nonces[0], nonces[1])
  })
})

describe('approval', () => {
  test('a pending guest gets no screen while an approved one does', async (t) => {
    const { link, orca, timers } = await liveShare(t)
    const watching = await joinApproved(orca, link, guestId(1))
    const waiting = await join(link, guestId(2))

    orca.screen = ['$ secret']
    await timers.advance(500)
    assert.deepEqual(await watching.next(), screen('$ secret'))

    await orca.request('guest.approve', { id: guestId(2) })
    assert.deepEqual(await waiting.next(), APPROVED, 'nothing came between pending and approved')
  })

  test('an approved guest gets the latest screen at once, then each change', async (t) => {
    const { link, orca, timers } = await liveShare(t)
    await joinApproved(orca, link, guestId(1))
    orca.screen = ['$ make', 'ok']
    await timers.advance(500)

    const late = await join(link, guestId(2))
    await orca.request('guest.approve', { id: guestId(2) })
    assert.deepEqual(await late.next(), APPROVED)
    assert.deepEqual(await late.next(), screen('$ make', 'ok'))

    await timers.advance(2_000)
    orca.screen = ['$ make', 'ok', '$']
    await timers.advance(500)
    assert.deepEqual(await late.next(), screen('$ make', 'ok', '$'), 'no frame without a change')
  })

  test('deny ends the guest and refuses the same id', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await join(link, guestId(1))
    const view = await orca.request('guest.deny', { id: guestId(1) })
    assert.deepEqual(view.guests, [])
    await assertEnded(guest, 'denied')
    await assertRefused(link, guestId(1), 'denied')
  })

  test('kick ends the guest and refuses the same id', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await joinApproved(orca, link, guestId(1))
    const other = await joinApproved(orca, link, guestId(2))
    const view = await orca.request('guest.kick', { id: guestId(1) })
    assert.deepEqual(
      view.guests.map(({ id }) => id),
      [guestId(2)],
    )
    await assertEnded(guest, 'kicked')
    await assertRefused(link, guestId(1), 'kicked')
    assert.deepEqual(other.unread, [])
  })

  test('an approved guest who reconnects resumes without approval', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await joinApproved(orca, link, guestId(1), 'Ana')
    await guest.leave()
    await hostView(orca, ({ guests }) => guests[0].connections === 0)

    const back = await openGuest(link, { id: guestId(1), name: 'Ana' })
    assert.deepEqual(await back.next(), APPROVED)
    assert.deepEqual(await back.next(), screen('$ ready'))
    const { guests } = await orca.request('share.view')
    assert.equal(guests[0].connections, 1)
  })

  test('the host sees where a guest comes from', async (t) => {
    const tunnels = { local: tunnelKind(createLocalTunnel, 'cf-ipcountry') }
    const { link, orca } = await liveShare(t, { tunnels })
    const { seal, ...agreed } = await agreeWithHost(link)
    const url = new URL(agreed.url)
    const socket = net.connect(Number(url.port), url.hostname)
    await once(socket, 'connect')
    socket.write(
      `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\n` +
        'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\nCF-IPCountry: FR\r\n' +
        'User-Agent: Phone\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    )
    await once(socket, 'data')
    socket.write(clientFrame(OPCODE.binary, seal.seal(HELLO)))
    const { guests } = await hostView(orca, (view) => view.guests.length === 1)
    assert.equal(guests[0].country, 'FR')
    assert.equal(guests[0].userAgent, 'Phone')
    socket.destroy()
  })
})

describe('suggestion', () => {
  test('reaches the host from a guest who watches, and no other guest hears of it', async (t) => {
    const { link, orca } = await liveShare(t)
    const ana = await joinApproved(orca, link, guestId(1), 'Ana')
    const bo = await joinApproved(orca, link, guestId(2), 'Bo')
    ana.send(suggest('run the\ntests'))
    assert.deepEqual(await ana.next(), PENDING_SUGGESTION)
    const { guests } = await orca.request('share.view')
    assert.deepEqual(
      guests.map(({ name, suggestion }) => [name, suggestion?.text, suggestion?.status]),
      [
        ['Ana', 'run the tests', 'pending'],
        ['Bo', undefined, undefined],
      ],
    )
    assert.deepEqual(bo.unread, [])
  })

  test('from a guest who still waits closes the connection', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await join(link, guestId(1))
    guest.send(suggest('let me in'))
    assert.equal((await guest.closed()).code, 1008)
    await hostView(orca, ({ guests }) => guests.length === 0)
  })

  test('a guest who comes back while one waits is told so after approved', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await joinApproved(orca, link, guestId(1), 'Ana')
    guest.send(suggest('run the tests'))
    assert.deepEqual(await guest.next(), PENDING_SUGGESTION)
    await guest.leave()
    const away = await hostView(orca, ({ guests }) => guests[0].connections === 0)
    assert.equal(away.guests[0].suggestion?.text, 'run the tests')

    const back = await openGuest(link, { id: guestId(1), name: 'Ana' })
    assert.deepEqual(await back.next(), APPROVED)
    assert.deepEqual(await back.next(), PENDING_SUGGESTION)
    assert.deepEqual(await back.next(), screen('$ ready'))
    back.send(suggest('something else'))
    assert.deepEqual(await back.next(), PENDING_SUGGESTION)
    assert.equal((await orca.request('share.view')).guests[0].suggestion?.text, 'run the tests')
  })
})

describe('stop', () => {
  test('ends every guest, closes the port, and kills the token', async (t) => {
    const { link, orca } = await liveShare(t)
    const approved = await joinApproved(orca, link, guestId(1))
    const pending = await join(link, guestId(2))
    const silent = await openGuest(link)

    const view = await orca.request('share.stop')
    assert.deepEqual(view, {
      phase: 'idle',
      terminal: null,
      link: null,
      requestedAt: null,
      startedAt: null,
      lastError: null,
      guests: [],
      tunnel: INSTALLED,
      installError: null,
      via: null,
      fastLink: { state: 'none' },
    })
    for (const guest of [approved, pending, silent]) await assertEnded(guest, 'stopped')
    await assert.rejects(
      fetch(link),
      (error: { cause: { code: string } }) => error.cause.code === 'ECONNREFUSED',
    )

    const next = await startShare(orca, { terminalId: 'term-1', tunnel: 'local' })
    const oldToken = new URL(link).searchParams.get('k')
    assert.equal((await fetch(withToken(next.link!, oldToken))).status, 404)
    assert.equal((await fetch(next.link!)).status, 200)
  })

  test('is not held up by connections that never finish a request', async (t) => {
    const { link, orca } = await liveShare(t)
    const port = Number(new URL(link).port)
    const [silent, partial] = [net.connect(port, '127.0.0.1'), net.connect(port, '127.0.0.1')]
    await Promise.all([once(silent, 'connect'), once(partial, 'connect')])
    partial.write('GET / HTTP/1.1\r\nHost: x\r\n')
    await fetch(link)
    for (const socket of [silent, partial]) socket.on('error', () => {}).resume()
    const closed = Promise.all([once(silent, 'close'), once(partial, 'close')])
    assert.equal((await orca.request('share.stop')).phase, 'idle')
    await closed
  })

  test('starts the next share with no guest approved or blocked', async (t) => {
    const { link, orca } = await liveShare(t)
    await joinApproved(orca, link, guestId(1))
    await join(link, guestId(2))
    await orca.request('guest.deny', { id: guestId(2) })
    await orca.request('share.stop')
    const next = await startShare(orca, { terminalId: 'term-1', tunnel: 'local' })
    await join(next.link!, guestId(1))
    await join(next.link!, guestId(2))
  })
})

describe('limits', () => {
  test('20 guests per share', async (t) => {
    const { link, orca } = await liveShare(t)
    const guests: Guest[] = []
    for (let n = 1; n <= 20; n++) guests.push(await join(link, guestId(n)))
    await assertRefused(link, guestId(21), 'full')
    assert.equal((await orca.request('share.view')).guests.length, 20)

    await guests[0].leave()
    await hostView(orca, (view) => view.guests.length === 19)
    await join(link, guestId(21))
  })

  test('4 connections per guest', async (t) => {
    const { link, orca } = await liveShare(t)
    const tabs: Guest[] = []
    for (let n = 1; n <= 4; n++) tabs.push(await join(link, guestId(1)))
    await assertRefused(link, guestId(1), 'full')
    const { guests } = await orca.request('share.view')
    assert.equal(guests[0].connections, 4)
    assert.deepEqual(tabs[0].unread, [])
  })

  test('4 KiB per message', async (t) => {
    const { link } = await liveShare(t)
    /** A hello that has `sealedSize` bytes once it is sealed. */
    const padded = (id: string, sealedSize: number) => {
      const size = sealedSize - SEAL_BYTES
      const text = JSON.stringify({ t: 'hello', guest: id, name: 'Ana', pad: '' })
      return text.replace('"pad":""', `"pad":"${'x'.repeat(size - text.length)}"`)
    }
    const fits = await openGuest(link)
    fits.send(padded(guestId(1), 4096))
    assert.deepEqual(await fits.next(), { t: 'pending' })

    const tooBig = await openGuest(link)
    tooBig.send(padded(guestId(2), 4097))
    assert.equal((await tooBig.closed()).code, 1009)
  })

  test('a message holds a suggestion of 500 characters in any script', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await joinApproved(orca, link, guestId(1))
    const text = '𠀀'.repeat(500)
    assert.equal(Buffer.byteLength(text), 2000)
    guest.send(suggest(text))
    assert.deepEqual(await guest.next(), PENDING_SUGGESTION)
    assert.equal((await orca.request('share.view')).guests[0].suggestion!.text, text)
  })

  test('a message holds whatever fills the field of the guest page', async (t) => {
    const { link, orca } = await liveShare(t)
    const guest = await joinApproved(orca, link, guestId(1))
    const longest = suggest('\u0001'.repeat(500))
    assert.equal(longest.length, 3025, 'JSON writes a control character as six bytes')
    guest.send(longest)
    guest.send(suggest('still here'))
    assert.deepEqual(await guest.next(), PENDING_SUGGESTION)
    assert.equal((await orca.request('share.view')).guests[0].suggestion!.text, 'still here')
  })

  test('5 seconds to say hello', async (t) => {
    const { link, timers } = await liveShare(t)
    const greeted = await join(link, guestId(1))
    const silent = await openGuest(link)
    let silentClosed = false
    void silent.closed().then(() => (silentClosed = true))
    await timers.advance(4_999)
    assert.deepEqual(await (await openGuest(link, { id: guestId(2) })).next(), { t: 'pending' })
    assert.equal(silentClosed, false)
    await timers.advance(1)
    assert.equal((await silent.closed()).code, 1008)
    assert.deepEqual(greeted.unread, [])
  })

  for (const [title, data] of [
    ['a message that is not hello', JSON.stringify({ t: 'input', text: 'rm -rf /' })],
    ['a second hello', HELLO],
  ]) {
    test(`${title} from an approved guest closes it`, async (t) => {
      const { link, orca } = await liveShare(t)
      const guest = await joinApproved(orca, link, guestId(1))
      guest.send(data)
      assert.equal((await guest.closed()).code, 1008)
    })
  }
})

describe('ping', () => {
  /** Resolves once the host has handled everything sent so far, and proves no frame came first. */
  async function roundTrip(guest: RawGuest) {
    guest.write(clientFrame(OPCODE.ping, 'probe'))
    const pong = await guest.next()
    assert.equal(pong.opcode, OPCODE.pong)
    assert.equal(pong.payload.toString(), 'probe')
  }

  test('goes out every 25 s to a guest who answers', async (t) => {
    const { link, timers } = await liveShare(t)
    const guest = await openRawGuest(link)
    guest.write(clientFrame(OPCODE.binary, guest.seal.seal(HELLO)))
    assert.equal((await guest.next()).opcode, OPCODE.binary)
    for (let i = 0; i < 3; i++) {
      await timers.advance(24_999)
      await roundTrip(guest)
      await timers.advance(1)
      assert.equal((await guest.next()).opcode, OPCODE.ping)
      guest.write(clientFrame(OPCODE.pong))
      await roundTrip(guest)
    }
    guest.socket.destroy()
  })

  test('drops a guest who did not answer the last one', async (t) => {
    const { link, orca, timers } = await liveShare(t)
    const guest = await openRawGuest(link)
    guest.write(clientFrame(OPCODE.binary, guest.seal.seal(HELLO)))
    await guest.next()
    await timers.advance(25_000)
    assert.equal((await guest.next()).opcode, OPCODE.ping)
    assert.equal((await orca.request('share.view')).guests.length, 1)
    await timers.advance(25_000)
    await guest.closed()
    await hostView(orca, ({ guests }) => guests.length === 0)
  })
})
