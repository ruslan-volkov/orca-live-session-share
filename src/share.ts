import { randomUUID } from 'node:crypto'

export type Phase = 'idle' | 'starting' | 'live' | 'stopping'
export type PhaseEvent = 'start' | 'ready' | 'stop' | 'stopped'
export type GuestStatus = 'unknown' | 'pending' | 'approved' | 'denied' | 'kicked'
export type GuestEvent = 'hello' | 'approve' | 'deny' | 'kick' | 'leave'
export type EndReason = 'stopped' | 'kicked' | 'denied' | 'terminal-closed' | 'full' | 'error'
export type ShareError = { code: string; message: string }
export type Terminal = {
  id: string
  title: string
  /** The one that listed the terminal at the start, or null when that is not known. */
  workspace: { id: string; name: string } | null
}

/** What a guest's screen shows. A streaming source adds its own members to this union. */
export type Frame = { t: 'screen'; lines: string[] }

/**
 * A prompt that a guest wrote for the host to copy. Its text never changes and no other suggestion
 * gets its id, so the id names the text that the host read beside it. It is replaced, never
 * changed in place, so a view that the host already has keeps what it said.
 */
export type Suggestion = Readonly<{
  id: string
  text: string
  sentAt: number
  status: 'pending' | 'copied'
}>

export type HostMessage =
  | { t: 'pending' }
  | { t: 'approved'; terminal: { title: string } }
  | Frame
  | { t: 'suggestion'; status: Suggestion['status'] | 'dismissed' }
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
  suggestion: Suggestion | null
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
  suggestion: Suggestion | null
}

export type ShareIo<C extends Connection = Connection> = {
  send: (conn: C, message: HostMessage) => void
  close: (conn: C, reason: EndReason | 'protocol') => void
  changed: (view: HostView) => void
}

const MAX_GUESTS = 20
const MAX_CONNECTIONS_PER_GUEST = 4
const MAX_NAME_LENGTH = 32
const MAX_SUGGESTION_LENGTH = 500
/** How long the panel's list must stand still before a press in it counts. */
export const READING_TIME_MS = 1_000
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
 * What a person cannot see, or what changes how the rest is read: control characters, line
 * separators, format characters such as bidirectional overrides, and the characters that Unicode
 * draws as nothing, such as variation selectors and blank fillers. With any of them, a guest's text
 * could hold more than the host reads. A text made only of them would show as empty.
 */
const UNSAFE_IN_TEXT = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029\u2800]/gu

/**
 * Half of a surrogate pair is replaced first. Otherwise the removal of what stands between two
 * halves could join them into a character that is itself unsafe.
 */
const removeUnsafe = (text: string) => text.toWellFormed().replace(UNSAFE_IN_TEXT, '')

const cut = (text: string, length: number) => [...text].slice(0, length).join('').trimEnd()

function cleanName(name: unknown) {
  if (typeof name !== 'string') return DEFAULT_NAME
  return cut(removeUnsafe(name).trim(), MAX_NAME_LENGTH) || DEFAULT_NAME
}

/**
 * One line that the host can paste in a terminal after reading it. A line break would press Enter
 * there and a control character could start an escape sequence, so whitespace becomes spaces
 * before the unsafe characters go. An empty result means no suggestion.
 */
function cleanSuggestion(text: string) {
  const line = removeUnsafe(text.replace(/\p{White_Space}+/gu, ' '))
  return cut(line.replace(/ {2,}/g, ' ').trim(), MAX_SUGGESTION_LENGTH)
}

type Hello = { t: 'hello'; id: string; name: string }
type GuestMessage = Hello | { t: 'suggest'; text: string }

function parseGuestMessage(text: string): GuestMessage | null {
  let message: { t?: unknown; guest?: unknown; name?: unknown; text?: unknown } | null
  try {
    message = JSON.parse(text)
  } catch {
    return null
  }
  if (message?.t === 'hello') {
    if (typeof message.guest !== 'string' || !/^[0-9a-f]{32}$/.test(message.guest)) return null
    return { t: 'hello', id: message.guest, name: cleanName(message.name) }
  }
  if (message?.t === 'suggest' && typeof message.text === 'string') {
    return { t: 'suggest', text: cleanSuggestion(message.text) }
  }
  return null
}

