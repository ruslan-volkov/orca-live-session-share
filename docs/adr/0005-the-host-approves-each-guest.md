# The host approves each guest

The terminal can show secrets, and anyone who has the link can open it. So the link gives only the right to ask. A guest types a name and waits, and gets neither the terminal's text nor its title until the host presses **Approve** (`src/share.ts`).

The host's judgment is the only check, because nothing that the panel shows proves who a guest is:

- **The name** is the guest's choice. The plugin removes control characters and invisible characters, which could disguise the request, and an empty name becomes "Guest".
- **The browser and system** are what the guest's browser says about itself.
- **The country** shows only on a Cloudflare link. Cloudflare overwrites the `cf-ipcountry` header, but Pinggy passes on what the guest sent, so a guest could pick a country there (`countryHeader` in `src/worker.ts`).

## Consequences

- **A decision holds for one browser tab.** An approved guest who reloads the page comes back without asking again. A denied or removed guest stays refused in that tab, but can ask again from a new one. Only the end of the share makes the link useless.
- **Someone with the link can ask again and again.** The host is notified at once, then at most every 30 seconds.
- **An approval never carries over.** Each share has a new token and an empty guest list.
