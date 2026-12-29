import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import type { BinaryState } from '../src/cloudflared-binary.ts'
import type { DnsAnswer, Edge, ProbeRequest, ProbeResponse } from '../src/edge.ts'

export const HOSTNAME = 'made-up-words-here.trycloudflare.com'

/** What cloudflared 2026.12.2 prints, from real runs. Hostname and addresses are replaced. */
export const OUTPUT = {
  requesting: `2026-12-28T12:23:56Z INF Thank you for trying Cloudflare Tunnel. Doing so, without a Cloudflare account, is a quick way to experiment and try it out. However, be aware that these account-less Tunnels have no uptime guarantee, are subject to the Cloudflare Online Services Terms of Use (https://www.cloudflare.com/website-terms/), and Cloudflare reserves the right to investigate your use of Tunnels for violations of such terms. If you intend to use Tunnels in production you should use a pre-created named tunnel by following: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps
2026-12-28T12:23:56Z INF Requesting new quick Tunnel on trycloudflare.com...
`,
  created: `2026-12-28T12:24:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-28T12:24:01Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |
2026-12-28T12:24:01Z INF |  https://${HOSTNAME}                                              |
2026-12-28T12:24:01Z INF +--------------------------------------------------------------------------------------------+
2026-12-28T12:24:02Z INF Registered tunnel connection connIndex=0 connection=ce1eed2a-cbca-4e3f-9f32-e4936d1fa0d1 event=0 ip=192.0.2.7 location=mrs05 protocol=quic
`,
  refused: 'quick tunnel provisioning failed with status 429: [1015] rate limited\n',
  offline:
    'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host\n',
}

/** Polls until `condition` returns something truthy, and returns it. */
export async function until<T>(
  condition: () => T,
  what = String(condition),
  timeoutMs = 10_000,
): Promise<NonNullable<Awaited<T>>> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await condition()
    if (value) return value
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`timed out waiting for ${what}`)
}

export async function temporaryFolder(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'lss-test-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  return folder
}

/** The ids of the running processes that have `text` in their command line. */
export function processesWith(text: string) {
  return execFileSync('ps', ['-axo', 'pid=,stat=,command='], { encoding: 'utf8' })
    .split('\n')
    .filter((line) => line.includes(text) && !/^\s*\d+\s+Z/.test(line))
    .map((line) => Number.parseInt(line, 10))
}

/** Each test runs it through a symbolic link in its own folder, which holds the files it reads. */
const SCRIPT = `#!/bin/sh
folder=$(dirname "$0")
. "$folder/before"
env > "$folder/env"
printf '%s\\n' "$@" > "$folder/arguments"
echo $$ > "$folder/pid.new" && mv "$folder/pid.new" "$folder/pid"
cat "$folder/stdout"
cat "$folder/stderr" >&2
. "$folder/after"
`

let scriptPath: string | null = null

/**
 * Writes the script once for all tests: macOS checks every new executable file the first time it
 * runs, which takes a quarter of a second.
 */
function sharedScript() {
  if (scriptPath) return scriptPath
  const folder = mkdtempSync(join(tmpdir(), 'lss-script-'))
  process.on('exit', () => rmSync(folder, { recursive: true, force: true }))
  scriptPath = join(folder, 'program')
  writeFileSync(scriptPath, SCRIPT, { mode: 0o755 })
  return scriptPath
}

export type ProgramOptions = {
  name: string
  stdout?: string
  stderr?: string
  then: string
  ignoresTerm?: boolean
}

/**
 * An executable called `name` that prints `stdout` and `stderr`, then runs `then` in the shell.
 * `folder` is in the command line of its watchdog, and of nothing else once `then` runs `exec`.
 */
export async function fakeProgram(
  t: TestContext,
  { name, stdout = '', stderr = '', then, ignoresTerm = false }: ProgramOptions,
) {
  const folder = await temporaryFolder(t)
  const file = (part: string) => join(folder, part)
  const path = file(name)
  await writeFile(file('stdout'), stdout)
  await writeFile(file('stderr'), stderr)
  await writeFile(file('before'), ignoresTerm ? "trap '' TERM" : '')
  await writeFile(file('after'), then)
  await symlink(sharedScript(), path)
  const fake = {
    path,
    folder,
    wasStarted: () => existsSync(file('pid')),
    pid: () => Number(readFileSync(file('pid'), 'utf8')),
    isRunning: () => isRunning(fake.pid()),
    arguments: () => readFileSync(file('arguments'), 'utf8').trimEnd().split('\n'),
    environment: () => readFileSync(file('env'), 'utf8'),
  }
  t.after(() => {
    if (fake.wasStarted() && fake.isRunning()) process.kill(fake.pid(), 'SIGKILL')
  })
  return fake
}

export type CloudflaredOptions = { output?: string; then?: string; ignoresTerm?: boolean }

/** A fake that prints `output` as cloudflared does. */
export async function fakeCloudflared(
  t: TestContext,
  {
    output = OUTPUT.requesting + OUTPUT.created,
    then = 'exec sleep 60',
    ignoresTerm,
  }: CloudflaredOptions = {},
) {
  const fake = await fakeProgram(t, { name: 'cloudflared', stderr: output, then, ignoresTerm })
  return {
    ...fake,
    binary: {
      check: async (): Promise<BinaryState> => ({
        state: 'ready',
        version: '2026.12.2',
        path: fake.path,
      }),
    },
    /** The address given with `--url`. */
    origin: () => fake.arguments().at(-1) as string,
  }
}

export function isRunning(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

export type Respond = (
  request: ProbeRequest,
) => ProbeResponse | null | Promise<ProbeResponse | null>

export type FakeEdge = Edge & {
  dns: DnsAnswer
  respond: Respond
  questions: string[]
  probes: ProbeRequest[]
}

/** The relay's side: DNS says what `dns` holds, and `respond` answers every probe. */
export function fakeEdge(respond: Respond) {
  const edge: FakeEdge = {
    dns: { state: 'found', addresses: ['192.0.2.1', '192.0.2.2'] },
    respond,
    questions: [],
    probes: [],
    resolve: async (hostname) => {
      edge.questions.push(hostname)
      return edge.dns
    },
    get: async (request) => {
      edge.probes.push(request)
      return edge.respond(request)
    },
  }
  return edge
}

/** An edge that forwards each probe to the address the fake `program` was started with. */
export const forwardingEdge = (program: { origin: () => string }) =>
  fakeEdge(
    ({ path }) =>
      new Promise((resolve, reject) => {
        http
          .get(program.origin() + path, (response) => {
            response.resume()
            resolve({ status: response.statusCode as number, headers: response.headers })
          })
          .on('error', reject)
      }),
  )