const conflict = (message: string) => Object.assign(new Error(message), { code: 'conflict' })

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
  /** What the panel lists for the host to act on: the requests to join, then the suggestions. */
  #rows = ''
  #rowsMovedAt = 0

  constructor(io: ShareIo<C>, { now = Date.now }: { now?: () => number } = {}) {
    this.#io = io
    this.#now = now
  }

  get view(): HostView {
    const guests: GuestView[] = []
    for (const guest of this.#guests.values()) {
      const { id, name, status, requestedAt, approvedAt, client, suggestion } = guest
      if (status !== 'pending' && status !== 'approved') continue
      const connections = this.#connectionsOf(guest).length
      guests.push({ id, name, status, requestedAt, approvedAt, connections, ...client, suggestion })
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
    const message = parseGuestMessage(text)
    const { guest } = connection
    if (message?.t === 'hello' && !guest) return this.#join(conn, connection, message)
    if (message?.t === 'suggest' && guest?.status === 'approved') {
      return this.#suggest(conn, guest, message.text)
    }
    this.#drop(conn)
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
   * a repeated click, or one that crosses with the guest leaving, is harmless. Approve and deny
   * also change nothing when the list has just moved. Kick always acts, or a guest could keep
   * watching by moving the list.
   */
  decide(id: string, decision: 'approve' | 'deny' | 'kick') {
    if (decision !== 'kick' && this.#listJustMoved) return
    const guest = this.#guests.get(id)
    if (!guest || !this.#advance(guest, decision)) return
    if (decision === 'approve') guest.approvedAt = this.#now()
    for (const conn of this.#connectionsOf(guest)) this.#tell(guest, conn)
    this.#changed()
  }

  /**
   * The text that the host read under this id, for the clipboard. Throws `conflict` when no
   * suggestion has the id, and when the list has just moved, because the host would otherwise paste
   * what the clipboard held before.
   */
  textToCopy(id: string) {
    const suggestion = this.#suggesterOf(id)?.suggestion
    if (!suggestion) throw conflict('That suggestion is gone. Nothing was copied.')
    if (this.#listJustMoved) {
      throw conflict('The list has just changed. Check the suggestion, then press Copy again.')
    }
    return suggestion.text
  }

  copied(id: string) {
    const guest = this.#suggesterOf(id)
    if (guest?.suggestion?.status !== 'pending') return
    guest.suggestion = { ...guest.suggestion, status: 'copied' }
    this.#tellSuggestion(guest, 'copied')
    this.#changed()
  }

  /** Changes nothing when the list has just moved. */
  dismiss(id: string) {
    if (this.#listJustMoved) return
    const guest = this.#suggesterOf(id)
    if (!guest?.suggestion) return
    const { status } = guest.suggestion
    guest.suggestion = null
    if (status === 'pending') this.#tellSuggestion(guest, 'dismissed')
    this.#changed()
  }

  /**
   * Whether a row of the panel's list came or went in the last second. The host's own press can do
   * that, and so can a guest at any moment. Another row is then under the host's pointer, and the
   * second press of a double click would act on a guest or a suggestion that the host did not choose.
   */
  get #listJustMoved() {
    return this.#now() - this.#rowsMovedAt < READING_TIME_MS
  }

  #join(conn: C, connection: { client: Client; guest: Guest | null }, { id, name }: Hello) {
    const guest = this.#guests.get(id) ?? {
      id,
      name,
      status: 'unknown' as GuestStatus,
      requestedAt: this.#now(),
      approvedAt: null,
      client: connection.client,
      suggestion: null,
    }
    if (this.#isFullFor(guest)) return this.#end(conn, 'full')

    connection.guest = guest
    guest.client = connection.client
    this.#guests.set(guest.id, guest)
    this.#advance(guest, 'hello')
    this.#tell(guest, conn)
    this.#changed()
  }

  /**
   * Fills the guest's slot, unless the host has not acted yet on what is in it. Then the guest
   * cannot change what the host reads, and the connection is told that it still waits.
   */
  #suggest(conn: C, guest: Guest, text: string) {
    if (guest.suggestion?.status === 'pending') {
      return this.#io.send(conn, { t: 'suggestion', status: 'pending' })
    }
    if (text === '') return
    guest.suggestion = { id: randomUUID(), text, sentAt: this.#now(), status: 'pending' }
    this.#tellSuggestion(guest, 'pending')
    this.#changed()
  }

  #enter(event: PhaseEvent) {
    const next = PHASE_TRANSITIONS[this.#phase][event]
    if (!next) {
      throw conflict(`Cannot ${event} a share that is ${this.#phase}.`)
    }
    this.#phase = next
  }

  /** @returns Whether the guest's status allows the event. */
  #advance(guest: Guest, event: GuestEvent): boolean {
    const next = GUEST_TRANSITIONS[guest.status][event]
    if (!next) return false
    guest.status = next
    if (next !== 'approved') guest.suggestion = null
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
      if (guest.suggestion?.status === 'pending') {
        this.#io.send(conn, { t: 'suggestion', status: 'pending' })
      }
    }
  }

  #tellSuggestion(guest: Guest, status: Suggestion['status'] | 'dismissed') {
    for (const conn of this.#connectionsOf(guest)) this.#io.send(conn, { t: 'suggestion', status })
  }

  #suggesterOf(id: string) {
    return [...this.#guests.values()].find((guest) => guest.suggestion?.id === id)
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
    const view = this.view
    const rows = view.guests
      .flatMap(({ id, status, suggestion }) => [
        status === 'pending' ? id : [],
        suggestion?.id ?? [],
      ])
      .join()
    if (rows !== this.#rows) {
      this.#rows = rows
      this.#rowsMovedAt = this.#now()
    }
    this.#io.changed(view)
  }
}
