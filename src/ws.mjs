// @ts-check
import { createHash } from 'node:crypto'

/** @typedef {import('node:stream').Duplex} Duplex */
/** @typedef {Pick<typeof globalThis, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'>} Timers */

const HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const CLOSE_TIMEOUT_MS = 1_000
const MAX_UNSENT_BYTES = 1024 * 1024

const OPCODE = { continuation: 0x0, text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa }

export const CLOSE_CODE = {
  normal: 1000,
  protocolError: 1002,
  unsupportedData: 1003,
  invalidText: 1007,
  policyViolation: 1008,
  messageTooBig: 1009,
}

class FrameError extends Error {
  /** @param {number} closeCode */
  constructor(closeCode) {
    super(`invalid WebSocket frame, close code ${closeCode}`)
    this.closeCode = closeCode
  }
}

/**
 * The `Sec-WebSocket-Accept` value for a valid upgrade request, or null for an invalid one.
 * @param {import('node:http').IncomingMessage} request
 */
export function handshakeAccept(request) {
  const { upgrade, 'sec-websocket-key': key, 'sec-websocket-version': version } = request.headers
  const valid =
    request.method === 'GET' &&
    upgrade?.toLowerCase() === 'websocket' &&
    version === '13' &&
    key !== undefined &&
    /^[A-Za-z0-9+/]{22}==$/.test(key)
  return valid ? createHash('sha1').update(key + HANDSHAKE_GUID).digest('base64') : null
}

/**
 * @param {number} opcode
 * @param {Buffer} payload
 */
function encodeFrame(opcode, payload) {
  const { length } = payload
  let header
  if (length < 126) {
    header = Buffer.from([0x80 | opcode, length])
  } else if (length < 65_536) {
    header = Buffer.from([0x80 | opcode, 126, 0, 0])
    header.writeUInt16BE(length, 2)
  } else {
    header = Buffer.alloc(10)
    header[0] = 0x80 | opcode
    header[1] = 127
    header.writeBigUInt64BE(BigInt(length), 2)
  }
  return Buffer.concat([header, payload])
}

/**
 * The first complete client frame in `input`, or null when more bytes are needed.
 * @param {Buffer} input
 * @param {number} maxPayload
 */
function decodeFrame(input, maxPayload) {
  if (input.length < 2) return null
  const final = (input[0] & 0x80) !== 0
  const opcode = input[0] & 0x0f
  const isControl = opcode >= 0x8
  const isMasked = (input[1] & 0x80) !== 0
  let length = input[1] & 0x7f
  if (input[0] & 0x70 || !isMasked || (isControl && (!final || length > 125))) {
    throw new FrameError(CLOSE_CODE.protocolError)
  }

  let maskAt = 2
  if (length === 126) {
    if (input.length < 4) return null
    length = input.readUInt16BE(2)
    maskAt = 4
  } else if (length === 127) {
    if (input.length < 10) return null
    length = Number(input.readBigUInt64BE(2))
    maskAt = 10
  }
  if (length > maxPayload) throw new FrameError(CLOSE_CODE.messageTooBig)

  const payloadAt = maskAt + 4
  const size = payloadAt + length
  if (input.length < size) return null
  const payload = Buffer.from(input.subarray(payloadAt, size))
  for (let i = 0; i < length; i++) payload[i] ^= input[maskAt + (i % 4)]
  return { final, opcode, payload, size }
}

/** Server end of one upgraded WebSocket. */
export class WebSocketConnection {
  /** @type {'open' | 'closing' | 'closed'} */
  #state = 'open'
  #socket
  #timers
  #maxMessageBytes
  #onText
  #input = Buffer.alloc(0)
  /** @type {Buffer | null} */
  #partialText = null
  #awaitingPong = false
  /** @type {ReturnType<typeof setTimeout> | undefined} */
  #closeTimer

