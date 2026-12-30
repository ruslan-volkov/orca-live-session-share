# The link goes through a Cloudflare quick tunnel

A share runs on the host's own computer (ADR 0002), which is usually behind a home router and cannot be reached from the internet. The plugin therefore opens a Cloudflare quick tunnel with `cloudflared` and puts the tunnel's address in the link. A quick tunnel needs no account from the host and nothing from the guest. In return, everything passes through Cloudflare, which is why messages are encrypted (ADR 0017), and it offers these tunnels for testing, with no uptime guarantee.

## Considered Options

- **Tailscale**: a system application and an account on each side, guests included.
- **ngrok**: an account and a token for the host.
- **WebRTC**: it needs a signalling server and a native module, and Orca's plugin directory refuses native modules.
- **A relay server of our own**: something to host and keep running for every user, when the host's computer can serve the page itself.
- **The host's own Cloudflare tunnel, on their own domain**: a `cloudflared` contributor calls it more reliable, but it helps only hosts who have a domain on Cloudflare.
- **A link on the local network or a VPN**: no HTTPS, and no help for a guest who is elsewhere.

## Consequences

- **The link can be slow to work.** During development, Cloudflare took between one second and more than 10 minutes to publish a tunnel's address. The slowness is [a known Cloudflare problem](https://github.com/cloudflare/cloudflared/issues/1835). ADR 0010 and ADR 0012 deal with it.
- **Cloudflare limits new tunnels.** In one test it refused the 16th tunnel in 13 minutes. The error for a slow start therefore tells the host not to try again right away.
- **A quiet connection is cut.** A silent WebSocket was closed after 125 seconds in a test, so the server pings each guest every 25 seconds (`src/server.ts`).
- **A tunnel that loses its connection goes unnoticed** while `cloudflared` keeps running. The panel still says **Live**.
- **The service can be replaced.** A tunnel implements the `Tunnel` type (`src/tunnel.ts`) and has one entry in `TUNNELS` (`src/worker.ts`). The share and its server do not know which one carries them. The panel's texts do name the service.
