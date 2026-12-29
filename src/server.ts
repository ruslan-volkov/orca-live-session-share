import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, ServerResponse } from 'node:http'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo, Socket } from 'node:net'
import type { Duplex } from 'node:stream'
import { createKeyPair } from './seal.ts'
import type { Seal } from './seal.ts'
import type { EndReason, HostMessage, Share } from './share.ts'
import { PROOF_HEADER } from './tunnel.ts'
import type { Origin } from './tunnel.ts'
import { CLOSE_CODE, handshakeAccept, WebSocketConnection } from './ws.ts'
import type { Timers } from './ws.ts'

const HELLO_TIMEOUT_MS = 5_000
const PING_INTERVAL_MS = 25_000
/**
 * The guest page's field holds a suggestion of 500 UTF-16 units, and JSON writes one unit as six
 * bytes at most. 500 characters of any script take 2000 bytes. The seal adds 28.
 */
const MAX_GUEST_MESSAGE_BYTES = 4096
const NONCE_PLACEHOLDER = /__NONCE__/g

export type GuestConnection = { socket: WebSocketConnection; seal: Seal }

/** How `Share` reaches guests over the connections this server hands to it. */
export const guestIo = {
  send: ({ socket, seal }: GuestConnection, message: HostMessage) =>
    socket.send(seal.seal(JSON.stringify(message))),
  close: ({ socket }: GuestConnection, reason: EndReason | 'protocol') =>
    socket.close(reason === 'protocol' ? CLOSE_CODE.policyViolation : CLOSE_CODE.normal),
}

function respond(
  response: ServerResponse,
  status: number,
  type: 'text/html' | 'text/plain',
  body: string,
) {
  const nonce = randomBytes(16).toString('base64')
  response.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': [
      "default-src 'none'",
      `script-src 'nonce-${nonce}'`,
      `style-src 'nonce-${nonce}'`,
      "connect-src 'self'",
      "base-uri 'none'",
      "form-action 'none'",
      "frame-ancestors 'none'",
    ].join('; '),
  })
  response.end(body.replace(NONCE_PLACEHOLDER, nonce))
}

function respondNotFound(response: ServerResponse) {
  respond(response, 404, 'text/plain', 'Not found')
}

function clientOf(request: IncomingMessage, countryHeader: string | null) {
  const country = String((countryHeader && request.headers[countryHeader]) ?? '')
  return {
    country: /^(?!XX)[A-Z][A-Z0-9]$/.test(country) ? country : null,
    userAgent: request.headers['user-agent']?.slice(0, 256) ?? null,
  }
}

/** The HTTP and WebSocket server of one share. Its token and its keys live and die with it. */
export function createShareServer({
  share,
  page,
  countryHeader = () => null,
  timers = globalThis,
}: {
  share: Share<GuestConnection>
  /** HTML of the guest page, with a place for the public key of the share. */
  page: string
  /**
   * The request header that says where a guest is, in lower case, or null when a guest could have
   * written it. It is asked for each guest, because the tunnel of a share can change.
   */
  countryHeader?: () => string | null
  timers?: Timers
}) {
  const token = randomBytes(24).toString('hex')
  const expectedToken = Buffer.from(token)
  const probePath = `/${randomBytes(16).toString('hex')}`
  const proof = randomBytes(16).toString('hex')
  const keys = createKeyPair()
  const pageWithKey = page.replace('__HOST_KEY__', keys.publicKey.toString('base64'))
  const connections = new Set<GuestConnection>()
  const server = createServer(handleRequest)
  server.on('upgrade', handleUpgrade)

  let listening: Promise<unknown> = Promise.resolve()
  let pinger: ReturnType<typeof setInterval> | undefined
  let accepting = true

  /** The URL of a request with a valid token, or null. */
  function authorizedUrl(request: IncomingMessage) {
    const url = URL.parse(request.url ?? '', 'http://localhost')
    const given = Buffer.from(url?.searchParams.get('k') ?? '')
    const valid = given.length === expectedToken.length && timingSafeEqual(given, expectedToken)
    return accepting && valid ? url : null
  }

  function handleRequest(request: IncomingMessage, response: ServerResponse) {
    if (accepting && request.url === probePath) response.setHeader(PROOF_HEADER, proof)
    if (authorizedUrl(request)?.pathname === '/' && request.method === 'GET') {
      respond(response, 200, 'text/html', pageWithKey)
    } else {
      respondNotFound(response)
    }
  }

  function handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer) {
    const url = authorizedUrl(request)
    const accept = url?.pathname === '/ws' ? handshakeAccept(request) : null
    const guestKey = Buffer.from(url?.searchParams.get('g') ?? '', 'base64url')
    const seal = accept && keys.agree(guestKey)
    if (!accept || !seal) return refuseUpgrade(request, socket as Socket)

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    if (head.length > 0) socket.unshift(head)

    const helloTimer = timers.setTimeout(() => share.helloExpired(conn), HELLO_TIMEOUT_MS)
    const conn: GuestConnection = {
      seal,
      socket: new WebSocketConnection(socket, {
        maxMessageBytes: MAX_GUEST_MESSAGE_BYTES,
        timers,
        // `Share` closes the connection for an empty text, as for any that it cannot parse.
        onMessage: (sealed) => share.received(conn, seal.open(sealed) ?? ''),
        onClose: () => {
          timers.clearTimeout(helloTimer)
          connections.delete(conn)
          share.disconnected(conn)
        },
      }),
    }
    connections.add(conn)
    share.connected(conn, clientOf(request, countryHeader()))
  }

  function refuseUpgrade(request: IncomingMessage, socket: Socket) {
    socket.on('error', () => socket.destroy())
    const response = new ServerResponse(request)
    response.shouldKeepAlive = false
    response.assignSocket(socket)
    response.on('finish', () => socket.destroySoon())
    respondNotFound(response)
  }

  return {
    token,

    /** The system chooses the port. */
    async listen(): Promise<Origin> {
      server.listen(0, '127.0.0.1')
      listening = once(server, 'listening')
      await listening
      // A connection the system fails to accept costs one guest a retry, not the whole share.
      server.on('error', () => {})
      pinger = timers.setInterval(() => {
        for (const { socket } of connections) socket.ping()
      }, PING_INTERVAL_MS)
      const { port } = server.address() as AddressInfo
      return { port, probePath, proof }
    },

    /** Refuses new requests at once, then resolves when the port and every socket are closed. */
    async close() {
      accepting = false
      await listening.catch(() => {})
      timers.clearInterval(pinger)
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      for (const { socket } of connections) socket.close(CLOSE_CODE.normal)
      await closed
    },
  }
}
