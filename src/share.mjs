// @ts-check

/**
 * @typedef {'idle' | 'starting' | 'live' | 'stopping'} Phase
 * @typedef {'unknown' | 'pending' | 'approved' | 'denied' | 'kicked'} GuestStatus
 * @typedef {'hello' | 'approve' | 'deny' | 'kick' | 'leave'} GuestEvent
 * @typedef {'stopped' | 'kicked' | 'denied' | 'terminal-closed' | 'full' | 'error'} EndReason
 * @typedef {{ code: string, message: string }} ShareError
 * @typedef {{ id: string, title: string }} Terminal
 */

/**
 * What a guest's screen shows. A streaming source adds its own members to this union.
 * @typedef {{ t: 'screen', lines: string[] }} Frame
 */

/**
 * @typedef {{ t: 'pending' }
 *   | { t: 'approved', terminal: { title: string } }
 *   | Frame
 *   | { t: 'ended', reason: EndReason }} HostMessage
 */

/**
 * One guest socket. `Share` only compares it by identity and hands it back to `io`.
 * @typedef {object} Connection
 */

/** @typedef {{ country: string | null, userAgent: string | null }} Client */

/**
 * @typedef {object} Guest
 * @property {string} id
 * @property {string} name
 * @property {GuestStatus} status
 * @property {number} requestedAt
 * @property {number | null} approvedAt
 * @property {Client} client
 */

/**
 * @typedef {object} HostView
 * @property {Phase} phase
 * @property {Terminal | null} terminal
 * @property {string | null} link
 * @property {number | null} requestedAt When the host asked for this share.
 * @property {number | null} startedAt When its link was ready.
 * @property {ShareError | null} lastError
 * @property {GuestView[]} guests
 */

/**
 * @typedef {object} GuestView
 * @property {string} id
 * @property {string} name
 * @property {'pending' | 'approved'} status
 * @property {number} requestedAt
 * @property {number | null} approvedAt
 * @property {number} connections
 * @property {string | null} country
 * @property {string | null} userAgent
 */

/**
 * @typedef {object} ShareIo
 * @property {(conn: Connection, message: HostMessage) => void} send
 * @property {(conn: Connection, reason: EndReason | 'protocol') => void} close
 * @property {(view: HostView) => void} changed
 */

const MAX_GUESTS = 20
const MAX_CONNECTIONS_PER_GUEST = 4
const MAX_NAME_LENGTH = 32
const DEFAULT_NAME = 'Guest'

/** @type {Record<Phase, Record<string, Phase>>} */
const PHASE_TRANSITIONS = {
  idle: { start: 'starting' },
  starting: { ready: 'live', stop: 'stopping' },
  live: { stop: 'stopping' },
  stopping: { stopped: 'idle' },
}

/** @type {Record<GuestStatus, Partial<Record<GuestEvent, GuestStatus>>>} */
const GUEST_TRANSITIONS = {
  unknown: { hello: 'pending' },
  pending: { hello: 'pending', approve: 'approved', deny: 'denied', leave: 'unknown' },
  approved: { hello: 'approved', kick: 'kicked', leave: 'approved' },
  denied: { hello: 'denied' },
  kicked: { hello: 'kicked' },
}

/**
 * Control characters, line separators and format characters such as bidirectional overrides, any
 * of which would let a name disguise the approval prompt the host reads. Format characters and
 * blank fillers are invisible too, so a name made only of them would show as empty.
 */
const UNSAFE_IN_NAME = /[\p{Cc}\p{Cf}\u2028\u2029\u115f\u1160\u2800\u3164\uffa0]/gu

/** @param {unknown} name */
function cleanName(name) {
  if (typeof name !== 'string') return DEFAULT_NAME
  const visible = name.replace(UNSAFE_IN_NAME, '').trim()
  return [...visible].slice(0, MAX_NAME_LENGTH).join('').trimEnd() || DEFAULT_NAME
}

/**
 * The only message a guest may send, or null for anything else.
 * @param {string} text
 */
function parseHello(text) {
  let message
  try {
    message = JSON.parse(text)
  } catch {
    return null
  }
  if (message?.t !== 'hello') return null
  if (typeof message.guest !== 'string' || !/^[0-9a-f]{32}$/.test(message.guest)) return null
  return { id: message.guest, name: cleanName(message.name) }
}

/** The state of one plugin's share: its phase, its guests and their connections. */
export class Share {
  #io
  #now
  /** @type {Phase} */
  #phase = 'idle'
  /** @type {Terminal | null} */
  #terminal = null
  /** @type {string | null} */
  #link = null
  /** @type {number | null} */
  #requestedAt = null
  /** @type {number | null} */
  #startedAt = null
  /** @type {ShareError | null} */
  #lastError = null
  /** @type {() => Frame | null} */
  #latestFrame = () => null
  /** @type {Map<string, Guest>} Denied and kicked guests stay here so their ids stay refused. */
  #guests = new Map()
  /** @type {Map<Connection, { client: Client, guest: Guest | null }>} */
  #connections = new Map()

  /**
   * @param {ShareIo} io
   * @param {{ now?: () => number }} [options]
   */
  constructor(io, { now = Date.now } = {}) {
    this.#io = io
    this.#now = now
  }

  /** @returns {HostView} */
  get view() {
    /** @type {GuestView[]} */
    const guests = []
    for (const guest of this.#guests.values()) {
      const { id, name, status, requestedAt, approvedAt, client } = guest
      if (status !== 'pending' && status !== 'approved') continue
      const connections = this.#connectionsOf(guest).length
      guests.push({ id, name, status, requestedAt, approvedAt, connections, ...client })
    }
    return {
      phase: this.#phase,
      terminal: this.#terminal,
      link: this.#link,
      requestedAt: this.#requestedAt,
      startedAt: this.#startedAt,
      lastError: this.#lastError,
      guests,
    }
  }

