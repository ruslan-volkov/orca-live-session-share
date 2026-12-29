# The link is shown once it reaches the share

`cloudflared` prints the tunnel's address after about 5 seconds, but the address works only when Cloudflare has published its DNS record. During development that took between one second and more than 10 minutes. So the plugin shows the link only after a request through it has reached this share's own server.

To prove that, the server answers one random path with a random value in the `x-share-proof` header (`src/server.ts`). The probe in `src/relay-tunnel.ts` accepts that answer and no other. A Cloudflare start waits up to 10 minutes, then the share ends with an error.

## Considered Options

- **Show the address as soon as it is printed**: the host would send a link that does not work yet.
- **Accept any answer from the address**: the host's own `cloudflared` settings can send the tunnel to another server, as a test with the real program showed. The plugin also starts `cloudflared` with an empty configuration for this reason.
- **Give up after 45 seconds**: this was the first limit, and it was too short for every start that we tried one evening. One link that evening worked after almost 10 minutes.

## Consequences

- **The wait must not use the system's DNS resolver.** It remembers for about a minute that a name was missing (measured). `src/edge.ts` asks Cloudflare's own name servers instead. If they do not answer for 12 seconds, the probe goes ahead without them.
- **A start outlasts a panel request**, which Orca ends after 30 seconds by default and 120 at most. `share.start` therefore answers while the share is starting, and the outcome follows in `share.changed`.
- **A network with only IPv6 probably cannot share.** `src/edge.ts` asks for IPv4 addresses only. This was read in the code and not tested.
