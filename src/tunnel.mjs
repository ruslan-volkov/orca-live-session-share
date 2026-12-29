// @ts-check

/**
 * The share's server, as a tunnel sees it: where it listens, and how to recognise it from the
 * outside. Its answer to `probePath`, and to nothing else, carries `proof` in `PROOF_HEADER`.
 * @typedef {object} Origin
 * @property {number} port
 * @property {string} probePath
 * @property {string} proof
 */

/**
 * Makes the local server reachable by guests. One tunnel object serves one share.
 * @typedef {object} Tunnel
 * @property {(origin: Origin) => Promise<{ publicUrl: string }>} start
 *   Resolves once guests can use `publicUrl`, which has no trailing slash. Rejects with a
 *   `TunnelError` when the tunnel cannot come up or is stopped first.
 * @property {() => Promise<void>} stop
 *   May be called at any time, including while `start` is pending, and more than once.
 * @property {(callback: (error: TunnelError) => void) => void} onExit
 *   Registers the callback for a tunnel that goes down by itself after `start` resolved. It gets
 *   the reason.
 */

export const PROOF_HEADER = 'x-share-proof'

/**
 * What went wrong, as far as it changes what the host does next.
 * @typedef {'tunnel-missing' | 'tunnel-rate-limited' | 'tunnel-timeout' | 'tunnel-wrong-origin'
 *   | 'tunnel-unverified' | 'tunnel-exited' | 'tunnel-stopped'} TunnelErrorCode
 */

/** Why a tunnel is down, in words the host can act on. */
export class TunnelError extends Error {
  /**
   * @param {TunnelErrorCode} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/**
 * A tunnel to nowhere: guests must be on the host's own computer.
 * @returns {Tunnel}
 */
export function createLocalTunnel() {
  return {
    start: async ({ port }) => ({ publicUrl: `http://127.0.0.1:${port}` }),
    stop: async () => {},
    onExit: () => {},
  }
}
