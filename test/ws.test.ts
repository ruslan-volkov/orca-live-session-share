import assert from 'node:assert/strict'
import { once } from 'node:events'
import net from 'node:net'
import { describe, test } from 'node:test'
import {
  agreeWithHost,
  clientFrame,
  guestId,
  OPCODE,
  openGuest,
  openRawGuest,
} from '../test-support/guests.ts'
import type { RawGuest } from '../test-support/guests.ts'
import { hostView, liveShare } from '../test-support/orca.ts'

const hello = (id = guestId(1)) => JSON.stringify({ t: 'hello', guest: id, name: 'Ana' })
const nextMessage = async (guest: RawGuest) => {
  const { opcode, payload } = await guest.next()
  assert.equal(opcode, OPCODE.binary)
  return JSON.parse(guest.seal.open(payload)!)
}

describe('a guest message arrives whole', () => {
  test('when TCP delivers it one byte at a time', async (t) => {
    const { link } = await liveShare(t)
    const guest = await openRawGuest(link)
    guest.socket.setNoDelay(true)
    for (const byte of clientFrame(OPCODE.binary, guest.seal.seal(hello()))) {
      guest.write(Buffer.from([byte]))
      await new Promise((resolve) => setImmediate(resolve))
    }
    assert.deepEqual(await nextMessage(guest), { t: 'pending' })
    guest.socket.destroy()
  })

  test('when it is split into frames, with a ping between them', async (t) => {
    const { link } = await liveShare(t)
    const guest = await openRawGuest(link)
    const message = guest.seal.seal(hello())
    guest.write(clientFrame(OPCODE.binary, message.subarray(0, 10), { final: false }))
    guest.write(clientFrame(OPCODE.ping, 'mid'))
    guest.write(clientFrame(OPCODE.continuation, message.subarray(10)))
    const pong = await guest.next()
    assert.equal(pong.opcode, OPCODE.pong)
    assert.equal(pong.payload.toString(), 'mid')
    assert.deepEqual(await nextMessage(guest), { t: 'pending' })
    guest.socket.destroy()
  })

  test('when it is in the same packet as the upgrade request', async (t) => {
    const { link, orca } = await liveShare(t)
    const { seal, ...agreed } = await agreeWithHost(link)
    const url = new URL(agreed.url)
    const socket = net.connect(Number(url.port), url.hostname)
    await once(socket, 'connect')
    const request =
      `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\nConnection: Upgrade\r\n` +
      'Upgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n'
    socket.write(
      Buffer.concat([Buffer.from(request), clientFrame(OPCODE.binary, seal.seal(hello()))]),
    )
    const view = await hostView(orca, ({ guests }) => guests.length === 1)
    assert.equal(view.guests[0].name, 'Ana')
    socket.destroy()
  })
})

describe('an invalid frame closes the connection', () => {
  for (const [title, bytes, code] of [
    ['unmasked', clientFrame(OPCODE.binary, 'x', { masked: false }), 1002],
    ['reserved bits', Buffer.from([0xc2, 0x80, 0, 0, 0, 0]), 1002],
    ['unknown opcode', clientFrame(0x3, ''), 1002],
    ['continuation of nothing', clientFrame(OPCODE.continuation, 'x'), 1002],
    ['text', clientFrame(OPCODE.text, hello()), 1003],
    ['4097 bytes', clientFrame(OPCODE.binary, 'x'.repeat(4097)), 1009],
    [
      '4097 bytes over two frames',
      Buffer.concat([
        clientFrame(OPCODE.binary, 'x'.repeat(4000), { final: false }),
        clientFrame(OPCODE.continuation, 'x'.repeat(97)),
      ]),
      1009,
    ],
    ['a declared size of 2^62 bytes', Buffer.from([0x82, 0xff, 0x40, 0, 0, 0, 0, 0, 0, 0]), 1009],
  ] satisfies [string, Buffer, number][]) {
    test(title, async (t) => {
      const { link, orca } = await liveShare(t)
      const guest = await openRawGuest(link)
      guest.write(bytes)
      const close = await guest.next()
      assert.equal(close.opcode, OPCODE.close)
      assert.equal(close.payload.readUInt16BE(), code)
      guest.write(clientFrame(OPCODE.close, close.payload))
      await guest.closed()
      assert.deepEqual((await orca.request('share.view')).guests, [])
    })
  }
})

test('a screen larger than 64 KiB arrives intact', async (t) => {
  const screen = Array.from({ length: 200 }, (_, i) => `${i} ${'é'.repeat(400)}`)
  const { link, orca } = await liveShare(t, { screen })
  const guest = await openGuest(link, { id: guestId(1) })
  await guest.next()
  await orca.request('guest.approve', { id: guestId(1) })
  await guest.next()
  assert.deepEqual(await guest.next(), { t: 'screen', lines: screen })
})

test('a guest that vanishes without a close frame is seen as gone', async (t) => {
  const { link, orca } = await liveShare(t)
  const guest = await openRawGuest(link)
  guest.write(clientFrame(OPCODE.binary, guest.seal.seal(hello())))
  await guest.next()
  await orca.request('guest.approve', { id: guestId(1) })
  guest.socket.end()
  const view = await hostView(orca, ({ guests }) => guests[0].connections === 0)
  assert.equal(view.guests[0].status, 'approved')
})

test('a guest that ignores the close frame is cut after a second', async (t) => {
  const { link, orca, timers } = await liveShare(t)
  const guest = await openRawGuest(link)
  const stopped = orca.request('share.stop')
  assert.deepEqual(await nextMessage(guest), { t: 'ended', reason: 'stopped' })
  assert.equal((await guest.next()).opcode, OPCODE.close)
  await timers.advance(1_000)
  await guest.closed()
  assert.equal((await stopped).phase, 'idle')
})
