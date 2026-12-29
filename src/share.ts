export type Phase = 'idle' | 'starting' | 'live' | 'stopping'
export type PhaseEvent = 'start' | 'ready' | 'stop' | 'stopped'
export type GuestStatus = 'unknown' | 'pending' | 'approved' | 'denied' | 'kicked'
export type GuestEvent = 'hello' | 'approve' | 'deny' | 'kick' | 'leave'
export type EndReason = 'stopped' | 'kicked' | 'denied' | 'terminal-closed' | 'full' | 'error'
export type ShareError = { code: string; message: string }
export type Terminal = { id: string; title: string }

/** What a guest's screen shows. A streaming source adds its own members to this union. */
export type Frame = { t: 'screen'; lines: string[] }

export type HostMessage =
  | { t: 'pending' }
  | { t: 'approved'; terminal: { title: string } }
  | Frame
  | { t: 'ended'; reason: EndReason }

/** One guest socket. `Share` only compares it by identity and hands it back to `io`. */
export type Connection = object

export type Client = { country: string | null; userAgent: string | null }

export type Guest = {
  id: string
  name: string
  status: GuestStatus
  requestedAt: number
  approvedAt: number | null
  client: Client
}

export type HostView = {
  phase: Phase
  terminal: Terminal | null
  link: string | null
  /** When the host asked for this share. */
  requestedAt: number | null
  /** When its link was ready. */
  startedAt: number | null
  lastError: ShareError | null
  guests: GuestView[]
}

export type GuestView = {
  id: string
  name: string
  status: 'pending' | 'approved'
  requestedAt: number
  approvedAt: number | null
  connections: number
  country: string | null
  userAgent: string | null
}

export type ShareIo<C extends Connection = Connection> = {
  send: (conn: C, message: HostMessage) => void
  close: (conn: C, reason: EndReason | 'protocol') => void
  changed: (view: HostView) => void
}

const MAX_GUESTS = 20
const MAX_CONNECTIONS_PER_GUEST = 4
const MAX_NAME_LENGTH = 32
const DEFAULT_NAME = 'Guest'

const PHASE_TRANSITIONS: Record<Phase, Partial<Record<PhaseEvent, Phase>>> = {
  idle: { start: 'starting' },
  starting: { ready: 'live', stop: 'stopping' },
  live: { stop: 'stopping' },
  stopping: { stopped: 'idle' },
}

const GUEST_TRANSITIONS: Record<GuestStatus, Partial<Record<GuestEvent, GuestStatus>>> = {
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

function cleanName(name: unknown) {
  if (typeof name !== 'string') return DEFAULT_NAME
  const visible = name.replace(UNSAFE_IN_NAME, '').trim()
  return [...visible].slice(0, MAX_NAME_LENGTH).join('').trimEnd() || DEFAULT_NAME
}

/** The only message a guest may send, or null for anything else. */
function parseHello(text: string) {
  let message: { t?: unknown; guest?: unknown; name?: unknown } | null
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
export class Share<C extends Connection = Connection> {
  #io: ShareIo<C>
  #now: () => number
  #phase: Phase = 'idle'
  #terminal: Terminal | null = null
  #link: string | null = null
  #requestedAt: number | null = null
  #startedAt: number | null = null
  #lastError: ShareError | null = null
  #latestFrame: () => Frame | null = () => null
  /** Denied and kicked guests stay here so their ids stay refused. */
  #guests = new Map<string, Guest>()
  #connections = new Map<C, { client: Client; guest: Guest | null }>()

  constructor(io: ShareIo<C>, { now = Date.now }: { now?: () => number } = {}) {
    this.#io = io
    this.#now = now
  }

  get view(): HostView {
    const guests: GuestView[] = []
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

  /** @param latestFrame What a guest who joins now should see first. */
  start(terminal: Terminal, latestFrame: () => Frame | null) {
    this.#enter('start')
    this.#terminal = terminal
    this.#latestFrame = latestFrame
    this.#requestedAt = this.#now()
    this.#lastError = null
    this.#changed()
  }

  ready(link: string) {
    this.#enter('ready')
    this.#link = link
    this.#startedAt = this.#now()
    this.#changed()
  }

  /**
   * @param reason What every guest is told.
   * @param error What the host is told, when this is a failure.
   */
  stop(reason: EndReason, error: ShareError | null = null) {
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

  connected(conn: C, client: Client) {
    if (this.#phase !== 'starting' && this.#phase !== 'live') return this.#end(conn, 'stopped')
    this.#connections.set(conn, { client, guest: null })
  }

  received(conn: C, text: string) {
    const connection = this.#connections.get(conn)
    if (!connection) return
    const hello = connection.guest ? null : parseHello(text)
    if (!hello) return this.#drop(conn)

    const guest = this.#guests.get(hello.id) ?? {
      ...hello,
      status: 'unknown' as GuestStatus,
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

  helloExpired(conn: C) {
    if (this.#connections.get(conn)?.guest === null) this.#drop(conn)
  }

  disconnected(conn: C) {
    const guest = this.#connections.get(conn)?.guest
    this.#connections.delete(conn)
    if (!guest) return
    if (this.#connectionsOf(guest).length === 0) this.#advance(guest, 'leave')
    this.#changed()
  }

  frame(frame: Frame) {
    for (const [conn, { guest }] of this.#connections) {
      if (guest?.status === 'approved') this.#io.send(conn, frame)
    }
  }

  /**
   * Applies the host's decision. A decision the guest's status does not allow changes nothing, so
   * a repeated click, or one that crosses with the guest leaving, is harmless.
   */
  decide(id: string, decision: 'approve' | 'deny' | 'kick') {
    const guest = this.#guests.get(id)
    if (!guest || !this.#advance(guest, decision)) return
    if (decision === 'approve') guest.approvedAt = this.#now()
    for (const conn of this.#connectionsOf(guest)) this.#tell(guest, conn)
    this.#changed()
  }

  #enter(event: PhaseEvent) {
    const next = PHASE_TRANSITIONS[this.#phase][event]
    if (!next) {
      const error = new Error(`Cannot ${event} a share that is ${this.#phase}.`)
      throw Object.assign(error, { code: 'conflict' })
    }
    this.#phase = next
  }

  /** @returns Whether the guest's status allows the event. */
  #advance(guest: Guest, event: GuestEvent): boolean {
    const next = GUEST_TRANSITIONS[guest.status][event]
    if (!next) return false
    guest.status = next
    if (next === 'unknown') this.#guests.delete(guest.id)
    return true
  }

  /** Tells one connection where its guest stands. */
  #tell(guest: Guest, conn: C) {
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

  #isFullFor(guest: Guest) {
    if (guest.status === 'unknown') return this.view.guests.length >= MAX_GUESTS
    return this.#connectionsOf(guest).length >= MAX_CONNECTIONS_PER_GUEST
  }

  #connectionsOf(guest: Guest) {
    return [...this.#connections].filter(([, c]) => c.guest === guest).map(([conn]) => conn)
  }

  #end(conn: C, reason: EndReason) {
    this.#connections.delete(conn)
    this.#io.send(conn, { t: 'ended', reason })
    this.#io.close(conn, reason)
  }

  #drop(conn: C) {
    this.disconnected(conn)
    this.#io.close(conn, 'protocol')
  }

  #changed() {
    this.#io.changed(this.view)
  }
}
