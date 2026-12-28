// Stands in for the plugin's worker in its own process, so that a test can kill it.
// argv: the path of a cloudflared executable. Prints "up" once the tunnel is up.
import { createCloudflaredTunnel } from '../src/cloudflared-tunnel.mjs'
import { PROOF_HEADER } from '../src/tunnel.mjs'

const path = process.argv[2]
const tunnel = createCloudflaredTunnel({
  binary: { check: async () => ({ state: 'ready', version: 'test', path }) },
  log: () => {},
  edge: {
    resolve: async () => ({ state: 'found', addresses: ['192.0.2.1'] }),
    get: async () => ({ status: 404, headers: { [PROOF_HEADER]: 'proof' } }),
  },
})
await tunnel.start({ port: 9, probePath: '/probe', proof: 'proof' })
console.log('up')
setInterval(() => {}, 60_000)
