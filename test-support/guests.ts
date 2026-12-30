import { once } from 'node:events'
import http from 'node:http'
import net from 'node:net'
import { createKeyPair } from '../src/seal.ts'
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

/** The address of the socket, for a guest with this public key. */
export const socketUrl = (link: string | URL, publicKey = createKeyPair().publicKey) => {
  const url = new URL(link)
  url.protocol = 'ws:'
  url.pathname = '/ws'
  url.searchParams.set('g', publicKey.toString('base64url'))
  return url.href
}

/** Agrees on a key with the host, whose public key is in the page that the link opens. */
export async function agreeWithHost(link: string) {
  const page = await (await fetch(link)).text()
  const [, hostKey] = page.match(/atob\('([^']+)'\)/)!
  const { publicKey, agree } = createKeyPair()
  return { url: socketUrl(link, publicKey), seal: agree(Buffer.from(hostKey, 'base64'))! }
}

/** Opens a browser-like WebSocket. Says hello when `id` is given. */
export async function openGuest(
  link: string,
  { id, name, headers = {} }: { id?: string; name?: string; headers?: Record<string, string> } = {},
) {
  const { url, seal } = await agreeWithHost(link)
  // @ts-expect-error The WebSocket of Node.js takes headers, and the DOM types do not know that.
  const socket = new WebSocket(url, { headers })
  socket.binaryType = 'arraybuffer'
  const messages = inbox<HostMessage>()
  const closed = new Promise<CloseEvent>((resolve) => socket.addEventListener('close', resolve))
  socket.addEventListener('message', ({ data }) =>
    messages.put(JSON.parse(seal.open(Buffer.from(data))!)),
  )
  const sendBytes = (bytes: Buffer) => socket.send(new Uint8Array(bytes))
  const send = (text: string) => sendBytes(seal.seal(text))
  await withTimeout(once(socket, 'open'), 'the WebSocket to open')
  if (id) send(JSON.stringify({ t: 'hello', guest: id, name }))
  return {
    seal,
    send,
    sendBytes,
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
export function upgradeStatus(address: string | URL, headers: Record<string, string> = {}) {
  return new Promise<number | undefined>((resolve, reject) => {
    const request = http.get(Object.assign(new URL(address), { protocol: 'http:' }), {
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

/** The whole frames at the start of `input`, without their masks, and the bytes after them. */
export function readFrames(input: Buffer) {
  const frames: RawFrame[] = []
  let rest = input
  while (rest.length >= 2) {
    const masked = (rest[1] & 0x80) !== 0
    const short = rest[1] & 0x7f
    const maskAt = short < 126 ? 2 : short === 126 ? 4 : 10
    const header = maskAt + (masked ? 4 : 0)
    if (rest.length < header) break
    const length =
      short < 126 ? short : short === 126 ? rest.readUInt16BE(2) : Number(rest.readBigUInt64BE(2))
    if (rest.length < header + length) break
    const payload = Buffer.from(rest.subarray(header, header + length))
    for (let i = 0; masked && i < length; i++) payload[i] ^= rest[maskAt + (i % 4)]
    frames.push({ opcode: rest[0] & 0x0f, payload })
    rest = rest.subarray(header + length)
  }
  return { frames, rest }
}

/** A WebSocket client that shows every frame and answers nothing by itself. */
export async function openRawGuest(link: string) {
  const agreed = await agreeWithHost(link)
  const url = new URL(agreed.url)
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
    const read = readFrames(input)
    input = read.rest
    for (const frame of read.frames) frames.put(frame)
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
    seal: agreed.seal,
    socket,
    write: (bytes: Buffer) => socket.write(bytes),
    next: () => frames.take('a frame') as Promise<RawFrame>,
    closed: () => withTimeout(closed, 'the socket to close'),
  }
}

export type Guest = Awaited<ReturnType<typeof openGuest>>
export type RawGuest = Awaited<ReturnType<typeof openRawGuest>>
