import assert from 'node:assert/strict'
import dgram from 'node:dgram'
import { once } from 'node:events'
import type { RequestListener } from 'node:http'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { TestContext } from 'node:test'
import { describe, test } from 'node:test'
import type { DnsAnswer, ProbeResponse } from '../src/edge.ts'
import { createZoneResolver, getThroughEdge } from '../src/edge.ts'
import { HOSTNAME } from '../test-support/cloudflared.ts'

describe('the name servers of the zone', () => {
  const NAME_ERROR = 3

  /** A DNS server that answers every A question with `dns.reply`: addresses, an error code, or null. */
  async function dnsServer(t: TestContext, reply: string[] | number | null) {
    const socket = dgram.createSocket('udp4')
    const dns = { reply, questions: 0 }
    socket.on('message', (query, { port, address }) => {
      dns.questions++
      if (dns.reply === null) return
      const answers = Array.isArray(dns.reply) ? dns.reply : []
      const code = Array.isArray(dns.reply) ? 0 : dns.reply
      const questionEnd = query.indexOf(0, 12) + 5
      const header = Buffer.from(query.subarray(0, 12))
      header.writeUInt16BE(0x8400 | code, 2)
      header.writeUInt16BE(answers.length, 6)
      header.writeUInt32BE(0, 8)
      const records = answers.map((ip) =>
        Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip.split('.').map(Number)]),
      )
      socket.send(
        Buffer.concat([header, query.subarray(12, questionEnd), ...records]),
        port,
        address,
      )
    })
    socket.bind(0, '127.0.0.1')
    await once(socket, 'listening')
    t.after(() => socket.close())
    return Object.assign(dns, { server: `127.0.0.1:${socket.address().port}` })
  }

  test('say absent until the hostname has a record, then give its addresses', async (t) => {
    const dns = await dnsServer(t, NAME_ERROR)
    let lookups = 0
    const resolve = createZoneResolver(async () => {
      lookups++
      return [dns.server]
    })
    assert.deepEqual(await resolve(HOSTNAME), { state: 'absent' })
    dns.reply = []
    assert.deepEqual(await resolve(HOSTNAME), { state: 'absent' })
    dns.reply = ['192.0.2.1', '192.0.2.2']
    const { state, addresses } = (await resolve(HOSTNAME)) as Extract<DnsAnswer, { state: 'found' }>
    assert.equal(state, 'found')
    assert.deepEqual(addresses.toSorted(), ['192.0.2.1', '192.0.2.2'])
    assert.equal(lookups, 1)
  })

  test('are unreachable when they stay silent', async (t) => {
    const dns = await dnsServer(t, null)
    const resolve = createZoneResolver(async () => [dns.server])
    assert.deepEqual(await resolve(HOSTNAME), { state: 'unreachable' })
    assert.ok(dns.questions > 0)
  })

  test('are unreachable while the system resolver cannot find them, which says nothing about the hostname', async (t) => {
    const dns = await dnsServer(t, ['192.0.2.1'])
    let error: Error | null = Object.assign(new Error('blocked'), { code: 'ENOTFOUND' })
    const resolve = createZoneResolver(async () => {
      if (error) throw error
      return [dns.server]
    })
    assert.deepEqual(await resolve(HOSTNAME), { state: 'unreachable' })
    error = null
    assert.equal((await resolve(HOSTNAME)).state, 'found')
  })
})

describe('a probe', () => {
  const { signal } = new AbortController()

  async function webServer(t: TestContext, handler: RequestListener) {
    const server = http.createServer(handler).listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    return { request: http.request, port: (server.address() as AddressInfo).port }
  }

  test('connects to the given addresses and asks for the hostname', async (t) => {
    const transport = await webServer(t, (request, response) => {
      response.writeHead(404, { 'X-Host': request.headers.host, 'X-Path': request.url })
      response.end('Not found')
    })
    const probe = { hostname: HOSTNAME, addresses: ['127.0.0.1'], path: '/probe', signal }
    const { status, headers } = (await getThroughEdge(probe, transport)) as ProbeResponse
    assert.equal(status, 404)
    assert.equal(headers['x-host'], `${HOSTNAME}:${transport.port}`)
    assert.equal(headers['x-path'], '/probe')
  })

  test('uses normal resolution without addresses', async (t) => {
    const transport = await webServer(t, (_request, response) => response.end())
    const probe = { hostname: 'localhost', addresses: null, path: '/', signal }
    assert.equal(((await getThroughEdge(probe, transport)) as ProbeResponse).status, 200)
  })

  test('gets null when the connection fails or is cut', async (t) => {
    const transport = await webServer(t, (request) => request.socket.destroy())
    const probe = { hostname: HOSTNAME, addresses: ['127.0.0.1'], path: '/', signal }
    assert.equal(await getThroughEdge(probe, transport), null)
    assert.equal(await getThroughEdge(probe, { ...transport, port: 1 }), null)
  })

  test('gets null at once when it is aborted', async (t) => {
    const life = new AbortController()
    const transport = await webServer(t, () => life.abort())
    const probe = { hostname: HOSTNAME, addresses: ['127.0.0.1'], path: '/', signal: life.signal }
    const startedAt = performance.now()
    assert.equal(await getThroughEdge(probe, transport), null)
    assert.ok(performance.now() - startedAt < 2_000)
  })
})
