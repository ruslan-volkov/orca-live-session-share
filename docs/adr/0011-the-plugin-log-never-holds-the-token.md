# The plugin log never holds the token

The token in the link is what lets someone ask to join. The plugin's log in Orca gets start, stop and error messages, and never the token, the terminal's text, a guest's name or a suggestion's text. A Pinggy hostname stays out too, because it contains the host's IP address.

The risk is in the tunnel programs, because they print what they carry. `cloudflared` prints the address of a request that failed, token included. When a tunnel fails, the log gets the last three lines that its program printed, but each line first goes through that tunnel's `redact`:

- For `cloudflared`, it removes every query string (`src/cloudflared-tunnel.ts`).
- For `ssh`, it replaces every word that could contain an address (`src/pinggy-tunnel.ts`).

## Consequences

- **A new log line or error message must follow the rule.** The tests look for the token, for the host's address and for a suggestion's text in the log, but not for terminal text or guest names.
- **The probe does not carry the token** (ADR 0010), so a wrong server that answers it learns nothing.
- **The host's own `cloudflared` settings are left out**, because they could name a log file that receives the token.
- **Some private details can still appear after a failure**: the address of a Cloudflare link without its token, or a local file path. The README says so.
- **The keys that encrypt the messages stay out too** (ADR 0017). The public key of a guest is in the address of its connection, so `redact` removes it with the token.
- **The rule covers the log, not the screen.** The command **Live Session Share: Show Status** shows the whole link.
