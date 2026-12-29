# The plugin has no runtime dependencies

Orca installs the plugin from its repository and runs the files as they are. `src/` imports only Node.js modules, Orca's own modules and files of this repository, so there is nothing to bundle or build. Orca's authoring guide says not to commit `node_modules` and to bundle npm packages, so the first dependency would also bring in a build step or a copied library.

The visible cost is `src/ws.ts`, a WebSocket server written by hand, because Node.js has a WebSocket client but no server.

## Considered Options

- **Server-Sent Events**, which need no library: Cloudflare quick tunnels do not support them. In a test, eight events sent one second apart arrived together at the end.
- **Build on `vibeshare-live`**, an npm package that shares a terminal in a browser: version 0.4.1 depends on native modules, which Orca's plugin directory refuses. It starts the program itself or attaches to tmux, but we share a terminal that is already open. It also streams with Server-Sent Events. We read its code and did not run it.
- **A WebSocket package such as `ws`**: no comparison is recorded. The rule was set before the server was written.

## Consequences

- `src/ws.ts` does only what the guest page needs: binary messages, pings and a clean close. It refuses text messages and supports no extension. Its faults are ours to find, and `test/ws.test.ts` covers it.
- `package.json` lists only development tools, such as the type checker (ADR 0015). Orca needs none of them to run the plugin.
- The directory refuses executables too. A program that the plugin needs is downloaded (ADR 0009) or is already on the computer (ADR 0013).
