import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import type { TestContext } from 'node:test'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import type { BinaryState } from '../src/cloudflared-binary.ts'
import { createCloudflaredTunnel } from '../src/cloudflared-tunnel.ts'
import type { DnsAnswer, ProbeResponse } from '../src/edge.ts'
import type { TunnelError } from '../src/tunnel.ts'
import { PROOF_HEADER } from '../src/tunnel.ts'
import type { CloudflaredOptions, Respond } from '../test-support/cloudflared.ts'
import {
  fakeCloudflared,
  fakeEdge,
  HOSTNAME,
  OUTPUT,
  processesWith,
  until,
} from '../test-support/cloudflared.ts'
import { manualTimers } from '../test-support/timers.ts'

const ORIGIN = { port: 47617, probePath: '/probe-path', proof: 'the-proof' }
const PUBLIC_URL = `https://${HOSTNAME}`
const OURS = { status: 404, headers: { [PROOF_HEADER]: ORIGIN.proof } }
const ABSENT: DnsAnswer = { state: 'absent' }
const UNREACHABLE: DnsAnswer = { state: 'unreachable' }
const SECRET = 'c0ffee'.repeat(8)

type Options = CloudflaredOptions & { dns?: DnsAnswer; respond?: Respond }

type Scene = Awaited<ReturnType<typeof setUp>>

async function setUp(t: TestContext, { dns, respond = () => OURS, ...executable }: Options = {}) {
  const cloudflared = await fakeCloudflared(t, executable)
  const timers = manualTimers()
  const edge = fakeEdge(respond)
  if (dns) edge.dns = dns
  const scene = { cloudflared, timers, edge, logs: [] as string[], exits: 0 }
  const tunnel = createCloudflaredTunnel({
    binary: cloudflared.binary,
    log: (line) => scene.logs.push(line),
    edge,
    timers,
    now: timers.now,
  })
  tunnel.onExit(() => scene.exits++)
  const gone = () => until(() => !cloudflared.isRunning(), 'cloudflared to be gone')
  t.after(() => tunnel.stop())
  return Object.assign(scene, { tunnel, gone })
}

/** Starts the tunnel and waits until `isReached`. The start itself may still be pending. */
async function startUntil(scene: Scene, isReached: () => boolean) {
  const starting = scene.tunnel.start(ORIGIN)
  starting.catch(() => {})
  await until(isReached)
  return { starting }
}

const startUntilDns = (scene: Scene) => startUntil(scene, () => scene.edge.questions.length > 0)

