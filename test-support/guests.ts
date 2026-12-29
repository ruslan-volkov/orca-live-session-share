import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import type { HostMessage } from '../src/share.ts'

const TIMEOUT_MS = 3_000

function withTimeout<T>(promise: Promise<T>, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), TIMEOUT_MS)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** A queue of received things that a test takes in order. */
function inbox<T>() {
  const items: T[] = []
  const waiting: ((item: T) => void)[] = []
  return {
    items,
    put: (item: T) => (waiting.length > 0 ? waiting.shift()!(item) : items.push(item)),
    take: (what: string) =>
      items.length > 0
        ? Promise.resolve(items.shift()!)
        : withTimeout(new Promise<T>((resolve) => waiting.push(resolve)), what),
  }
}

export const guestId = (n: number) => n.toString(16).padStart(32, '0')

export const socketUrl = (link: string | URL) => {
  const url = new URL(link)
  url.protocol = 'ws:'
  url.pathname = '/ws'
  return url.href
}

/** Opens a browser-like WebSocket. Says hello when `id` is given. */
export async function openGuest(
  link: string,
  { id, name, headers = {} }: { id?: string; name?: string; headers?: Record<string, string> } = {},
) {
  // @ts-expect-error The WebSocket of Node.js takes headers, and the DOM types do not know that.
  const socket = new WebSocket(socketUrl(link), { headers })
  const messages = inbox<HostMessage>()
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener('close', resolve))
  socket.addEventListener('message', ({ data }) => messages.put(JSON.parse(data)))
  await withTimeout(once(socket, 'open'), 'the WebSocket to open')
  if (id) socket.send(JSON.stringify({ t: 'hello', guest: id, name }))
  return {
    send: (data: string) => socket.send(data),
    next: () => messages.take('a message'),
    unread: messages.items,
    closed: () => withTimeout(closed, 'the WebSocket to close'),
    async leave() {
      socket.close()
      await closed
    },
  }
}

/** The status of an upgrade request: 101 or the refusal. */
export function upgradeStatus(url: string | URL, headers: Record<string, string> = {}) {
  return new Promise<number | undefined>((resolve, reject) => {
    const request = http.get(url, {
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        'Sec-WebSocket-Version': '13',
        ...headers,
      },
    })
    request.on('response', (response) => {
      response.resume()
      resolve(response.statusCode)
    })
    request.on('upgrade', (response, socket) => {
      socket.destroy()
      resolve(response.statusCode)
    })
    request.on('error', reject)
  })
}

export const OPCODE = { continuation: 0, text: 1, binary: 2, close: 8, ping: 9, pong: 10 }

/** One client frame, masked unless told otherwise. */
export function clientFrame(
  opcode: number,
  payload: string | Buffer = '',
  { final = true, masked = true }: { final?: boolean; masked?: boolean } = {},
) {
  const data = Buffer.from(payload)
  const length = data.length < 126 ? [data.length] : [126, data.length >> 8, data.length & 0xff]
  if (masked) length[0] |= 0x80
  const head = Buffer.from([(final ? 0x80 : 0) | opcode, ...length])
  if (!masked) return Buffer.concat([head, data])
  const mask = Buffer.from([0x12, 0x34, 0x56, 0x78])
  return Buffer.concat([head, mask, data.map((byte, i) => byte ^ mask[i % 4])])
}

type Handshake = { status: string }
export type RawFrame = { opcode: number; payload: Buffer }

/** A WebSocket client that shows every frame and answers nothing by itself. */
export async function openRawGuest(link: string) {
  const url = new URL(socketUrl(link))
  const socket = net.connect(Number(url.port), url.hostname)
  const frames = inbox<Handshake | RawFrame>()
  const closed = new Promise((resolve) => socket.on('close', resolve))
  let input: Buffer = Buffer.alloc(0)
  let upgraded = false
  socket.on('error', () => {})
  socket.on('data', (chunk) => {
    input = Buffer.concat([input, chunk])
    if (!upgraded) {
      const end = input.indexOf('\r\n\r\n')
      if (end < 0) return
      upgraded = true
      frames.put({ status: input.subarray(9, 12).toString() })
      input = input.subarray(end + 4)
    }
    while (input.length >= 2) {
      const short = input[1] & 0x7f
      const header = short < 126 ? 2 : short === 126 ? 4 : 10
      if (input.length < header) return
      const length =
        short < 126
          ? short
          : short === 126
            ? input.readUInt16BE(2)
            : Number(input.readBigUInt64BE(2))
      if (input.length < header + length) return
      frames.put({ opcode: input[0] & 0x0f, payload: input.subarray(header, header + length) })
      input = input.subarray(header + length)
    }
  })
  await once(socket, 'connect')
  socket.write(
    `GET ${url.pathname}${url.search} HTTP/1.1\r\nHost: ${url.host}\r\n` +
      'Connection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\n' +
      'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
  )
  const { status } = (await frames.take('the handshake')) as Handshake
  if (status !== '101') throw new Error(`handshake refused with ${status}`)
  return {
    socket,
    write: (bytes: Buffer) => socket.write(bytes),
    next: () => frames.take('a frame') as Promise<RawFrame>,
    closed: () => withTimeout(closed, 'the socket to close'),
  }
}

export type Guest = Awaited<ReturnType<typeof openGuest>>
export type RawGuest = Awaited<ReturnType<typeof openRawGuest>>
