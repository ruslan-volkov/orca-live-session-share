import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import type { TestContext } from 'node:test'
import { describe, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import type { DnsAnswer } from '../src/edge.ts'
import { createPinggyTunnel, isUsable, SYSTEM_SSH } from '../src/pinggy-tunnel.ts'
import type { TunnelError } from '../src/tunnel.ts'
import { PROOF_HEADER } from '../src/tunnel.ts'
import type { Respond } from '../test-support/cloudflared.ts'
import { fakeEdge, processesWith, until } from '../test-support/cloudflared.ts'
import type { SshOptions } from '../test-support/ssh.ts'
import { fakeSsh, HOST_IDENTITY, HOSTNAME, OUTPUT } from '../test-support/ssh.ts'
import { manualTimers } from '../test-support/timers.ts'

const ORIGIN = { port: 47617, probePath: '/probe-path', proof: 'the-proof' }
const OURS = { status: 404, headers: { [PROOF_HEADER]: ORIGIN.proof } }
const ABSENT: DnsAnswer = { state: 'absent' }

type Options = SshOptions & { dns?: DnsAnswer; respond?: Respond }

type Scene = Awaited<ReturnType<typeof setUp>>

/** After each test, whatever it did, the log has nothing that identifies the host. */
async function setUp(t: TestContext, { dns, respond = () => OURS, ...executable }: Options = {}) {
  const program = await fakeSsh(t, executable)
  const timers = manualTimers()
  const edge = fakeEdge(respond)
  if (dns) edge.dns = dns
  const scene = {
    program,
    timers,
    edge,
    logs: [] as string[],
    exits: [] as TunnelError[],
  }
  const tunnel = createPinggyTunnel({
    ssh: program.ssh,
    log: (line) => scene.logs.push(line),
    edge,
    timers,
    now: timers.now,
  })
  tunnel.onExit((error) => scene.exits.push(error))
  const gone = () => until(() => !program.isRunning(), 'ssh to be gone')
  t.after(async () => {
    await tunnel.stop()
    assert.ok(scene.logs.length > 0)
    assert.doesNotMatch(scene.logs.join('\n'), HOST_IDENTITY)
  })
  return Object.assign(scene, { tunnel, gone })
}

/** Starts the tunnel and waits until `isReached`. The start itself may still be pending. */
async function startUntil(scene: Scene, isReached: () => boolean) {
  const starting = scene.tunnel.start(ORIGIN)
  starting.catch(() => {})
  await until(isReached)
  return { starting }
}

/** The error of a start that must fail, with no link and no process left. */
async function failureOf(scene: Scene, starting: Promise<unknown>) {
  const error = await starting.then(
    () => assert.fail('the tunnel came up'),
    (reason: TunnelError) => reason,
  )
  await scene.gone()
  assert.deepEqual(scene.exits, [])
  assert.doesNotMatch(error.message, HOST_IDENTITY)
  assert.doesNotMatch(error.message, /share again/i, 'the share may still be starting')
  return error
}

describe('start', () => {
  test('resolves with the address that Pinggy printed, once the link reaches this share', async (t) => {
    const scene = await setUp(t, { respond: () => null })
    const { starting } = await startUntil(scene, () => scene.edge.probes.length > 0)
    let isUp = false
    starting.then(() => (isUp = true))
    await scene.timers.advance(2_000)
    assert.equal(scene.edge.probes.length, 2)
    assert.equal(isUp, false)
    scene.edge.respond = () => OURS
    await scene.timers.advance(2_000)
    assert.deepEqual(await starting, { publicUrl: `https://${HOSTNAME}` })
    assert.deepEqual(scene.edge.questions, [HOSTNAME])
    assert.equal(scene.edge.probes[0].hostname, HOSTNAME)
    assert.equal(scene.edge.probes[0].path, ORIGIN.probePath)
  })

  test('tells ssh to use only the pinned key and the given port', async (t) => {
    const { tunnel, program } = await setUp(t, { knownHosts: '/my plugins/100%/known-hosts' })
    await tunnel.start(ORIGIN)
    assert.deepEqual(program.arguments(), [
      '-F',
      '/dev/null',
      '-T',
      '-p',
      '443',
      '-o',
      'BatchMode=yes',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'IdentityAgent=none',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'UserKnownHostsFile="/my plugins/100%%/known-hosts"',
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'UpdateHostKeys=no',
      '-o',
      'ExitOnForwardFailure=yes',
      '-o',
      'ServerAliveInterval=30',
      '-o',
      'ServerAliveCountMax=3',
      '-o',
      'ConnectTimeout=15',
      '-R',
      '0:127.0.0.1:47617',
      'http@free.pinggy.io',
    ])
  })

  test("keeps the host's ssh agent and password prompt out of it", async (t) => {
    const settings = { SSH_AUTH_SOCK: '/tmp/agent', SSH_ASKPASS: '/bin/ask', SSH_CLIENT: 'x' }
    const before = { ...process.env }
    Object.assign(process.env, settings)
    t.after(() => {
      for (const name of Object.keys(settings)) {
        if (name in before) process.env[name] = before[name]
        else delete process.env[name]
      }
    })
    const { tunnel, program } = await setUp(t)
    await tunnel.start(ORIGIN)
    assert.match(program.environment(), /^PATH=/m)
    assert.doesNotMatch(program.environment(), /^SSH_/m)
  })

  test('keeps the input of ssh open', async (t) => {
    const scene = await setUp(t)
    await scene.tunnel.start(ORIGIN)
    await sleep(100)
    assert.ok(scene.program.isRunning())
    assert.deepEqual(scene.exits, [])

    const withoutInput = await fakeSsh(t)
    const [code] = await once(spawn(withoutInput.path, { stdio: 'ignore' }), 'exit')
    assert.equal(code, 0, 'this fake ends when its input does')
  })

  test('ships the host key of free.pinggy.io that was checked, and no other', () => {
    const [line, ...rest] = readFileSync(SYSTEM_SSH.knownHosts, 'utf8').trimEnd().split('\n')
    assert.deepEqual(rest, [])
    const [host, type, key] = line.split(' ')
    assert.deepEqual([host, type], ['[free.pinggy.io]:443', 'ssh-rsa'])
    assert.equal(
      createHash('sha256').update(Buffer.from(key, 'base64')).digest('base64'),
      'nFd5rfJMGuZXvfeRzJ/BtT3TfksAxTWMajcrHRcI7AM=',
    )
  })
})

describe('a start that fails says why and leaves no ssh', () => {
  test('tunnel-missing: there is no usable ssh', async (t) => {
    const { program } = await setUp(t)
    const { path } = program
    for (const ssh of [
      { path: '/nonexistent/ssh', knownHosts: '/known-hosts' },
      { path, knownHosts: '/a "quoted" folder/known-hosts' },
      { path, knownHosts: '/a ${HOME} folder/known-hosts' },
      { path, knownHosts: '/a \\\\ folder/known-hosts' },
    ]) {
      assert.equal(isUsable(ssh), false)
      const tunnel = createPinggyTunnel({ ssh, edge: fakeEdge(() => null), log: () => {} })
      await assert.rejects(tunnel.start(ORIGIN), {
        code: 'tunnel-missing',
        message: /\/usr\/bin\/ssh\), which cannot be used here\.$/,
      })
    }
    assert.equal(isUsable(program.ssh), true)
    assert.equal(program.wasStarted(), false)
  })

  test('tunnel-unverified: the server showed another host key', async (t) => {
    const scene = await setUp(t, { stdout: '', stderr: OUTPUT.wrongKey, then: 'exit 255' })
    const { code, message } = await failureOf(scene, scene.tunnel.start(ORIGIN))
    assert.equal(code, 'tunnel-unverified')
    assert.match(message, /Pinggy did not show the key this plugin expects, so no link was opened/)
    assert.match(scene.logs.at(-1) as string, /Host key verification failed/)
    assert.deepEqual(scene.edge.questions, [])
  })

  test('tunnel-exited: ssh ends before it has an address', async (t) => {
    const scene = await setUp(t, { stdout: '', stderr: OUTPUT.refused, then: 'exit 255' })
    const { code, message } = await failureOf(scene, scene.tunnel.start(ORIGIN))
    assert.equal(code, 'tunnel-exited')
    assert.match(
      message,
      /Pinggy ended before the link was ready.*Check your internet connection\.$/,
    )
    assert.match(scene.logs.at(-1) as string, /port 443: Connection refused/)
  })

  for (const [title, options, isReached] of [
    ['an address', { stdout: '' }, ({ program }) => program.wasStarted()],
    ['a DNS record', { dns: ABSENT }, ({ edge }) => edge.questions.length > 0],
  ] satisfies [string, Options, (scene: Scene) => boolean][]) {
    test(`tunnel-timeout: 30 s without ${title}`, async (t) => {
      const scene = await setUp(t, options)
      const { starting } = await startUntil(scene, () => isReached(scene))
      await scene.timers.advance(29_999)
      assert.ok(scene.program.isRunning())
      await scene.timers.advance(1)
      const { code, message } = await failureOf(scene, starting)
      assert.equal(code, 'tunnel-timeout')
      assert.match(message, /^Pinggy did not open a link within 30 seconds.*internet connection\.$/)
    })
  }

  test('tunnel-wrong-origin: the link opens something else', async (t) => {
    const scene = await setUp(t, { respond: () => ({ status: 200, headers: {} }) })
    const { code } = await failureOf(scene, scene.tunnel.start(ORIGIN))
    assert.equal(code, 'tunnel-wrong-origin')
  })
})

