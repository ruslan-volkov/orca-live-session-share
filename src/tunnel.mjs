// @ts-check

/**
 * Makes the local server reachable by guests. One tunnel object serves one share.
 * @typedef {object} Tunnel
 * @property {(localPort: number) => Promise<{ publicUrl: string }>} start
 *   `publicUrl` has no trailing slash.
 * @property {() => Promise<void>} stop
 *   May be called at any time, including while `start` is pending, and more than once.
 * @property {(callback: () => void) => void} onExit
 *   Registers the callback for a tunnel that goes down after `start`.
 */

/**
 * A tunnel to nowhere: guests must be on the host's own computer.
 * @returns {Tunnel}
 */
export function createLocalTunnel() {
  return {
    start: async (localPort) => ({ publicUrl: `http://127.0.0.1:${localPort}` }),
    stop: async () => {},
    onExit: () => {},
  }
}
