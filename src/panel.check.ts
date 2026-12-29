import { defineCheck, hostError } from 'orca/testing'
import type { CheckScenario } from 'orca/testing'
import { VIEWS, WORKSPACE } from '../test-support/views.ts'
import type { Workspace } from './panel.tsx'
import type { PluginView } from './protocol.ts'

const scenario = (view: PluginView, context: Workspace = WORKSPACE): CheckScenario => ({
  requests: { 'share.view': view },
  events: [{ event: 'workspace.changed', payload: { context } }],
})

export default defineCheck({
  loadingFailed: {
    requests: {
      'share.view': () => {
        throw hostError('unavailable', 'The plugin worker is not running.')
      },
    },
  },
  unsupported: scenario(VIEWS.unsupported),
  install: scenario(VIEWS.missing),
  installFailed: scenario(VIEWS.installFailed),
  installing: scenario(VIEWS.installing),
  pick: scenario(VIEWS.idle),
  pickAfterFailure: scenario(VIEWS.ended),
  pickWithoutTerminal: scenario(VIEWS.idle, { ...WORKSPACE, terminals: [] }),
  pickWithoutWorkspace: scenario(VIEWS.idle, null),
  starting: scenario(VIEWS.starting),
  startingSlowly: scenario(VIEWS.startingSlowly),
  startingFast: scenario(VIEWS.startingFast),
  startingAfterFastFailed: scenario(VIEWS.startingAfterFastFailed),
  live: scenario(VIEWS.live),
  liveFast: scenario(VIEWS.liveFast),
  liveWithGuests: scenario(VIEWS.guests),
  liveWithSuggestions: scenario(VIEWS.suggestions),
  liveWithLongestSuggestion: scenario(VIEWS.longestSuggestion),
  stopping: scenario(VIEWS.stopping),
})