describe('once up', () => {
  test('stop ends ssh and its watchdog without calling it an exit', async (t) => {
    const scene = await setUp(t)
    await scene.tunnel.start(ORIGIN)
    await scene.tunnel.stop()
    assert.equal(scene.program.isRunning(), false)
    assert.deepEqual(scene.exits, [])
    await until(() => processesWith(scene.program.folder).length === 0, 'the watchdog to end')
  })

  test('a link that closes is reported once, with how long free links last', async (t) => {
    const scene = await setUp(t)
    await scene.tunnel.start(ORIGIN)
    process.kill(scene.program.pid(), 'SIGKILL')
    await until(() => scene.exits.length > 0, 'the exit')
    await scene.tunnel.stop()
    assert.equal(scene.exits.length, 1)
    const [{ code, message }] = scene.exits
    assert.equal(code, 'tunnel-exited')
    assert.match(message, /^The Pinggy link closed.*60 minutes.*Share again for a new link\.$/)
    assert.doesNotMatch(message, HOST_IDENTITY)
  })
})

describe('the log says what ssh printed last', () => {
  for (const [title, line, expected] of [
    ['an address and a port', 'forward to 192.0.2.44:51375 failed', 'forward to [address] failed'],
    ['a public hostname', `closed ${HOSTNAME}.`, 'closed [address]'],
    ['a link', `see (https://${HOSTNAME}/?k=1) now`, 'see [address] now'],
    ['an IPv6 address', 'Connection to 2001:db8::44 closed', 'Connection to [address] closed'],
    ['nothing private', 'Permission denied (publickey).', 'Permission denied (publickey).'],
  ]) {
    test(`without the host's address: ${title}`, async (t) => {
      const scene = await setUp(t, { stdout: '', stderr: `${line}\r\n`, then: 'exit 255' })
      await assert.rejects(scene.tunnel.start(ORIGIN), { code: 'tunnel-exited' })
      assert.equal(scene.logs.at(-1), `tunnel: ssh said: ${expected}`)
    })
  }
})
