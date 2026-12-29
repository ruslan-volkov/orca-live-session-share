import type { ChildProcess, StdioOptions } from 'node:child_process'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import type { Edge, ProbeResponse } from './edge.ts'
import type { Origin, Tunnel } from './tunnel.ts'
import { PROOF_HEADER, TunnelError } from './tunnel.ts'
import type { Timers } from './ws.ts'

/**
 * `new` goes through each step in this order to `up`. Any step can go to `down`, which is final.
 */
export type Step = 'new' | 'checking' | 'launching' | 'resolving' | 'probing' | 'up' | 'down'

/** A service that gives this computer a public address, and the program that connects to it. */
export type Relay = {
  /** What the log calls the program. */
  program: string
  startTimeoutMs: number
  /** Null when the program cannot be used. */
  find: () => Promise<{ path: string; version?: string } | null>
  commandFor: (port: number) => Command
  /** The public address, when this line of output has it. */
  addressIn: (line: string) => string | undefined
  /** Removes what the log must not have. */
  redact: (line: string) => string
  errors: RelayErrors
}

export type Command = {
  args: string[]
  env: NodeJS.ProcessEnv
  /**
   * An output that is a pipe is read, for the address and for what the log says after a failure.
   */
  stdio: StdioOptions
}

export type RelayErrors = {
  missing: () => TunnelError
  timeout: () => TunnelError
  /** `step` is where the program ended by itself. */
  exited: (step: Step, lastOutput: string[]) => TunnelError
}

export type RelayOptions = {
  log: (message: string) => void
  edge: Edge
  timers?: Timers
  now?: () => number
}

const KILL_AFTER_MS = 1_000
const DNS_POLL_MS = 1_000
const DNS_REPORT_MS = 30_000
/**
 * How long the name servers must stay silent before the link is probed without them. One lost
 * answer must not end the wait: a probe sent before the record exists makes the system resolver
 * remember for a minute that the name is missing.
 */
const BLIND_WAIT_MS = 12_000
const PROBE_RETRY_MS = 2_000
const KEPT_OUTPUT_LINES = 3
const MAX_OUTPUT_LINE_LENGTH = 300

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

const inSeconds = (ms: number) => `${Math.round(ms / 1_000)} s`

function judge(response: ProbeResponse | null, proof: string): 'ours' | 'not-ready' | 'foreign' {
  if (response?.headers[PROOF_HEADER] === proof) return 'ours'
  if (!response || response.status >= 500 || response.status === 429) return 'not-ready'
  return 'foreign'
}

/** A tunnel through a relay. It is up only once a request from the outside reached this share. */
export function createRelayTunnel(
  relay: Relay,
  { log, edge, timers = globalThis, now = Date.now }: RelayOptions,
): Tunnel {
  let step: Step = 'new'
  /** Aborted on `down`, with the reason. */
  const life = new AbortController()
  const { signal } = life
  const ended: Promise<never> = new Promise((_, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason))
  })
  ended.catch(() => {})

  let child: ChildProcess | null = null
  let childGone: Promise<void> = Promise.resolve()
  let killing: Promise<void> | null = null
  const lastOutput: string[] = []
  const alarms: Set<ReturnType<typeof setTimeout>> = new Set()
  let exitCallback: (error: any) => void = () => {}

  function enter(next: Step, description: string) {
    signal.throwIfAborted()
    step = next
    log(`tunnel: ${description}`)
  }

  const alarm = (ms: number) =>
    new Promise((resolve) => alarms.add(timers.setTimeout(resolve, ms))) as Promise<void>

  const unlessDown = <T>(promise: Promise<T>) => Promise.race([promise, ended])

  function goDown(reason: Error & { code?: string }) {
    if (step === 'down') return
    const last = step
    step = 'down'
    life.abort(reason)
    void kill()
    if (reason.code === 'tunnel-stopped') return log('tunnel: stopped')
    log(`tunnel: down at step "${last}", ${reason.code ?? reason.message}`)
    if (lastOutput.length > 0) log(`tunnel: ${relay.program} said: ${lastOutput.join(' / ')}`)
    if (last === 'up') exitCallback(reason)
  }

  function kill() {
    killing ??= new Promise((resolve) => {
      const escalation = timers.setTimeout(() => {
        child?.kill('SIGKILL')
        resolve()
      }, KILL_AFTER_MS)
      void childGone.then(() => {
        timers.clearTimeout(escalation)
        resolve()
      })
      child?.kill('SIGTERM')
    })
    return killing
  }

  /** @returns The public address, once the program prints it. */
  function launch(path: string, port: number): Promise<string> {
    const { args, env, stdio } = relay.commandFor(port)
    const spawned = spawn('/bin/sh', ['-c', WATCHDOG, 'lss-tunnel', path, ...args], { env, stdio })
    child = spawned
    childGone = new Promise((resolve) => {
      spawned.on('error', () => resolve())
      spawned.on('close', () => resolve())
    })
    void childGone.then(() => goDown(relay.errors.exited(step, lastOutput)))
    return new Promise((resolve) => {
      for (const output of [spawned.stdout, spawned.stderr]) {
        if (!output) continue
        createInterface({ input: output }).on('line', (line) => {
          lastOutput.push(relay.redact(line).slice(0, MAX_OUTPUT_LINE_LENGTH))
          if (lastOutput.length > KEPT_OUTPUT_LINES) lastOutput.shift()
          const address = relay.addressIn(line)
          if (address) resolve(address)
        })
      }
    })
  }

  /**
   * Never asks the system resolver, which would remember for a minute that the name was missing.
   * @returns Null when no name server can be reached.
   */
  async function findAddresses(hostname: string): Promise<string[] | null> {
    const askedAt = now()
    let reportedAt = askedAt
    /** Since when no name server has answered, or null while they answer. */
    let silentSince: number | null = null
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

  /** Resolves once a request from the outside gets this share's own answer. */
  async function probe(
    hostname: string,
    addresses: string[] | null,
    { probePath: path, proof }: Origin,
  ) {
    for (;;) {
      const response = await unlessDown(edge.get({ hostname, addresses, path, signal }))
      const verdict = judge(response, proof)
      if (verdict === 'ours') return
      if (verdict === 'foreign') {
        throw new TunnelError(
          'tunnel-wrong-origin',
          'The link opened something other than this share, so it was not published. Turn off any proxy that changes web traffic and try again.',
        )
      }
      await unlessDown(alarm(PROBE_RETRY_MS))
    }
  }

  async function bringUp(origin: Origin) {
    const startedAt = now()
    enter('checking', `checking ${relay.program}`)
    const found = await unlessDown(relay.find())
    if (!found) throw relay.errors.missing()

    enter('launching', ['starting', relay.program, found.version].filter(Boolean).join(' '))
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
      void alarm(relay.startTimeoutMs).then(() => goDown(relay.errors.timeout()))
      try {
        return await bringUp(origin)
      } catch (error: any) {
        goDown(error)
        throw signal.reason
      } finally {
        for (const id of alarms) timers.clearTimeout(id)
      }
    },
    stop() {
      goDown(new TunnelError('tunnel-stopped', 'The share was stopped before its link was ready.'))
      return kill()
    },
    onExit(callback) {
      exitCallback = callback
    },
  }
}
