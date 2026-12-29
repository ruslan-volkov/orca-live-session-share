import { defineCheck, hostError } from 'orca/testing'
import { VIEWS, WORKSPACE } from '../test-support/views.mjs'

/** @param {object} view @param {object | null} [context] */
const scenario = (view, context = WORKSPACE) => ({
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
  stopping: scenario(VIEWS.stopping),
})
