// @ts-check
import { accessSync, constants } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { PINGGY_EDGE } from './edge.mjs'
import { createRelayTunnel } from './relay-tunnel.mjs'
import { TunnelError } from './tunnel.mjs'

/**
 * An ssh program, and the file with the only host key it may accept.
 * @typedef {{ path: string, knownHosts: string }} Ssh
 */

/** @type {Ssh} */
export const SYSTEM_SSH = {
  path: '/usr/bin/ssh',
  knownHosts: fileURLToPath(new URL('pinggy-known-hosts', import.meta.url)),
}

/** ssh gives these a meaning even inside a quoted path, and `${` cannot be escaped. */
const UNUSABLE_IN_PATH = /["\\]|\$\{/

/** @param {Ssh} ssh */
export function isUsable({ path, knownHosts }) {
  if (UNUSABLE_IN_PATH.test(knownHosts)) return false
  try {
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

const START_TIMEOUT_MS = 30_000

const ADDRESS = /https:\/\/[a-z0-9-]+\.run\.pinggy-free\.link(?=\s|$)/
const HAS_AN_ADDRESS = /:\/\/|\.pinggy|\d+(?:[.-]\d+){3}|:[^:]*:/i

/**
 * Nothing of the host's own ssh setup takes part: no configuration, no key, no agent, no prompt,
 * and not their login name, which ssh sends when it gets no user name.
 * @param {number} port
 * @param {string} knownHosts
 */
const argumentsFor = (port, knownHosts) => [
  '-F',
  '/dev/null',
  '-T',
  '-p',
  '443',
  ...[
    'BatchMode=yes',
    'PubkeyAuthentication=no',
    'IdentityAgent=none',
    'IdentitiesOnly=yes',
    `UserKnownHostsFile="${knownHosts.replaceAll('%', '%%')}"`,
    'GlobalKnownHostsFile=/dev/null',
    'StrictHostKeyChecking=yes',
    'UpdateHostKeys=no',
    'ExitOnForwardFailure=yes',
    'ServerAliveInterval=30',
    'ServerAliveCountMax=3',
    'ConnectTimeout=15',
  ].flatMap((option) => ['-o', option]),
  '-R',
  `0:127.0.0.1:${port}`,
  'http@free.pinggy.io',
]

/** The environment without the variables that lead ssh to the host's agent or to a prompt. */
const cleanEnvironment = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SSH_')))

/**
 * ssh and Pinggy print the host's IP address, alone and as a part of the public hostname. A word
 * that could have one goes as a whole.
 * @param {string} line
 */
const withoutAddresses = (line) =>
  line.replace(/\S+/g, (word) => (HAS_AN_ADDRESS.test(word) ? '[address]' : word))

/**
 * A start that fails may end the share, or leave it waiting for Cloudflare. Its message must be
 * right in both cases, so it never says to share again.
 * @type {import('./relay-tunnel.mjs').RelayErrors}
 */
const errors = {
  missing: () =>
    new TunnelError(
      'tunnel-missing',
      "Pinggy needs this computer's ssh program (/usr/bin/ssh), which cannot be used here.",
    ),
  timeout: () =>
    new TunnelError(
      'tunnel-timeout',
      'Pinggy did not open a link within 30 seconds. Check your internet connection.',
    ),
  exited(step, lastOutput) {
    if (lastOutput.some((line) => line.includes('Host key verification failed'))) {
      return new TunnelError(
        'tunnel-unverified',
        'The server that answered for Pinggy did not show the key this plugin expects, so no link was opened. This network may redirect the connection, or Pinggy may have a new key.',
      )
    }
    return step === 'up'
      ? new TunnelError(
          'tunnel-exited',
          'The Pinggy link closed. Free Pinggy links last 60 minutes, and a lost connection closes them too. Share again for a new link.',
        )
      : new TunnelError(
          'tunnel-exited',
          'The connection to Pinggy ended before the link was ready. Check your internet connection.',
        )
  },
}

/**
 * A free Pinggy tunnel, opened by the system's ssh.
 * @param {object} options
 * @param {Ssh} options.ssh
 * @param {(message: string) => void} options.log
 * @param {import('./edge.mjs').Edge} [options.edge]
 * @param {import('./ws.mjs').Timers} [options.timers]
 * @param {() => number} [options.now]
 */
export function createPinggyTunnel({ ssh, log, edge = PINGGY_EDGE, timers, now }) {
  return createRelayTunnel(
    {
      program: 'ssh',
      startTimeoutMs: START_TIMEOUT_MS,
      find: async () => (isUsable(ssh) ? { path: ssh.path } : null),
      commandFor: (port) => ({
        args: argumentsFor(port, ssh.knownHosts),
        env: cleanEnvironment(),
        // The input stays open: what Pinggy does when it ends is not known.
        stdio: ['pipe', 'pipe', 'pipe'],
      }),
      addressIn: (line) => line.match(ADDRESS)?.[0],
      redact: withoutAddresses,
      errors,
    },
    { log, edge, timers, now },
  )
}
