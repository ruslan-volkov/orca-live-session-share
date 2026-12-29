import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Frame } from '../src/share.ts'
import { createPollingSource } from '../src/terminal-source.ts'
import { manualTimers } from '../test-support/timers.ts'

function setUp() {
  const timers = manualTimers()
  const terminal: {
    lines: string[]
    error: Error | null
    reads: number
    lastId?: string
    read: (id: string) => Promise<{ lines: string[] }>
  } = {
    lines: ['one'],
    error: null,
    reads: 0,
    async read(id) {
      terminal.reads++
      terminal.lastId = id
      if (terminal.error) throw terminal.error
      return { lines: terminal.lines }
    },
  }
  const frames: Frame['lines'][] = []
  const closed: Error[] = []
  const source = createPollingSource({
    terminalId: 'term-1',
    read: terminal.read,
    onFrame: (frame) => frames.push(frame.lines),
    onClosed: (error) => closed.push(error),
    timers,
  })
  return { timers, terminal, frames, closed, source }
}

test('reads only while active', async () => {
  const { timers, terminal, source } = setUp()
  await timers.advance(5_000)
  assert.equal(terminal.reads, 0)

  source.setActive(true)
  await timers.advance(1_000)
  assert.equal(terminal.reads, 3, 'at once, then every 500 ms')
  assert.equal(terminal.lastId, 'term-1')

  source.setActive(false)
  await timers.advance(5_000)
  assert.equal(terminal.reads, 3)
})

test('emits a frame when the text changes, and keeps the latest', async () => {
  const { timers, terminal, frames, source } = setUp()
  source.setActive(true)
  await timers.advance(1_000)
  assert.deepEqual(frames, [['one']])
  terminal.lines = ['one', 'two']
  await timers.advance(1_000)
  assert.deepEqual(frames, [['one'], ['one', 'two']])
  assert.deepEqual(source.latest(), { t: 'screen', lines: ['one', 'two'] })
})

test('forgets the frame while inactive, so a later guest never sees an old screen', async () => {
  const { timers, terminal, frames, source } = setUp()
  source.setActive(true)
  await timers.advance(0)
  source.setActive(false)
  assert.equal(source.latest(), null)
  terminal.lines = ['new']
  source.setActive(true)
  assert.equal(source.latest(), null)
  await timers.advance(0)
  assert.deepEqual(frames, [['one'], ['new']])
})

test('ignores a read that finishes after it was turned off', async () => {
  const { timers, frames, source } = setUp()
  source.setActive(true)
  source.setActive(false)
  await timers.advance(1_000)
  assert.deepEqual(frames, [])
  assert.equal(source.latest(), null)
})

test('waits as long as a rate limit asks, however many times', async () => {
  const { timers, terminal, frames, closed, source } = setUp()
  terminal.error = Object.assign(new Error('slow down'), {
    code: 'rate_limited',
    retryAfterMs: 3_000,
  })
  source.setActive(true)
  await timers.advance(2_999)
  assert.equal(terminal.reads, 1)
  await timers.advance(30_000)
  assert.equal(terminal.reads, 11)
  assert.deepEqual(closed, [])
  terminal.error = null
  await timers.advance(3_000)
  assert.deepEqual(frames, [['one']])
})

test('reports the terminal closed after 5 failed reads in a row', async () => {
  const { timers, terminal, closed, source } = setUp()
  const failure = Object.assign(new Error('no such terminal'), { code: 'action_failed' })
  source.setActive(true)
  await timers.advance(0)

  terminal.error = failure
  await timers.advance(2_000)
  terminal.error = null
  await timers.advance(500)
  assert.deepEqual(closed, [], 'a good read starts the count again')

  terminal.error = failure
  await timers.advance(2_000)
  assert.deepEqual(closed, [])
  await timers.advance(500)
  assert.deepEqual(closed, [failure])
  const { reads } = terminal
  await timers.advance(10_000)
  assert.equal(terminal.reads, reads)
})
