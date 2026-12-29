import { promises as dns } from 'node:dns'
import type { IncomingHttpHeaders } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'

/** What name servers know about a hostname. */
export type DnsAnswer =
  { state: 'found'; addresses: string[] } | { state: 'absent' } | { state: 'unreachable' }

export type ProbeRequest = {
  hostname: string
  /** Where to connect, or null to ask the system resolver. */
  addresses: string[] | null
  path: string
  signal: AbortSignal
}

export type ProbeResponse = { status: number; headers: IncomingHttpHeaders }

/** The public side of a relay, as a new tunnel sees it. */
export type Edge = {
  resolve: (hostname: string) => Promise<DnsAnswer>
  /** Null when no response came. */
  get: (request: ProbeRequest) => Promise<ProbeResponse | null>
}

const ZONE = 'trycloudflare.com'
const DNS_LIMITS = { timeout: 1_500, tries: 1 }
const PROBE_TIMEOUT_MS = 5_000

async function ask(resolver: dns.Resolver, hostname: string): Promise<DnsAnswer> {
  try {
    return { state: 'found', addresses: await resolver.resolve4(hostname) }
  } catch (error: any) {
    const isAnswer = error.code === 'ENOTFOUND' || error.code === 'ENODATA'
    return { state: isAnswer ? 'absent' : 'unreachable' }
  }
}

/** The addresses of two of the zone's name servers. */
async function zoneNameServers() {
  const system = new dns.Resolver(DNS_LIMITS)
  const names = await system.resolveNs(ZONE)
  const addresses = await Promise.all(names.slice(0, 2).map((name) => system.resolve4(name)))
  return addresses.map(([first]) => first)
}

/**
 * Asks the zone's own name servers. They do not remember that a hostname was missing, while the
 * system resolver keeps that answer for a minute.
 */
export function createZoneResolver(
  findNameServers: () => Promise<string[]> = zoneNameServers,
): Edge['resolve'] {
  let nameServers: string[] | null = null
  return async (hostname) => {
    const resolver = new dns.Resolver(DNS_LIMITS)
    try {
      nameServers ??= await findNameServers()
      resolver.setServers(nameServers)
    } catch {
      return { state: 'unreachable' }
    }
    return ask(resolver, hostname)
  }
}

/**
 * Asks the name servers that this computer uses, without the memory of the system resolver. It is
 * for a relay whose hostnames exist as soon as it gives them out.
 */
const askUsualNameServers: Edge['resolve'] = (hostname) =>
  ask(new dns.Resolver(DNS_LIMITS), hostname)

export function getThroughEdge(
  { hostname, addresses, path, signal }: ProbeRequest,
  { request = httpsRequest, port = 443 }: { request?: typeof httpsRequest; port?: number } = {},
): Promise<ProbeResponse | null> {
  const lookup: LookupFunction | undefined = addresses
    ? (_hostname, { all }, callback) =>
        all
          ? callback(
              null,
              addresses.map((address) => ({ address, family: 4 })),
            )
          : callback(null, addresses[0], 4)
    : undefined
  return new Promise((resolve) => {
    const options = {
      hostname,
      port,
      path,
      lookup,
      signal,
      agent: false,
      timeout: PROBE_TIMEOUT_MS,
    }
    const outgoing = request(options, ({ statusCode = 0, headers }) => {
      resolve({ status: statusCode, headers })
      outgoing.destroy()
    })
    outgoing.on('timeout', () => outgoing.destroy())
    outgoing.on('error', () => resolve(null))
    outgoing.on('close', () => resolve(null))
    outgoing.end()
  })
}

export const createCloudflareEdge = (): Edge => ({
  resolve: createZoneResolver(),
  get: getThroughEdge,
})

export const PINGGY_EDGE: Edge = { resolve: askUsualNameServers, get: getThroughEdge }
