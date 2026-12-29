/**
 * The share's server, as a tunnel sees it: where it listens, and how to recognise it from the
 * outside. Its answer to `probePath`, and to nothing else, carries `proof` in `PROOF_HEADER`.
 */
export type Origin = {
  port: number
  probePath: string
  proof: string
}

/** Makes the local server reachable by guests. One tunnel object serves one share. */
export type Tunnel = {
  /**
   * Resolves once guests can use `publicUrl`, which has no trailing slash. Rejects with a
   * `TunnelError` when the tunnel cannot come up or is stopped first.
   */
  start: (origin: Origin) => Promise<{ publicUrl: string }>
  /** May be called at any time, including while `start` is pending, and more than once. */
  stop: () => Promise<void>
  /**
   * Registers the callback for a tunnel that goes down by itself after `start` resolved. It gets
   * the reason.
   */
  onExit: (callback: (error: TunnelError) => void) => void
}

export const PROOF_HEADER = 'x-share-proof'

/** What went wrong, as far as it changes what the host does next. */
export type TunnelErrorCode =
  | 'tunnel-missing'
  | 'tunnel-rate-limited'
  | 'tunnel-timeout'
  | 'tunnel-wrong-origin'
  | 'tunnel-unverified'
  | 'tunnel-exited'
  | 'tunnel-stopped'

/** Why a tunnel is down, in words the host can act on. */
export class TunnelError extends Error {
  code: TunnelErrorCode

  constructor(code: TunnelErrorCode, message: string) {
    super(message)
    this.code = code
  }
}

/** A tunnel to nowhere: guests must be on the host's own computer. */
export function createLocalTunnel(): Tunnel {
  return {
    start: async ({ port }) => ({ publicUrl: `http://127.0.0.1:${port}` }),
    stop: async () => {},
    onExit: () => {},
  }
}
