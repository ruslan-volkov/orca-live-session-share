import { once } from 'node:events'
import { connect, createServer } from 'node:net'
import type { AddressInfo, Socket } from 'node:net'
import { pipeline } from 'node:stream'
import { test as base } from '@playwright/test'
import { fakeOrca, loadPlugin, startShare } from '../test-support/orca.ts'

/**
 * The real worker on a fake Orca, sharing one terminal at an address of this computer. Playwright
 * runs it in the process of the test. That works without Orca because the worker imports only types
 * from it.
 */
async function shareTerminal() {
  const orca = fakeOrca()
  const plugin = loadPlugin(orca)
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

  return {
    link: link!,
    approve: (name: string) => decide('approve', name),
    deny: (name: string) => decide('deny', name),
    remove: (name: string) => decide('kick', name),
    /** Changes what the terminal shows. */
    print(...lines: string[]) {
      orca.screen = lines
    },
    stop: () => plugin.stop('stopped'),
  }
}

/** A second way to the server of a share, which a test can cut as a failing network does. */
async function openNetwork(hostLink: string) {
  const link = new URL(hostLink)
  const hostPort = Number(link.port)
  const guests = new Set<Socket>()
  let isCut = false
  const relay = createServer((guest) => {
    if (isCut) return guest.destroy()
    guests.add(guest)
    pipeline(guest, connect(hostPort, '127.0.0.1'), guest, () => guests.delete(guest))
  })
  await once(relay.listen(0, '127.0.0.1'), 'listening')
  link.port = String((relay.address() as AddressInfo).port)

  const cut = () => {
    isCut = true
    for (const guest of guests) guest.destroy()
  }
  return {
    link: link.href,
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
