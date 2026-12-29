# The plugin's worker is the server that guests reach

Each share starts an HTTP and WebSocket server inside the plugin's Orca worker, on `127.0.0.1` and a port that the system chooses (`src/server.ts`). The server closes with the share. The plugin has no other server. Only the tunnel service stands between the host and a guest (ADR 0001).

Orca runs a worker only for a plugin with the `trusted-worker` execution profile, the one with the most authority. The host therefore has to approve a plugin that runs its own code with their account's access. A lower profile is not enough, because Orca lets only a worker read a terminal.

Orca stops an idle worker after about five minutes (319 seconds in one test). It keeps the worker running while the plugin is enabled if the manifest has a status bar item. So the item in `orca-plugin.json` does two jobs: it shows that a share is running, and it keeps Orca from stopping the worker as idle. Do not remove it as decoration.

## Considered Options

- **A server in a separate process**: it would not depend on the worker's life. It was the backup plan until a worker with a status bar item ran for 23 minutes in a test, without a restart.

## Consequences

- **A share ends when its worker stops.** Its state is in memory only. The link dies with it, and the next share gets a new one.
- **The tunnel program must not outlive the worker.** A worker that is killed cannot stop it, so the program starts under a small shell script that kills it once the worker is gone (`WATCHDOG` in `src/relay-tunnel.ts`). A pid file, cleaned up at the next start, would leave the tunnel open until then. In a test in Orca, `cloudflared` was gone 0.9 seconds after the worker was killed.
- **During development, saving a file in the plugin's folder ends the share**, because Orca restarts the worker.
