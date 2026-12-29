import type { CloudflaredBinary } from './cloudflared-binary.ts'
import type { Edge } from './edge.ts'
import { createCloudflareEdge } from './edge.ts'
import type { RelayErrors } from './relay-tunnel.ts'
import { createRelayTunnel } from './relay-tunnel.ts'
import { TunnelError } from './tunnel.ts'
import type { Timers } from './ws.ts'

/** Cloudflare publishes the DNS record of a new tunnel after a few seconds, or after minutes. */
const START_TIMEOUT_MS = 10 * 60_000

const ADDRESS_LINE = /\|\s+(https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/
const RATE_LIMITED = /\b429\b|too many requests|rate.?limit/i

/**
 * An `ingress` rule in the host's own `config.yaml` replaces `--url`, and its `logfile` could
 * receive the token, so cloudflared gets an empty configuration.
 */
const argumentsFor = (port: number) => [
  'tunnel',
  '--config',
  '/dev/null',
  '--no-autoupdate',
  '--url',
  `http://127.0.0.1:${port}`,
]

/** The environment without the variables that configure cloudflared, for the same reason. */
const cleanEnvironment = () =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUNNEL_')))

/**
 * cloudflared prints the address of a failed request, and the query of that address has the token.
 */
const withoutQueries = (line: string) => line.replace(/\?\S*/g, '?[removed]')

const errors: RelayErrors = {
  missing: () =>
    new TunnelError(
      'tunnel-missing',
      'cloudflared is missing or was changed. Install it again, then share.',
    ),
  timeout: () =>
    new TunnelError(
      'tunnel-timeout',
      'Cloudflare did not publish the link within 10 minutes. Try again later, not right away: every attempt opens another tunnel.',
    ),
  exited: (step, lastOutput) =>
    step === 'launching' && lastOutput.some((line) => RATE_LIMITED.test(line))
      ? new TunnelError(
          'tunnel-rate-limited',
          'Cloudflare refused a new tunnel. Wait a few minutes and try again.',
        )
      : new TunnelError(
          'tunnel-exited',
          'cloudflared stopped, so the link does not work. Check your internet connection and share again.',
        ),
}

/** A Cloudflare quick tunnel. */
export function createCloudflaredTunnel({
  binary,
  log,
  edge = createCloudflareEdge(),
  timers,
  now,
}: {
  binary: Pick<CloudflaredBinary, 'check'>
  log: (message: string) => void
  edge?: Edge
  timers?: Timers
  now?: () => number
}) {
  return createRelayTunnel(
    {
      program: 'cloudflared',
      startTimeoutMs: START_TIMEOUT_MS,
      async find() {
        const found = await binary.check()
        return found.state === 'ready' ? found : null
      },
      commandFor: (port) => ({
        args: argumentsFor(port),
        env: cleanEnvironment(),
        stdio: ['ignore', 'ignore', 'pipe'],
      }),
      addressIn: (line) => line.match(ADDRESS_LINE)?.[1],
      redact: withoutQueries,
      errors,
    },
    { log, edge, timers, now },
  )
}
