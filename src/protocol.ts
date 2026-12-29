// The contract between the panel and the worker, declared once. src/panel.tsx and src/worker.ts
// both read it. A payload that one side changes fails the type check, and so does a request name
// the panel misspells. A name the worker misspells does not, because Orca also accepts undeclared
// names there.
import type { BinaryState } from './cloudflared-binary.ts'
import type { HostView } from './share.ts'

export type TunnelName = 'cloudflared' | 'pinggy' | 'local'

/**
 * The Pinggy link of a share that is still starting. `offered`: the default tunnel is slow, so the
 * host may want one. `opening`: a Pinggy tunnel is starting. `failed`: the last one did not come up,
 * and the share still waits for another tunnel.
 */
export type FastLink =
  { state: 'none' | 'offered' | 'opening' } | { state: 'failed'; message: string }

/**
 * What a panel gets. `tunnel` says whether a public link is possible yet, and `installError` why
 * the last install of cloudflared failed. `via` names the tunnel that carries the share, and is null
 * until there is a link. `fastLink` is `none` unless the phase is `starting`.
 */
export type PluginView = HostView & {
  tunnel: BinaryState
  installError: string | null
  via: TunnelName | null
  fastLink: FastLink
}

export type StartInput = { terminalId: string; title?: string; tunnel?: TunnelName }
export type GuestInput = { id: string }
/** The id of the suggestion, not of its guest: the guest's next suggestion has another one. */
export type SuggestionInput = { id: string }

declare module 'orca' {
  interface PluginRequests {
    'share.view': { output: PluginView }
    'share.start': { input: StartInput; output: PluginView }
    'share.useFastLink': { output: PluginView }
    'share.stop': { output: PluginView }
    'share.copyLink': { output: PluginView }
    'tunnel.install': { output: PluginView }
    'guest.approve': { input: GuestInput; output: PluginView }
    'guest.deny': { input: GuestInput; output: PluginView }
    'guest.kick': { input: GuestInput; output: PluginView }
    'suggestion.copy': { input: SuggestionInput; output: PluginView }
    'suggestion.dismiss': { input: SuggestionInput; output: PluginView }
  }
  interface PluginPanelEvents {
    'share.changed': PluginView
  }
}
