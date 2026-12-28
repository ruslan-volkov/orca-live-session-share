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
 * @property {(callback: () => void) => void} onExit
 *   Registers the callback for a tunnel that goes down by itself after `start` resolved.
 */

export const PROOF_HEADER = 'x-share-proof'

const MESSAGES = {
  'tunnel-missing': 'cloudflared is missing or was changed. Install it again, then share.',
  'tunnel-rate-limited': 'Cloudflare refused a new tunnel. Wait a few minutes and try again.',
  'tunnel-timeout':
    'Cloudflare did not publish the link within 10 minutes. Try again later, not right away: every attempt opens another tunnel.',
  'tunnel-wrong-origin':
    'The link opened something other than this share, so it was not published. Turn off any proxy that changes web traffic and try again.',
  'tunnel-exited':
    'cloudflared stopped, so the link does not work. Check your internet connection and share again.',
  'tunnel-stopped': 'The share was stopped before its link was ready.',
}

/** Why a tunnel is down, in words the host can act on. */
export class TunnelError extends Error {
  /** @param {keyof typeof MESSAGES} code */
  constructor(code) {
    super(MESSAGES[code])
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
