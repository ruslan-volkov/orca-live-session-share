// @ts-check
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { createEdge } from './edge.mjs'
import { PROOF_HEADER, TunnelError } from './tunnel.mjs'

/** @typedef {import('./edge.mjs').ProbeResponse} ProbeResponse */
/** @typedef {import('./tunnel.mjs').Origin} Origin */

/**
 * `new` goes through each step in this order to `up`. Any step can go to `down`, which is final.
 * @typedef {'new' | 'checking' | 'launching' | 'resolving' | 'probing' | 'up' | 'down'} Step
 */

/** Cloudflare publishes the DNS record of a new tunnel after a few seconds, or after minutes. */
const START_TIMEOUT_MS = 10 * 60_000
const KILL_AFTER_MS = 1_000
const DNS_POLL_MS = 1_000
const DNS_REPORT_MS = 30_000
/**
 * How long the zone's name servers must stay silent before the link is probed without them. One
 * lost answer must not end the wait: a probe sent before the record exists makes the system
 * resolver remember for a minute that the name is missing.
 */
const BLIND_WAIT_MS = 12_000
const PROBE_RETRY_MS = 2_000
const KEPT_OUTPUT_LINES = 3
const MAX_OUTPUT_LINE_LENGTH = 300

const ADDRESS_LINE = /\|\s+(https:\/\/[a-z0-9-]+\.trycloudflare\.com)\s+\|/
const RATE_LIMITED = /\b429\b|too many requests|rate.?limit/i

/**
 * Becomes the command it is given, and leaves a watcher that kills that command once this process
 * is gone. A SIGKILL gives this process no chance to do it. The watcher gives up as soon as the
 * command is gone, because its pid can then belong to something else.
 */
const WATCHDOG = `
(
  while kill -0 $$ 2>/dev/null && kill -0 "$PPID" 2>/dev/null; do sleep 1; done
  if ! kill -0 "$PPID" 2>/dev/null; then
    kill $$ 2>/dev/null && sleep 1 && kill $$ 2>/dev/null && sleep 1 && kill -9 $$ 2>/dev/null
  fi
) </dev/null >/dev/null 2>&1 &
exec "$@"
`

/**
 * An `ingress` rule in the host's own `config.yaml` replaces `--url`, and its `logfile` could
 * receive the token, so cloudflared gets an empty configuration.
 * @param {number} port
 */