describe('start', () => {
  test('resolves with the public address that cloudflared printed', async (t) => {
    const { tunnel, edge } = await setUp(t)
    assert.deepEqual(await tunnel.start(ORIGIN), { publicUrl: PUBLIC_URL })
    assert.deepEqual(edge.questions, [HOSTNAME])
    assert.equal(edge.probes.length, 1)
    assert.equal(edge.probes[0].hostname, HOSTNAME)
    assert.equal(edge.probes[0].path, ORIGIN.probePath)
    assert.deepEqual(edge.probes[0].addresses, ['192.0.2.1', '192.0.2.2'])
  })

  test("points cloudflared at the share, without the host's own cloudflared settings", async (t) => {
    process.env.TUNNEL_LOGFILE = '/tmp/would-receive-the-token.log'
    t.after(() => delete process.env.TUNNEL_LOGFILE)
    const { tunnel, cloudflared } = await setUp(t)
    await tunnel.start(ORIGIN)
    const [command, ...options] = cloudflared.arguments()
    assert.equal(command, 'tunnel')
    assert.deepEqual(options.slice(0, 2), ['--config', '/dev/null'])
    assert.ok(options.includes('--no-autoupdate'))
    assert.deepEqual(options.slice(-2), ['--url', 'http://127.0.0.1:47617'])
    assert.match(cloudflared.environment(), /^PATH=/m)
    assert.doesNotMatch(cloudflared.environment(), /TUNNEL_/)
  })

  test('sends no request until the DNS record answers', async (t) => {
    const scene = await setUp(t, { dns: ABSENT })
    const { starting } = await startUntilDns(scene)
    await scene.timers.advance(30_000)
    assert.equal(scene.edge.questions.length, 31, 'at once, then every second')
    assert.equal(scene.edge.probes.length, 0)
    scene.edge.dns = { state: 'found', addresses: ['192.0.2.9'] }
    await scene.timers.advance(1_000)
    assert.equal((await starting).publicUrl, PUBLIC_URL)
    assert.deepEqual(scene.edge.probes[0].addresses, ['192.0.2.9'])
  })

  test('waits 4 minutes for the DNS record, and logs how long it takes', async (t) => {
    const scene = await setUp(t, { dns: ABSENT })
    const { starting } = await startUntilDns(scene)
    const { length } = scene.logs
    await scene.timers.advance(239_999)
    const waits = scene.logs.slice(length)
    assert.deepEqual(
      waits.map((line) => line.match(/no DNS record after (\d+) s/)?.[1]),
      ['30', '60', '90', '120', '150', '180', '210'],
    )
    scene.edge.dns = { state: 'found', addresses: ['192.0.2.9'] }
    await scene.timers.advance(1)
    assert.equal((await starting).publicUrl, PUBLIC_URL)
    assert.match(scene.logs.at(-1) as string, /: up, .* 240 s$/)
    assert.ok(!scene.logs.join('\n').includes(HOSTNAME))
  })

  test('probes with normal resolution after 12 s when no name server answers', async (t) => {
    const scene = await setUp(t, { dns: UNREACHABLE })
    const { starting } = await startUntilDns(scene)
    await scene.timers.advance(11_999)
    assert.equal(scene.edge.probes.length, 0)
    await scene.timers.advance(1_000)
    assert.equal((await starting).publicUrl, PUBLIC_URL)
    assert.equal(scene.edge.probes[0].addresses, null)
  })

  test('keeps asking the name servers after a single unanswered question', async (t) => {
    const scene = await setUp(t, { dns: ABSENT })
    const { starting } = await startUntilDns(scene)
    await scene.timers.advance(60_000)
    scene.edge.dns = UNREACHABLE
    await scene.timers.advance(1_000)
    scene.edge.dns = ABSENT
    const asked = scene.edge.questions.length
    await scene.timers.advance(60_000)
    assert.equal(scene.edge.questions.length - asked, 60)
    assert.equal(scene.edge.probes.length, 0)
    scene.edge.dns = { state: 'found', addresses: ['192.0.2.9'] }
    await scene.timers.advance(1_000)
    assert.equal((await starting).publicUrl, PUBLIC_URL)
    assert.deepEqual(scene.edge.probes[0].addresses, ['192.0.2.9'])
  })

  for (const [title, response] of [
    ['no response', null],
    ['530', { status: 530, headers: {} }],
    ['502', { status: 502, headers: {} }],
    ['429', { status: 429, headers: {} }],
  ] satisfies [string, ProbeResponse | null][]) {
    test(`${title}: probes again every 2 s`, async (t) => {
      const scene = await setUp(t, { respond: () => response })
      const { starting } = await startUntilDns(scene)
      await scene.timers.advance(1_999)
      assert.equal(scene.edge.probes.length, 1)
      await scene.timers.advance(1)
      assert.equal(scene.edge.probes.length, 2)
      scene.edge.respond = () => OURS
      await scene.timers.advance(2_000)
      assert.equal((await starting).publicUrl, PUBLIC_URL)
    })
  }

  test('leaves the tunnel up for as long as the share lasts', async (t) => {
    const scene = await setUp(t)
    await scene.tunnel.start(ORIGIN)
    await scene.timers.advance(3_600_000)
    assert.ok(scene.cloudflared.isRunning())
    assert.equal(scene.exits, 0)
  })

  test('logs one line for each step', async (t) => {
    const { tunnel, logs } = await setUp(t)
    await tunnel.start(ORIGIN)
    await tunnel.stop()
    const steps = [/checking/, /starting/, /address/, /probing/, /: up/, /stopped/]
    assert.equal(logs.length, steps.length)
    for (const [i, step] of steps.entries()) assert.match(logs[i], step)
  })
})

