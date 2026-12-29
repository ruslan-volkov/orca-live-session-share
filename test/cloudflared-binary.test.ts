import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { describe, test } from 'node:test'
import type { BinaryState, Release } from '../src/cloudflared-binary.ts'
import { cacheFolder, createCloudflaredBinary, RELEASES } from '../src/cloudflared-binary.ts'
import { temporaryFolder, until } from '../test-support/cloudflared.ts'
import { manualTimers } from '../test-support/timers.ts'

const EXECUTABLE = Buffer.from('#!/bin/sh\necho "this is cloudflared"\n')
const PATTERN_URL =
  /^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/download\/2026\.12\.2\//
const FAILED = { code: 'tunnel_install_failed' }

/** `fetch`, with what an install passes to it. */
type Fetch = (url: string, options: { signal: AbortSignal }) => Response | Promise<Response>

type Options = { packed?: Release['packed']; download?: Buffer<ArrayBuffer>; fetch?: Fetch }

type Scene = Awaited<ReturnType<typeof setUp>>

async function setUp(
  t: TestContext,
  { packed = 'none', download = EXECUTABLE, fetch }: Options = {},
) {
  const folder = join(await temporaryFolder(t), 'cache')
  const scene = {
    folder,
    path: join(folder, 'cloudflared'),
    downloads: [] as string[],
    states: [] as BinaryState['state'][],
    logs: [] as string[],
    timers: manualTimers(),
    download,
  }
  const binary = createCloudflaredBinary({
    folder,
    platform: 'test-arm64',
    releases: {
      'test-arm64': {
        file: 'cloudflared-test',
        packed,
        sha256: createHash('sha256').update(EXECUTABLE).digest('hex'),
        downloadBytes: download.length,
      },
    },
    fetch: async (url, options) => {
      scene.downloads.push(url as string)
      return fetch
        ? fetch(url as string, options as { signal: AbortSignal })
        : new Response(scene.download)
    },
    timers: scene.timers,
    log: (line) => scene.logs.push(line),
  })
  binary.onChange(() => scene.states.push(binary.state.state))
  return Object.assign(scene, { binary })
}

/** The executable in a real archive, made by the system's own tar. */
async function archive(t: TestContext, name = 'cloudflared') {
  const folder = await temporaryFolder(t)
  writeFileSync(join(folder, 'README'), 'x'.repeat(700))
  writeFileSync(join(folder, name), EXECUTABLE, { mode: 0o755 })
  return execFileSync('tar', ['-czf', '-', '-C', folder, 'README', name], {
    env: { ...process.env, COPYFILE_DISABLE: '1' },
  })
}

describe('the pinned release', () => {
  const stateOn = (platform: string) =>
    createCloudflaredBinary({ platform, folder: '/nonexistent', log: () => {} }).state as Extract<
      BinaryState,
      { state: 'missing' }
    >

  for (const [platform, file, downloadBytes] of [
    ['darwin-arm64', 'cloudflared-darwin-arm64.tgz', 20120113],
    ['darwin-x64', 'cloudflared-darwin-amd64.tgz', 22082726],
    ['linux-x64', 'cloudflared-linux-amd64', 40733367],
    ['linux-arm64', 'cloudflared-linux-arm64', 38129246],
  ] satisfies [string, string, number][]) {
    test(`${platform} downloads ${file}`, () => {
      const { downloadUrl, ...state } = stateOn(platform)
      assert.deepEqual(state, { state: 'missing', version: '2026.12.2', downloadBytes })
      assert.match(downloadUrl, PATTERN_URL)
      assert.ok(downloadUrl.endsWith(`/${file}`))
      assert.match(RELEASES[platform].sha256, /^[0-9a-f]{64}$/)
      assert.equal(RELEASES[platform].packed, file.endsWith('.tgz') ? 'tgz' : 'none')
    })
  }

  test('any other platform is unsupported, and installing there is refused', async () => {
    const options = { platform: 'win32-x64', folder: '/nonexistent', log: () => {} }
    const binary = createCloudflaredBinary(options)
    assert.deepEqual(binary.state, { state: 'unsupported', platform: 'win32-x64' })
    assert.deepEqual(await binary.check(), binary.state)
    await assert.rejects(binary.install(), { code: 'tunnel_unsupported', message: /win32-x64/ })
  })

  test("lives in the system's cache folder", () => {
    const folder = (platform: string, xdgCacheHome?: string) =>
      cacheFolder({ platform, home: '/home/ana', xdgCacheHome })
    assert.equal(folder('darwin', '/xdg'), '/home/ana/Library/Caches/live-session-share')
    assert.equal(folder('linux'), '/home/ana/.cache/live-session-share')
    assert.equal(folder('linux', '/xdg'), '/xdg/live-session-share')
    assert.equal(folder('linux', 'relative'), '/home/ana/.cache/live-session-share')
  })
})

describe('check', () => {
  test('is ready only while the right executable is there', async (t) => {
    const { binary, path } = await setUp(t)
    assert.equal((await binary.check()).state, 'missing')
    await binary.install()
    assert.deepEqual(await binary.check(), { state: 'ready', version: '2026.12.2', path })

    writeFileSync(path, 'something else')
    assert.equal((await binary.check()).state, 'missing', 'changed')
    writeFileSync(path, EXECUTABLE)
    assert.equal((await binary.check()).state, 'ready', 'restored')
    chmodSync(path, 0o644)
    assert.equal((await binary.check()).state, 'missing', 'not executable')
  })
})