  /**
   * @param {Terminal} terminal
   * @param {() => Frame | null} latestFrame What a guest who joins now should see first.
   */
  start(terminal, latestFrame) {
    this.#enter('start')
    this.#terminal = terminal
    this.#latestFrame = latestFrame
    this.#requestedAt = this.#now()
    this.#lastError = null
    this.#changed()
  }

  /** @param {string} link */
  ready(link) {
    this.#enter('ready')
    this.#link = link
    this.#startedAt = this.#now()
    this.#changed()
  }

  /**
   * @param {EndReason} reason What every guest is told.
   * @param {ShareError | null} [error] What the host is told, when this is a failure.
   */
  stop(reason, error = null) {
    this.#enter('stop')
    this.#lastError = error
    this.#link = null
    for (const conn of [...this.#connections.keys()]) this.#end(conn, reason)
    this.#guests.clear()
    this.#changed()
  }

  /** The server and the tunnel are down. */
  stopped() {
    this.#enter('stopped')
    this.#terminal = null
    this.#requestedAt = null
    this.#startedAt = null
    this.#latestFrame = () => null
    this.#changed()
  }

  /**
   * @param {Connection} conn
   * @param {Client} client
   */
  connected(conn, client) {
    if (this.#phase !== 'starting' && this.#phase !== 'live') return this.#end(conn, 'stopped')
    this.#connections.set(conn, { client, guest: null })
  }

  /**
   * @param {Connection} conn
   * @param {string} text
   */
  received(conn, text) {
    const connection = this.#connections.get(conn)
    if (!connection) return
    const hello = connection.guest ? null : parseHello(text)
    if (!hello) return this.#drop(conn)

    const guest = this.#guests.get(hello.id) ?? {
      ...hello,
      status: /** @type {GuestStatus} */ ('unknown'),
      requestedAt: this.#now(),
      approvedAt: null,
      client: connection.client,
    }
    if (this.#isFullFor(guest)) return this.#end(conn, 'full')

    connection.guest = guest
    guest.client = connection.client
    this.#guests.set(guest.id, guest)
    this.#advance(guest, 'hello')
    this.#tell(guest, conn)
    this.#changed()
  }

  /** @param {Connection} conn */
  helloExpired(conn) {
    if (this.#connections.get(conn)?.guest === null) this.#drop(conn)
  }

  /** @param {Connection} conn */
  disconnected(conn) {
    const guest = this.#connections.get(conn)?.guest
    this.#connections.delete(conn)
    if (!guest) return
    if (this.#connectionsOf(guest).length === 0) this.#advance(guest, 'leave')
    this.#changed()
  }

  /** @param {Frame} frame */
  frame(frame) {
    for (const [conn, { guest }] of this.#connections) {
      if (guest?.status === 'approved') this.#io.send(conn, frame)
    }
  }

  /**
   * Applies the host's decision. A decision the guest's status does not allow changes nothing, so
   * a repeated click, or one that crosses with the guest leaving, is harmless.
   * @param {string} id
   * @param {'approve' | 'deny' | 'kick'} decision
   */
  decide(id, decision) {
    const guest = this.#guests.get(id)
    if (!guest || !this.#advance(guest, decision)) return
    if (decision === 'approve') guest.approvedAt = this.#now()
    for (const conn of this.#connectionsOf(guest)) this.#tell(guest, conn)
    this.#changed()
  }

  /** @param {string} event */
  #enter(event) {
    const next = PHASE_TRANSITIONS[this.#phase][event]
    if (!next) {
      const error = new Error(`Cannot ${event} a share that is ${this.#phase}.`)
      throw Object.assign(error, { code: 'conflict' })
    }
    this.#phase = next
  }

  /**
   * @param {Guest} guest
   * @param {GuestEvent} event
   * @returns {boolean} Whether the guest's status allows the event.
   */
  #advance(guest, event) {
    const next = GUEST_TRANSITIONS[guest.status][event]
    if (!next) return false
    guest.status = next
    if (next === 'unknown') this.#guests.delete(guest.id)
    return true
  }

  /**
   * Tells one connection where its guest stands.
   * @param {Guest} guest
   * @param {Connection} conn
   */
  #tell(guest, conn) {
    if (guest.status === 'denied' || guest.status === 'kicked') {
      this.#end(conn, guest.status)
    } else if (guest.status === 'pending') {
      this.#io.send(conn, { t: 'pending' })
    } else if (this.#terminal) {
      this.#io.send(conn, { t: 'approved', terminal: { title: this.#terminal.title } })
      const frame = this.#latestFrame()
      if (frame) this.#io.send(conn, frame)
    }
  }

  /** @param {Guest} guest */
  #isFullFor(guest) {
    if (guest.status === 'unknown') return this.view.guests.length >= MAX_GUESTS
    return this.#connectionsOf(guest).length >= MAX_CONNECTIONS_PER_GUEST
  }

  /** @param {Guest} guest */
  #connectionsOf(guest) {
    return [...this.#connections].filter(([, c]) => c.guest === guest).map(([conn]) => conn)
  }

  /**
   * @param {Connection} conn
   * @param {EndReason} reason
   */
  #end(conn, reason) {
    this.#connections.delete(conn)
    this.#io.send(conn, { t: 'ended', reason })
    this.#io.close(conn, reason)
  }

  /** @param {Connection} conn */
  #drop(conn) {
    this.disconnected(conn)
    this.#io.close(conn, 'protocol')
  }

  #changed() {
    this.#io.changed(this.view)
  }
}