describe('a start that fails stops cloudflared and says why', () => {
  for (const [title, response] of [
    ['200', { status: 200, headers: {} }],
    ['404', { status: 404, headers: {} }],
    ['a redirect', { status: 302, headers: { location: 'https://example.com/' } }],
    ["another share's proof", { status: 404, headers: { [PROOF_HEADER]: 'other' } }],
  ] satisfies [string, ProbeResponse][]) {
    test(`tunnel-wrong-origin: ${title} from another server`, async (t) => {
      const scene = await setUp(t, { respond: () => response })
      await assert.rejects(scene.tunnel.start(ORIGIN), { code: 'tunnel-wrong-origin' })
      await scene.gone()
      assert.equal(scene.exits, 0)
    })
  }

  test('tunnel-timeout: 10 minutes without a DNS record', async (t) => {
    const scene = await setUp(t, { dns: ABSENT })
    const { starting } = await startUntilDns(scene)
    await scene.timers.advance(599_999)
    assert.ok(scene.cloudflared.isRunning())
    await scene.timers.advance(1)
    await assert.rejects(starting, { code: 'tunnel-timeout', message: /within 10 minutes.*later/ })
    assert.ok(
      scene.logs.some((line) => /resolving.*tunnel-timeout/.test(line)),
      'says what was slow',
    )
    await scene.gone()
    assert.equal(scene.exits, 0)
  })

  test('tunnel-timeout: 10 minutes without a public address', async (t) => {
    const scene = await setUp(t, { output: OUTPUT.requesting })
    const { starting } = await startUntil(scene, scene.cloudflared.wasStarted)
    await scene.timers.advance(600_000)
    await assert.rejects(starting, { code: 'tunnel-timeout' })
    await scene.gone()
  })

  test('tunnel-rate-limited: cloudflared exits on a 429', async (t) => {
    const scene = await setUp(t, {
      output: OUTPUT.requesting + OUTPUT.refused,
      then: 'exit 1',
    })
    await assert.rejects(scene.tunnel.start(ORIGIN), {
      code: 'tunnel-rate-limited',
      message: 'Cloudflare refused a new tunnel. Wait a few minutes and try again.',
    })
    assert.equal(scene.exits, 0)
    assert.match(scene.logs.at(-1) as string, /status 429/)
  })

  test('tunnel-exited: cloudflared exits for another reason, and its API is no link', async (t) => {
    const { tunnel, edge } = await setUp(t, {
      output: OUTPUT.requesting + OUTPUT.offline,
      then: 'exit 1',
    })
    await assert.rejects(tunnel.start(ORIGIN), { code: 'tunnel-exited' })
    assert.deepEqual(edge.questions, [])
  })

  test('tunnel-exited: cloudflared exits after it printed the address, whatever it says', async (t) => {
    const scene = await setUp(t, {
      dns: ABSENT,
      output: `${OUTPUT.requesting}${OUTPUT.created}ERR status 429\n`,
      then: 'sleep 0.2; exit 1',
    })
    await assert.rejects(scene.tunnel.start(ORIGIN), { code: 'tunnel-exited' })
    assert.equal(scene.exits, 0)
  })

  test('tunnel-missing: the executable is no longer the right one', async (t) => {
    const { cloudflared, edge, timers } = await setUp(t)
    const binary = { check: async () => ({ state: 'missing' }) as BinaryState }
    const tunnel = createCloudflaredTunnel({ binary, edge, timers, log: () => {} })
    await assert.rejects(tunnel.start(ORIGIN), { code: 'tunnel-missing' })
    assert.equal(cloudflared.wasStarted(), false)
  })
})

describe('stop', () => {
  const never = () => new Promise<never>(() => {})

  for (const [step, options, isReached] of [
    ['launching', { output: OUTPUT.requesting }, ({ cloudflared }) => cloudflared.wasStarted()],
    ['resolving', { dns: ABSENT }, ({ edge }) => edge.questions.length > 0],
    ['probing', { respond: never }, ({ edge }) => edge.probes.length > 0],
  ] satisfies [string, Options, (scene: Scene) => boolean][]) {
    test(`while ${step} ends the start and cloudflared`, async (t) => {
      const scene = await setUp(t, options)
      const { starting } = await startUntil(scene, () => isReached(scene))
      await Promise.all([scene.tunnel.stop(), scene.tunnel.stop()])
      await assert.rejects(starting, { code: 'tunnel-stopped' })
      assert.equal(scene.cloudflared.isRunning(), false)
      assert.equal(scene.exits, 0)
      const { length } = scene.edge.questions
      await scene.timers.advance(60_000)
      assert.equal(scene.edge.questions.length, length, 'it asks nothing more')
      await scene.tunnel.stop()
    })
  }

  test('while the executable is being checked, cloudflared never starts', async (t) => {
    const { cloudflared, edge, timers } = await setUp(t)
    const check = Promise.withResolvers<BinaryState>()
    const binary = { check: () => check.promise }
    const tunnel = createCloudflaredTunnel({ binary, edge, timers, log: () => {} })
    const starting = tunnel.start(ORIGIN)
    starting.catch(() => {})
    check.resolve(await cloudflared.binary.check())
    await tunnel.stop()
    await assert.rejects(starting, { code: 'tunnel-stopped' })
    await sleep(100)
    assert.equal(cloudflared.wasStarted(), false)
  })

  test('before the start, the start is refused', async (t) => {
    const { tunnel, cloudflared } = await setUp(t)
    await tunnel.stop()
    await assert.rejects(tunnel.start(ORIGIN), { code: 'tunnel-stopped' })
    assert.equal(cloudflared.wasStarted(), false)
  })

  test('once up, ends cloudflared and its watchdog without calling it an exit', async (t) => {
    const scene = await setUp(t)
    await scene.tunnel.start(ORIGIN)
    assert.equal(processesWith(scene.cloudflared.folder).length, 1, 'the watchdog')
    await scene.tunnel.stop()
    assert.equal(scene.cloudflared.isRunning(), false)
    assert.equal(scene.exits, 0)
    await until(() => processesWith(scene.cloudflared.folder).length === 0, 'the watchdog to end')
  })

  test('kills a cloudflared that ignores SIGTERM after 1 s', async (t) => {
    const scene = await setUp(t, { ignoresTerm: true })
    await scene.tunnel.start(ORIGIN)
    let isStopped = false
    const stopping = scene.tunnel.stop().then(() => (isStopped = true))
    await scene.timers.advance(999)
    await sleep(50)
    assert.ok(scene.cloudflared.isRunning())
    assert.equal(isStopped, false)
    await scene.timers.advance(1)
    await stopping
    await scene.gone()
  })
})