  /**
   * @param {Duplex} socket Socket on which the 101 response was already written.
   * @param {object} options
   * @param {number} options.maxMessageBytes
   * @param {Timers} options.timers
   * @param {(text: string) => void} options.onText
   * @param {() => void} options.onClose Called once, when the socket is gone.
   */
  constructor(socket, { maxMessageBytes, timers, onText, onClose }) {
    this.#socket = socket
    this.#timers = timers
    this.#maxMessageBytes = maxMessageBytes
    this.#onText = onText
    socket.on('data', (chunk) => this.#receive(chunk))
    socket.on('end', () => this.terminate())
    socket.on('error', () => this.terminate())
    socket.on('close', () => {
      this.#state = 'closed'
      timers.clearTimeout(this.#closeTimer)
      onClose()
    })
  }

  /** @param {string} text */
  send(text) {
    if (this.#state === 'open') this.#write(OPCODE.text, Buffer.from(text))
  }

  /** Pings the peer, or drops it when it has been silent since the previous ping. */
  ping() {
    if (this.#state !== 'open') return
    if (this.#awaitingPong) return this.terminate()
    this.#awaitingPong = true
    this.#write(OPCODE.ping, Buffer.alloc(0))
  }

  /**
   * Sends a close frame, then waits for the peer's reply so that queued messages arrive first.
   * @param {number} code
   */
  close(code) {
    if (this.#state !== 'open') return
    this.#state = 'closing'
    this.#closeTimer = this.#timers.setTimeout(() => this.terminate(), CLOSE_TIMEOUT_MS)
    const payload = Buffer.alloc(2)
    payload.writeUInt16BE(code)
    this.#write(OPCODE.close, payload)
  }

  terminate() {
    this.#socket.destroy()
  }

  /** @param {Buffer} chunk */
  #receive(chunk) {
    this.#awaitingPong = false
    this.#input = Buffer.concat([this.#input, chunk])
    try {
      while (this.#state !== 'closed') {
        const frame = decodeFrame(this.#input, this.#maxMessageBytes)
        if (!frame) return
        this.#input = this.#input.subarray(frame.size)
        this.#handle(frame)
      }
    } catch (error) {
      if (!(error instanceof FrameError)) throw error
      this.#input = Buffer.alloc(0)
      this.close(error.closeCode)
    }
  }

  /** @param {{ final: boolean, opcode: number, payload: Buffer }} frame */
  #handle({ final, opcode, payload }) {
    if (opcode === OPCODE.close) {
      this.close(CLOSE_CODE.normal)
      this.#state = 'closed'
      this.#socket.end(() => this.terminate())
    } else if (this.#state === 'closing') {
      return
    } else if (opcode === OPCODE.ping) {
      this.#write(OPCODE.pong, payload)
    } else if (opcode === OPCODE.text || opcode === OPCODE.continuation) {
      this.#handleText(opcode, final, payload)
    } else if (opcode !== OPCODE.pong) {
      throw new FrameError(
        opcode === OPCODE.binary ? CLOSE_CODE.unsupportedData : CLOSE_CODE.protocolError,
      )
    }
  }

  /**
   * @param {number} opcode
   * @param {boolean} final
   * @param {Buffer} payload
   */
  #handleText(opcode, final, payload) {
    const continues = opcode === OPCODE.continuation
    if (continues !== (this.#partialText !== null)) throw new FrameError(CLOSE_CODE.protocolError)
    const message = this.#partialText ? Buffer.concat([this.#partialText, payload]) : payload
    if (message.length > this.#maxMessageBytes) throw new FrameError(CLOSE_CODE.messageTooBig)
    this.#partialText = final ? null : message
    if (!final) return
    let text
    try {
      text = new TextDecoder('utf-8', { fatal: true }).decode(message)
    } catch {
      throw new FrameError(CLOSE_CODE.invalidText)
    }
    this.#onText(text)
  }

  /**
   * @param {number} opcode
   * @param {Buffer} payload
   */
  #write(opcode, payload) {
    if (!this.#socket.writable) return
    if (this.#socket.writableLength > MAX_UNSENT_BYTES) return this.terminate()
    this.#socket.write(encodeFrame(opcode, payload))
  }
}
