import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createLinkRace } from '../src/link-race.ts'
import type { TunnelName } from '../src/protocol.ts'
import type { ShareError } from '../src/share.ts'
import type { Origin } from '../src/tunnel.ts'
import { manualTimers } from '../test-support/timers.ts'

// Only what is hard to reach through the whole plugin. test/worker.test.ts has the other rules.

const LISTENING = Promise.resolve<Origin>({ port: 1, probePath: '/probe', proof: 'proof' })
const settle = () => new Promise((resolve) => setImmediate(resolve))

/** A race between tunnels that never come up, with a record of what it does. */
function raceOn(origin: Promise<Origin>) {
  const timers = manualTimers()
  const started: TunnelName[] = []
  const stopped: TunnelName[] = []
  const failures: ShareError[] = []
  const fastLinks: string[] = []
  const race = createLinkRace({
    origin,
    createTunnel: (via) => ({
      start() {
        started.push(via)
        return new Promise(() => {})
      },
      stop: async () => void stopped.push(via),
      onExit() {},
    }),
    canOpenFastLink: () => true,
    onReady: () => assert.fail('no tunnel came up'),
    onFailed: (error) => failures.push(error),
    onFastLinkChanged: () => fastLinks.push(race.fastLink.state),
    timers,
  })
  return { race, timers, started, stopped, failures, fastLinks }
}

test('a server that cannot listen fails the share once, and starts no tunnel', async () => {
  const { race, started, failures } = raceOn(Promise.reject(new Error('listen EADDRNOTAVAIL')))
  race.open('cloudflared')
  race.open('pinggy')
  await settle()
  assert.deepEqual(failures, [{ code: 'start-failed', message: 'listen EADDRNOTAVAIL' }])
  assert.deepEqual(started, [])
})

test('a stop leaves the tunnels up until the guests got their last message', async () => {
  const { race, started, stopped } = raceOn(LISTENING)
  race.open('cloudflared')
  race.open('pinggy')
  await settle()
  assert.deepEqual(started, ['cloudflared', 'pinggy'])

  const guestsTold = Promise.withResolvers<void>()
  const stopping = race.stop({ after: guestsTold.promise })
  await settle()
  assert.deepEqual(stopped, [])
  guestsTold.resolve()
  await stopping
  assert.deepEqual(stopped, ['cloudflared', 'pinggy'])
})

test('a slow tunnel leads to an offer of the fast one, but not once the share stops', async () => {
  const slow = raceOn(LISTENING)
  slow.race.open('cloudflared')
  await slow.timers.advance(15_000)
  assert.deepEqual(slow.fastLinks, ['offered'])

  const stopping = raceOn(LISTENING)
  stopping.race.open('cloudflared')
  await settle()
  assert.deepEqual(stopping.started, ['cloudflared'])
  stopping.race.stop({ after: new Promise(() => {}) })
  await stopping.timers.advance(15_000)
  assert.deepEqual(stopping.fastLinks, [])
})

test('a slower tunnel that fails to stop does not harm the link, and the teardown reports it', async () => {
  const links: string[] = []
  const race = createLinkRace({
    origin: LISTENING,
    createTunnel: (via) => ({
      start: () =>
        via === 'pinggy'
          ? Promise.resolve({ publicUrl: 'https://fast.example' })
          : new Promise(() => {}),
      stop: async () => {
        if (via === 'cloudflared') throw new Error('cannot stop cloudflared')
      },
      onExit() {},
    }),
    canOpenFastLink: () => true,
    onReady: (publicUrl) => links.push(publicUrl),
    onFailed: () => assert.fail('the share has a link'),
    onFastLinkChanged: () => {},
    timers: manualTimers(),
  })
  race.open('cloudflared')
  race.open('pinggy')
  await settle()
  assert.deepEqual(links, ['https://fast.example'])
  await assert.rejects(race.stop({ after: Promise.resolve() }), /cannot stop cloudflared/)
})