describe('onExit', () => {
  test('is called once when cloudflared dies after the start', async (t) => {
    const scene = await setUp(t)
    await scene.tunnel.start(ORIGIN)
    assert.equal(scene.exits, 0)
    process.kill(scene.cloudflared.pid(), 'SIGKILL')
    await until(() => scene.exits > 0, 'the exit')
    await scene.tunnel.stop()
    assert.equal(scene.exits, 1)
  })

  test('says that cloudflared stopped, and what to do', async (t) => {
    const scene = await setUp(t)
    const exit = new Promise<TunnelError>((resolve) => scene.tunnel.onExit(resolve))
    await scene.tunnel.start(ORIGIN)
    process.kill(scene.cloudflared.pid(), 'SIGKILL')
    const { code, message } = await exit
    assert.equal(code, 'tunnel-exited')
    assert.match(message, /^cloudflared stopped.*share again\.$/)
  })

  test('the log says what cloudflared printed last, without any query string', async (t) => {
    const failed = (path: string) =>
      `2026-12-28T12:30:00Z ERR Request failed error="Unable to reach the origin service" connIndex=0 dest=https://${HOSTNAME}${path} event=0 ip=192.0.2.7 type=http\n`
    const scene = await setUp(t, {
      output: `${OUTPUT.requesting}${OUTPUT.created}${failed(`/?k=${SECRET}`)}${failed(`/ws?a=1&k=${SECRET}`)}`,
    })
    await scene.tunnel.start(ORIGIN)
    await sleep(50)
    process.kill(scene.cloudflared.pid(), 'SIGKILL')
    await until(() => scene.exits > 0, 'the exit')
    const text = scene.logs.join('\n')
    assert.match(text, /Unable to reach the origin service/)
    assert.doesNotMatch(text, /k=/)
    assert.ok(!text.includes(SECRET))
  })
})

describe('when the process that started the tunnel is killed', { concurrency: true }, () => {
  for (const [title, options, limitMs] of [
    ['cloudflared is gone within 3 s', {}, 3_000],
    ['a cloudflared that ignores SIGTERM is gone within 5 s', { ignoresTerm: true }, 5_000],
  ] satisfies [string, CloudflaredOptions, number][]) {
    test(title, async (t) => {
      const cloudflared = await fakeCloudflared(t, options)
      const script = fileURLToPath(new URL('../test-support/tunnel-parent.ts', import.meta.url))
      const parent = spawn(process.execPath, [script, cloudflared.path], {
        stdio: ['ignore', 'pipe', 'inherit'],
      })
      t.after(() => parent.kill('SIGKILL'))
      await once(parent.stdout, 'data')
      await sleep(1_200)
      assert.ok(cloudflared.isRunning(), 'it runs as long as its parent does')
      parent.kill('SIGKILL')
      await until(() => !cloudflared.isRunning(), 'cloudflared to be gone', limitMs)
      const watchdogIsGone = () => processesWith(cloudflared.folder).length === 0
      await until(watchdogIsGone, 'the watchdog to end, before the pid can be reused', 1_600)
    })
  }
})
