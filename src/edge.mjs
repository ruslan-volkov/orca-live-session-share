// @ts-check
import { promises as dns } from 'node:dns'
import { request as httpsRequest } from 'node:https'

/**
 * What name servers know about a hostname.
 * @typedef {{ state: 'found', addresses: string[] }
 *   | { state: 'absent' }
 *   | { state: 'unreachable' }} DnsAnswer
 */

/**
 * @typedef {object} ProbeRequest
 * @property {string} hostname
 * @property {string[] | null} addresses Where to connect, or null to ask the system resolver.
 * @property {string} path
 * @property {AbortSignal} signal
 */

/** @typedef {{ status: number, headers: import('node:http').IncomingHttpHeaders }} ProbeResponse */

/**
 * The public side of a relay, as a new tunnel sees it.
 * @typedef {object} Edge
 * @property {(hostname: string) => Promise<DnsAnswer>} resolve
 * @property {(request: ProbeRequest) => Promise<ProbeResponse | null>} get
 *   Null when no response came.
 */

const ZONE = 'trycloudflare.com'
const DNS_LIMITS = { timeout: 1_500, tries: 1 }
const PROBE_TIMEOUT_MS = 5_000

/**
 * @param {dns.Resolver} resolver
 * @param {string} hostname
 * @returns {Promise<DnsAnswer>}
 */
async function ask(resolver, hostname) {
  try {
    return { state: 'found', addresses: await resolver.resolve4(hostname) }
  } catch (/** @type {any} */ error) {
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
 * @param {() => Promise<string[]>} [findNameServers]
 * @returns {Edge['resolve']}
 */
export function createZoneResolver(findNameServers = zoneNameServers) {
  /** @type {string[] | null} */
  let nameServers = null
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
 * @type {Edge['resolve']}
 */
const askUsualNameServers = (hostname) => ask(new dns.Resolver(DNS_LIMITS), hostname)

/**
 * @param {ProbeRequest} probe
 * @param {{ request?: typeof httpsRequest, port?: number }} [transport]
 * @returns {Promise<ProbeResponse | null>}
 */
export function getThroughEdge(
  { hostname, addresses, path, signal },
  { request = httpsRequest, port = 443 } = {},
) {
  /** @type {import('node:net').LookupFunction | undefined} */
  const lookup = addresses
    ? (_hostname, { all }, callback) =>
        all
          ? callback(null, addresses.map((address) => ({ address, family: 4 })))
          : callback(null, addresses[0], 4)
    : undefined
  return new Promise((resolve) => {
    const options = { hostname, port, path, lookup, signal, agent: false, timeout: PROBE_TIMEOUT_MS }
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

/** @returns {Edge} */
export const createCloudflareEdge = () => ({ resolve: createZoneResolver(), get: getThroughEdge })

/** @type {Edge} */
export const PINGGY_EDGE = { resolve: askUsualNameServers, get: getThroughEdge }
