import type { FastLink, TunnelName } from './protocol.ts'
import type { ShareError } from './share.ts'
import { TunnelError } from './tunnel.ts'
import type { Origin, Tunnel } from './tunnel.ts'
import type { Timers } from './ws.ts'

/** One tunnel of a share. */
type Route = {
  via: TunnelName
  tunnel: Tunnel
}

export const DEFAULT_TUNNEL = 'cloudflared'
export const FAST_TUNNEL = 'pinggy'
const FAST_LINK_OFFER_MS = 15_000

/**
 * Gets one share its public link. Several tunnels may start for it. The first that comes up carries
 * the share, and the others are stopped.
 */
export function createLinkRace({
  origin,
  createTunnel,
  canOpenFastLink,
  onReady,
  onFailed,
  onFastLinkChanged,
  timers,
}: {
  origin: Promise<Origin>
  createTunnel: (via: TunnelName) => Tunnel
  /** Asked when the default tunnel is slow, before the fast one is offered. */
  canOpenFastLink: () => boolean
  onReady: (publicUrl: string) => void
  /** The share has no link and cannot get one: its last tunnel failed, or its carrier went down. */
  onFailed: (error: ShareError) => void
  /** `fastLink` became `offered` or `failed`. A change that `open` makes is not reported. */
  onFastLinkChanged: () => void
  timers: Timers
}) {
  /** Every tunnel this share ever started, for the teardown. */
  const routes: Route[] = []
  /**
   * The tunnels that can still change the share: those that are starting, then only the carrier,
   * and none once the share stops.
   */
  let inUse = new Set<Route>()
  /** The first tunnel that came up, which has the share's link. */
  let carrier: Route | null = null
  let fastLink: FastLink = { state: 'none' }

  /** Never rejects: the callbacks get the outcome. */
  async function publish(route: Route) {
    const { tunnel, via } = route
    tunnel.onExit((error) => onDown(route, error))
    const offer =
      via === DEFAULT_TUNNEL
        ? timers.setTimeout(() => offerFastLink(route), FAST_LINK_OFFER_MS)
        : undefined

    try {
      const where = await origin
      if (!inUse.has(route)) return
      const { publicUrl } = await tunnel.start(where)
      onUp(route, publicUrl)
    } catch (error: any) {
      onDown(route, error)
    } finally {
      timers.clearTimeout(offer)
    }
  }

  function onUp(route: Route, publicUrl: string) {
    if (!inUse.has(route)) return
    inUse = new Set([route])
    carrier = route
    for (const other of routes) {
      // The teardown stops it again, and reports the error.
      if (other !== route) other.tunnel.stop().catch(() => {})
    }
    onReady(publicUrl)
  }

  /** Fails the share, unless another tunnel can still bring it to live. */
  function onDown(route: Route, error: Error) {
    if (!inUse.delete(route)) return
    const { message } = error
    if (inUse.size === 0) {
      onFailed({ code: error instanceof TunnelError ? error.code : 'start-failed', message })
    } else if (route.via === FAST_TUNNEL) {
      fastLink = { state: 'failed', message }
      onFastLinkChanged()
    }
  }

  function offerFastLink(slow: Route) {
    if (!inUse.has(slow) || fastLink.state !== 'none' || !canOpenFastLink()) return
    fastLink = { state: 'offered' }
    onFastLinkChanged()
  }

  return {
    /** The tunnel that carries the share, or null until there is a link. */
    get via() {
      return carrier?.via ?? null
    },

    get fastLink() {
      return fastLink
    },

    /** Starts one more tunnel for the share. The first one that comes up carries it. */
    open(via: TunnelName) {
      const route = { via, tunnel: createTunnel(via) }
      routes.push(route)
      inUse.add(route)
      if (via === FAST_TUNNEL) fastLink = { state: 'opening' }
      void publish(route)
    },

    /** No callback comes from now on. The tunnels go down once `after` resolves. */
    async stop({ after }: { after: Promise<void> }) {
      inUse.clear()
      await after
      await Promise.all(routes.map(({ tunnel }) => tunnel.stop()))
    },
  }
}
