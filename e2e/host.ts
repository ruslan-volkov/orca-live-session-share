import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { pipeline } from 'node:stream'
import { test as base } from '@playwright/test'
import { READING_TIME_MS } from '../src/share.ts'
import { readFrames } from '../test-support/guests.ts'
import { fakeOrca, loadPlugin, startShare } from '../test-support/orca.ts'

/**
 * The real worker on a fake Orca, sharing one terminal at an address of this computer. Playwright
 * runs it in the process of the test. That works without Orca because the worker imports only types
 * from it.
 */
async function shareTerminal() {
  const orca = fakeOrca()
  let readForMs = 0
  const plugin = loadPlugin(orca, { now: () => Date.now() + readForMs })
  const { link } = await startShare(orca, {
    terminalId: 'term-1',
    title: 'Fix the bug',
    tunnel: 'local',
  })

  async function decide(decision: 'approve' | 'deny' | 'kick', name: string) {
    const { guests } = await orca.request('share.view')
    const guest = guests.find((guest) => guest.name === name)
    if (!guest) throw new Error(`The host sees no guest called ${name}.`)
    await orca.request(`guest.${decision}`, { id: guest.id })
  }

  async function suggestions() {
    const { guests } = await orca.request('share.view')
    return guests.flatMap(({ name, suggestion }) =>
      suggestion ? [{ from: name, text: suggestion.text, status: suggestion.status }] : [],
    )
  }

  async function press(button: 'copy' | 'dismiss', name: string) {
    const { guests } = await orca.request('share.view')
    const id = guests.find((guest) => guest.name === name)?.suggestion?.id
    if (!id) throw new Error(`The host sees no suggestion from ${name}.`)
    await orca.request(`suggestion.${button}`, { id })
  }

  return {
    link: link!,
    approve: (name: string) => decide('approve', name),
    deny: (name: string) => decide('deny', name),
    remove: (name: string) => decide('kick', name),
    suggestions,
    /** Looks at the panel for as long as the plugin asks before a copy, then presses Copy. */
    async readAndCopy(name: string) {
      readForMs += READING_TIME_MS
      await press('copy', name)
    },
    dismiss: (name: string) => press('dismiss', name),
    clipboard: orca.copied,
    /** Changes what the terminal shows. */
    print(...lines: string[]) {
      orca.screen = lines
    },
    stop: () => plugin.stop('stopped'),
  }
}

/**
 * A second way to the server of a share. It relays and records every byte, as a tunnel service can,
 * and a test can hold it up or cut it, as a bad network does.
 */
async function openNetwork(hostLink: string) {
  const link = new URL(hostLink)
  const hostPort = Number(link.port)
  const guests = new Set<Socket>()
  /** What each socket of the relay received. */
  const received: Buffer[][] = []
  let isCut = false
  const relay = createServer((guest) => {
    if (isCut) return guest.destroy()
    guests.add(guest)
    const host = connect(hostPort, '127.0.0.1')
    for (const socket of [guest, host]) {
      const chunks: Buffer[] = []
      received.push(chunks)
      socket.on('data', (chunk) => chunks.push(chunk))
    }
    pipeline(guest, host, guest, () => guests.delete(guest))
  })
  await once(relay.listen(0, '127.0.0.1'), 'listening')
  link.port = String((relay.address() as AddressInfo).port)

  const cut = () => {
    isCut = true
    for (const guest of guests) guest.destroy()
  }
  return {
    link: link.href,
    /** All that was relayed, and the messages in it without the mask that a browser puts on them. */
    recording() {
      const streams = received.map((chunks) => Buffer.concat(chunks))
      const messages = streams
        .filter((stream) => /^upgrade: websocket/im.test(stream.toString('latin1')))
        .flatMap((stream) => readFrames(stream.subarray(stream.indexOf('\r\n\r\n') + 4)).frames)
        .map(({ payload }) => payload)
      return { streams, messages }
    },
    /** Keeps what the host sends until the host ends the connection. Then all of it arrives at once. */
    hold() {
      for (const guest of guests) guest.cork()
    },
    cut,
    restore() {
      isCut = false
    },
    close() {
      cut()
      relay.close()
    },
  }
}

export type Host = Awaited<ReturnType<typeof shareTerminal>>

type Fixtures = {
  host: Host
  network: Awaited<ReturnType<typeof openNetwork>>
}

/** Gives each test a share of its own. */
export const test = base.extend<Fixtures>({
  host: async ({}, use) => {
    const host = await shareTerminal()
    await use(host)
    await host.stop()
  },
  network: async ({ host }, use) => {
    const network = await openNetwork(host.link)
    await use(network)
    network.close()
  },
})