describe('install', () => {
  for (const packed of ['none', 'tgz'] as const) {
    test(`leaves an executable and nothing else, packed: ${packed}`, async (t) => {
      const download = packed === 'tgz' ? await archive(t) : EXECUTABLE
      const { binary, path, folder, states, downloads } = await setUp(t, { packed, download })
      await binary.install()
      assert.deepEqual(binary.state, { state: 'ready', version: '2026.12.2', path })
      assert.equal(spawnSync(path, { encoding: 'utf8' }).stdout, 'this is cloudflared\n')
      assert.deepEqual(readdirSync(folder), ['cloudflared'])
      assert.deepEqual(states, ['installing', 'ready'])
      assert.deepEqual(downloads.length, 1)
      assert.match(downloads[0], PATTERN_URL)
    })
  }

  test('downloads once for calls that overlap, and not at all when ready', async (t) => {
    const { binary, downloads } = await setUp(t)
    await Promise.all([binary.install(), binary.install(), binary.install()])
    assert.equal(downloads.length, 1)
    await binary.install()
    assert.equal(downloads.length, 1)
  })

  test('says installing until it is done, even when asked to check', async (t) => {
    const response = Promise.withResolvers<Response>()
    const { binary, downloads } = await setUp(t, { fetch: () => response.promise })
    const installing = binary.install()
    assert.equal(binary.state.state, 'installing', 'before anything is read')
    await until(() => downloads.length === 1)
    assert.deepEqual(await binary.check(), { state: 'installing', version: '2026.12.2' })
    response.resolve(new Response(EXECUTABLE))
    await installing
    assert.equal(binary.state.state, 'ready')
  })

  test('replaces a wrong or partial file', async (t) => {
    const { binary, path } = await setUp(t)
    await binary.install()
    for (const content of ['something else', EXECUTABLE.subarray(0, 10)]) {
      writeFileSync(path, content)
      await binary.install()
      assert.deepEqual(readFileSync(path), EXECUTABLE)
    }
  })

  test('removes the temporary files of installs that died, and only those', async (t) => {
    const { binary, path, folder } = await setUp(t)
    await binary.install()
    writeFileSync(path, 'outdated')
    const { pid: deadPid } = spawnSync('true')
    for (const name of [`cloudflared.${deadPid}.tmp`, `cloudflared.${process.pid}.tmp`]) {
      writeFileSync(join(folder, name), 'partial')
    }
    const running = `cloudflared.${process.ppid}.tmp`
    writeFileSync(join(folder, running), 'partial')
    await binary.install()
    assert.deepEqual(readdirSync(folder).toSorted(), ['cloudflared', running].toSorted())
    assert.deepEqual(readFileSync(path), EXECUTABLE)
  })
})

describe('an install that fails leaves nothing behind and can be tried again', () => {
  async function assertFails(scene: Scene, reason: RegExp) {
    const { binary, folder, states } = scene
    await assert.rejects(binary.install(), { ...FAILED, message: reason })
    assert.equal(binary.state.state, 'missing')
    assert.match(binary.installError as string, reason)
    await binary.check()
    assert.match(binary.installError as string, reason, 'a check does not make it go away')
    assert.deepEqual(states.slice(-2), ['installing', 'missing'])
    const left = spawnSync('find', [folder, '-type', 'f'], { encoding: 'utf8' }).stdout
    assert.equal(left, '')
  }

  test('another file than the pinned one', async (t) => {
    const scene = await setUp(t)
    scene.download = Buffer.from(EXECUTABLE).fill('#', 0, 1).fill('?', 1, 2)
    await assertFails(scene, /not the expected cloudflared/)
    scene.download = EXECUTABLE
    const installing = scene.binary.install()
    assert.equal(scene.binary.installError, null)
    await installing
    assert.equal(scene.binary.state.state, 'ready')
    assert.equal(scene.binary.installError, null)
  })

  test('an archive with another file in it', async (t) => {
    const download = await archive(t, 'cloudflared-other')
    await assertFails(await setUp(t, { packed: 'tgz', download }), /no executable/)
  })

  test('a download that is not an archive', async (t) => {
    await assertFails(await setUp(t, { packed: 'tgz' }), /Z_DATA_ERROR/)
  })

  test('an HTTP error', async (t) => {
    const fetch = () => new Response('gone', { status: 503 })
    await assertFails(await setUp(t, { fetch }), /HTTP 503/)
  })

  test('no network', async (t) => {
    const cause = Object.assign(new Error('getaddrinfo'), { code: 'ENOTFOUND' })
    const fetch = () => Promise.reject(new TypeError('fetch failed', { cause }))
    await assertFails(await setUp(t, { fetch }), /ENOTFOUND/)
  })

  test('more bytes than expected: it stops reading', async (t) => {
    let sent = 0
    let isCancelled = false
    const body = new ReadableStream({
      pull(controller) {
        sent += EXECUTABLE.length
        if (sent > EXECUTABLE.length * 1_000) controller.close()
        else controller.enqueue(EXECUTABLE)
      },
      cancel: () => {
        isCancelled = true
      },
    })
    await assertFails(await setUp(t, { fetch: () => new Response(body) }), /larger than expected/)
    assert.ok(isCancelled)
  })

  test('a download that takes more than 5 minutes', async (t) => {
    const fetch: Fetch = (_url, { signal }) =>
      new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
    const scene = await setUp(t, { fetch })
    const failing = assertFails(scene, /5 minutes/)
    await until(() => scene.downloads.length === 1)
    await scene.timers.advance(5 * 60_000 - 1)
    assert.equal(scene.binary.state.state, 'installing')
    await scene.timers.advance(1)
    await failing
  })
})