const argumentsFor = (port) => [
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
 * @param {string} line
 */
const withoutQueries = (line) =>
  line.replace(/\?\S*/g, '?[removed]').slice(0, MAX_OUTPUT_LINE_LENGTH)

/** @param {number} ms */
const inSeconds = (ms) => `${Math.round(ms / 1_000)} s`

/**
 * @param {ProbeResponse | null} response
 * @param {string} proof
 * @returns {'ours' | 'not-ready' | 'foreign'}
 */
function judge(response, proof) {
  if (response?.headers[PROOF_HEADER] === proof) return 'ours'
  if (!response || response.status >= 500 || response.status === 429) return 'not-ready'
  return 'foreign'
}

/**
 * A Cloudflare quick tunnel. It is up only once a request from the outside reached this share.
 * @param {object} options
 * @param {Pick<import('./cloudflared-binary.mjs').CloudflaredBinary, 'check'>} options.binary
 * @param {(message: string) => void} options.log
 * @param {import('./edge.mjs').Edge} [options.edge]
 * @param {import('./ws.mjs').Timers} [options.timers]
 * @param {() => number} [options.now]
 * @returns {import('./tunnel.mjs').Tunnel}
 */
export function createCloudflaredTunnel({
  binary,
  log,
  edge = createEdge(),
  timers = globalThis,
  now = Date.now,
}) {
  /** @type {Step} */
  let step = 'new'
  /** Aborted on `down`, with the reason. */
  const life = new AbortController()
  const { signal } = life
  /** @type {Promise<never>} */
  const ended = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  ended.catch(() => {})

  /** @type {import('node:child_process').ChildProcess | null} */
  let child = null
  /** @type {Promise<void>} */
  let childGone = Promise.resolve()
  /** @type {Promise<void> | null} */
  let killing = null
  /** @type {string[]} */
  const lastOutput = []
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const alarms = new Set()
  let exitCallback = () => {}

  /**
   * @param {Step} next
   * @param {string} description
   */
  function enter(next, description) {
    signal.throwIfAborted()
    step = next
    log(`tunnel: ${description}`)
  }

  /** @param {number} ms */
  const alarm = (ms) =>
    /** @type {Promise<void>} */ (
      new Promise((resolve) => alarms.add(timers.setTimeout(resolve, ms)))
    )

  /**
   * @template T
   * @param {Promise<T>} promise
   */
  const unlessDown = (promise) => Promise.race([promise, ended])

  /** @param {Error & { code?: string }} reason */
  function goDown(reason) {
    if (step === 'down') return
    const last = step
    step = 'down'
    life.abort(reason)
    kill()
    if (reason.code === 'tunnel-stopped') return log('tunnel: stopped')
    log(`tunnel: down at step "${last}", ${reason.code ?? reason.message}`)
    if (lastOutput.length > 0) log(`tunnel: cloudflared said: ${lastOutput.join(' / ')}`)
    if (last === 'up') exitCallback()
  }

  function kill() {
    killing ??= new Promise((resolve) => {
      const escalation = timers.setTimeout(() => {
        child?.kill('SIGKILL')
        resolve()
      }, KILL_AFTER_MS)
      childGone.then(() => {
        timers.clearTimeout(escalation)
        resolve()
      })
      child?.kill('SIGTERM')
    })
    return killing
  }

  /**
   * @param {string} path
   * @param {number} port
   * @returns {Promise<string>} The public address, once cloudflared prints it.
   */
  function launch(path, port) {
    const spawned = spawn('/bin/sh', ['-c', WATCHDOG, 'lss-tunnel', path, ...argumentsFor(port)], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: cleanEnvironment(),
    })
    child = spawned
    childGone = new Promise((resolve) => {
      spawned.on('error', () => resolve())
      spawned.on('close', () => resolve())
    })
    childGone.then(() => {
      const isRefusal = step === 'launching' && lastOutput.some((line) => RATE_LIMITED.test(line))
      goDown(new TunnelError(isRefusal ? 'tunnel-rate-limited' : 'tunnel-exited'))
    })
    return new Promise((resolve) => {
      createInterface({ input: spawned.stderr }).on('line', (line) => {
        lastOutput.push(withoutQueries(line))
        if (lastOutput.length > KEPT_OUTPUT_LINES) lastOutput.shift()
        const address = line.match(ADDRESS_LINE)?.[1]
        if (address) resolve(address)
      })
    })
  }

  /**
   * Never asks the system resolver, which would remember for a minute that the name was missing.
   * @param {string} hostname
   * @returns {Promise<string[] | null>} Null when the zone's name servers cannot be reached.
   */
  async function findAddresses(hostname) {
    const askedAt = now()
    let reportedAt = askedAt
    /** @type {number | null} Since when no name server has answered, or null while they answer. */
    let silentSince = null
    for (;;) {
      const answer = await unlessDown(edge.resolve(hostname))
      if (answer.state === 'found') return answer.addresses
      silentSince = answer.state === 'unreachable' ? (silentSince ?? now()) : null
      if (silentSince !== null && now() - silentSince >= BLIND_WAIT_MS) return null
      if (now() - reportedAt >= DNS_REPORT_MS) {
        reportedAt = now()
        log(`tunnel: no DNS record after ${inSeconds(reportedAt - askedAt)}, still waiting`)
      }
      await unlessDown(alarm(DNS_POLL_MS))
    }
  }

  /**
   * Resolves once a request from the outside gets this share's own answer.
   * @param {string} hostname
   * @param {string[] | null} addresses
   * @param {Origin} origin
   */
  async function probe(hostname, addresses, { probePath: path, proof }) {
    for (;;) {
      const response = await unlessDown(edge.get({ hostname, addresses, path, signal }))
      const verdict = judge(response, proof)
      if (verdict === 'ours') return
      if (verdict === 'foreign') throw new TunnelError('tunnel-wrong-origin')
      await unlessDown(alarm(PROBE_RETRY_MS))
    }
  }

  /** @param {Origin} origin */
  async function bringUp(origin) {
    const startedAt = now()
    enter('checking', 'checking cloudflared')
    const found = await unlessDown(binary.check())
    if (found.state !== 'ready') throw new TunnelError('tunnel-missing')

    enter('launching', `starting cloudflared ${found.version}`)
    const publicUrl = await unlessDown(launch(found.path, origin.port))
    const { hostname } = new URL(publicUrl)

    enter('resolving', 'got an address, waiting for its DNS record')
    const addresses = await findAddresses(hostname)

    enter('probing', addresses ? 'probing the link' : 'no name server answers, probing the link')
    await probe(hostname, addresses, origin)

    enter('up', `up, the start took ${inSeconds(now() - startedAt)}`)
    return { publicUrl }
  }

  return {
    async start(origin) {
      alarm(START_TIMEOUT_MS).then(() => goDown(new TunnelError('tunnel-timeout')))
      try {
        return await bringUp(origin)
      } catch (/** @type {any} */ error) {
        goDown(error)
        throw signal.reason
      } finally {
        for (const id of alarms) timers.clearTimeout(id)
      }
    },
    stop() {
      goDown(new TunnelError('tunnel-stopped'))
      return kill()
    },
    onExit(callback) {
      exitCallback = callback
    },
  }
}
