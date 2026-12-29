import assert from 'node:assert/strict'
import type { SpawnOptions } from 'node:child_process'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { TestContext } from 'node:test'
import { describe, test } from 'node:test'
import { createClipboard } from '../src/clipboard.ts'
import { temporaryFolder } from '../test-support/cloudflared.ts'

const LINK = 'https://made-up-words-here.trycloudflare.com/?k=token'
const WORKS = 'cat > "$(dirname "$0")/copied"'
const FAILS = 'exit 1'
const HANGS = 'exec sleep 5'

/**
 * A clipboard whose programs are scripts in a temporary folder, so that no test reaches the real
 * one. `scripts` holds the programs that are installed. The time limit is 50 times shorter for one
 * that hangs.
 */
async function setUp(t: TestContext, platform: string, scripts: Record<string, string>) {
  const folder = await temporaryFolder(t)
  for (const [name, script] of Object.entries(scripts)) {
    await writeFile(join(folder, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 })
  }
  const started: string[] = []
  const clipboard = createClipboard({
    platform,
    spawn: ((command: string, args: string[], { timeout, ...options }: SpawnOptions) => {
      started.push([command, ...args].join(' '))
      const name = basename(command)
      const limit = scripts[name] === HANGS && timeout ? timeout / 50 : timeout
      return spawn(join(folder, name), args, { ...options, timeout: limit })
    }) as typeof spawn,
  })
  const file = join(folder, 'copied')
  return { clipboard, started, copied: async () => existsSync(file) && readFile(file, 'utf8') }
}

test('macOS copies with its own pbcopy, whatever is first in PATH', async (t) => {
  const { clipboard, started, copied } = await setUp(t, 'darwin', { pbcopy: WORKS })
  await clipboard.copy(LINK)
  assert.equal(await copied(), LINK)
  assert.deepEqual(started, ['/usr/bin/pbcopy'])
})

describe('Linux copies with the first program that works', () => {
  const WL_COPY = 'wl-copy'
  const XCLIP = 'xclip -selection clipboard'
  const XSEL = 'xsel --clipboard --input'

  for (const [name, scripts, expected] of [
    ['Wayland first', { 'wl-copy': WORKS, xclip: WORKS, xsel: WORKS }, [WL_COPY]],
    ['then xclip', { 'wl-copy': FAILS, xclip: WORKS, xsel: WORKS }, [WL_COPY, XCLIP]],
    ['then xsel', { xclip: FAILS, xsel: WORKS }, [WL_COPY, XCLIP, XSEL]],
    ['past one that hangs', { 'wl-copy': HANGS, xclip: WORKS }, [WL_COPY, XCLIP]],
  ] satisfies [string, Record<string, string>, string[]][]) {
    test(name, async (t) => {
      const { clipboard, started, copied } = await setUp(t, 'linux', scripts)
      await clipboard.copy(LINK)
      assert.deepEqual(started, expected)
      assert.equal(await copied(), LINK)
    })
  }

  test('without waiting for the process it leaves in the background', async (t) => {
    const { clipboard, copied } = await setUp(t, 'linux', { 'wl-copy': `${WORKS}\nsleep 3 <&0 &` })
    const startedAt = performance.now()
    await clipboard.copy(LINK)
    assert.ok(performance.now() - startedAt < 2_000)
    assert.equal(await copied(), LINK)
  })

  test('past one that ends before it has read a long text', async (t) => {
    const { clipboard, copied } = await setUp(t, 'linux', { 'wl-copy': FAILS, xclip: WORKS })
    const text = 'x'.repeat(1_000_000)
    await clipboard.copy(text)
    assert.equal(await copied(), text)
  })
})

test('rejects when no program works, and on a platform without one', async (t) => {
  const { clipboard, started } = await setUp(t, 'linux', { 'wl-copy': FAILS })
  await assert.rejects(clipboard.copy(LINK), /wl-copy ended with 1.*ENOENT.*ENOENT/)
  assert.equal(started.length, 3)
  await assert.rejects((await setUp(t, 'win32', {})).clipboard.copy(LINK), /win32/)
})
