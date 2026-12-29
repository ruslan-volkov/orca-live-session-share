// @ts-check
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { once } from 'node:events'
import { createServer, ServerResponse } from 'node:http'
import { PROOF_HEADER } from './tunnel.mjs'
import { CLOSE_CODE, handshakeAccept, WebSocketConnection } from './ws.mjs'

/** @typedef {import('./share.mjs').Share} Share */
/** @typedef {import('./ws.mjs').Timers} Timers */

const HELLO_TIMEOUT_MS = 5_000
const PING_INTERVAL_MS = 25_000
const MAX_GUEST_MESSAGE_BYTES = 1024
const NONCE_PLACEHOLDER = /__NONCE__/g

/** How `Share` reaches guests over the connections this server hands to it. */
export const guestIo = {
  /**
   * @param {any} conn
   * @param {import('./share.mjs').HostMessage} message
   */
  send: (conn, message) => conn.send(JSON.stringify(message)),
  /**
   * @param {any} conn
   * @param {import('./share.mjs').EndReason | 'protocol'} reason
   */
  close: (conn, reason) =>
    conn.close(reason === 'protocol' ? CLOSE_CODE.policyViolation : CLOSE_CODE.normal),
}

/**
 * @param {ServerResponse} response
 * @param {number} status
 * @param {'text/html' | 'text/plain'} type
 * @param {string} body
 */
function respond(response, status, type, body) {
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

/** @param {ServerResponse} response */
function respondNotFound(response) {
  respond(response, 404, 'text/plain', 'Not found')
}

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {string | null} countryHeader
 */
function clientOf(request, countryHeader) {
  const country = String((countryHeader && request.headers[countryHeader]) ?? '')
  return {
    country: /^(?!XX)[A-Z][A-Z0-9]$/.test(country) ? country : null,
    userAgent: request.headers['user-agent']?.slice(0, 256) ?? null,
  }
}

/**
 * The HTTP and WebSocket server of one share. Its token lives and dies with it.
 * @param {object} options
 * @param {Share} options.share
 * @param {string} options.page HTML of the guest page.
 * @param {() => string | null} [options.countryHeader]
 *   The request header that says where a guest is, in lower case, or null when a guest could have
 *   written it. It is asked for each guest, because the tunnel of a share can change.
 * @param {Timers} [options.timers]
 */
export function createShareServer({
  share,
  page,
  countryHeader = () => null,
  timers = globalThis,
}) {
  const token = randomBytes(24).toString('hex')
  const expectedToken = Buffer.from(token)
  const probePath = `/${randomBytes(16).toString('hex')}`
  const proof = randomBytes(16).toString('hex')
  /** @type {Set<WebSocketConnection>} */
  const connections = new Set()
  const server = createServer(handleRequest)
  server.on('upgrade', handleUpgrade)

  /** @type {Promise<unknown>} */
  let listening = Promise.resolve()
  /** @type {ReturnType<typeof setInterval> | undefined} */
  let pinger
  let accepting = true

  /**
   * The path a request with a valid token asks for, or null.
   * @param {import('node:http').IncomingMessage} request
   */
  function authorizedPath(request) {
    const url = URL.parse(request.url ?? '', 'http://localhost')
    const given = Buffer.from(url?.searchParams.get('k') ?? '')
    const valid = given.length === expectedToken.length && timingSafeEqual(given, expectedToken)
    return accepting && valid ? url?.pathname : null
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {ServerResponse} response
   */
  function handleRequest(request, response) {
    if (accepting && request.url === probePath) response.setHeader(PROOF_HEADER, proof)
    if (authorizedPath(request) === '/' && request.method === 'GET') {
      respond(response, 200, 'text/html', page)
    } else {
      respondNotFound(response)
    }
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {import('node:stream').Duplex} socket
   * @param {Buffer} head
   */
  function handleUpgrade(request, socket, head) {
    const accept = authorizedPath(request) === '/ws' ? handshakeAccept(request) : null
    if (accept === null) return refuseUpgrade(request, socket)

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    )
    if (head.length > 0) socket.unshift(head)

    const helloTimer = timers.setTimeout(() => share.helloExpired(conn), HELLO_TIMEOUT_MS)
    const conn = new WebSocketConnection(socket, {
      maxMessageBytes: MAX_GUEST_MESSAGE_BYTES,
      timers,
      onText: (text) => share.received(conn, text),
      onClose: () => {
        timers.clearTimeout(helloTimer)
        connections.delete(conn)
        share.disconnected(conn)
      },
    })
    connections.add(conn)
    share.connected(conn, clientOf(request, countryHeader()))
  }

  /**
   * @param {import('node:http').IncomingMessage} request
   * @param {any} socket
   */
  function refuseUpgrade(request, socket) {
    socket.on('error', () => socket.destroy())
    const response = new ServerResponse(request)
    response.shouldKeepAlive = false
    response.assignSocket(socket)
    response.on('finish', () => socket.destroySoon())
    respondNotFound(response)
  }

  return {
    token,

    /** @returns {Promise<import('./tunnel.mjs').Origin>} The system chooses the port. */
    async listen() {
      server.listen(0, '127.0.0.1')
      listening = once(server, 'listening')
      await listening
      // A connection the system fails to accept costs one guest a retry, not the whole share.
      server.on('error', () => {})
      pinger = timers.setInterval(() => {
        for (const conn of connections) conn.ping()
      }, PING_INTERVAL_MS)
      const { port } = /** @type {import('node:net').AddressInfo} */ (server.address())
      return { port, probePath, proof }
    },

    /** Refuses new requests at once, then resolves when the port and every socket are closed. */
    async close() {
      accepting = false
      await listening.catch(() => {})
      timers.clearInterval(pinger)
      const closed = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      for (const conn of connections) conn.close(CLOSE_CODE.normal)
      await closed
    },
  }
}
