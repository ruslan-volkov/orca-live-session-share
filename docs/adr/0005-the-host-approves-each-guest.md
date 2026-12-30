# The host approves each guest

The terminal can show secrets, and anyone who has the link can open it. So the link gives only the right to ask. A guest types a name and waits, and gets neither the terminal's text nor its title until the host presses **Approve** (`src/share.ts`).

The host's judgment is the only check, because nothing that the panel shows proves who a guest is:

- **The name** is the guest's choice. The plugin removes control characters and invisible characters, which could disguise the request, and an empty name becomes "Guest".
- **The browser and system** are what the guest's browser says about itself.
- **The country** shows only on a Cloudflare link. Cloudflare overwrites the `cf-ipcountry` header, but Pinggy passes on what the guest sent, so a guest could pick a country there (`countryHeader` in `src/worker.ts`).

A press must also reach the guest that the host judged. **Approve** and **Deny** do nothing for a second after a row of the panel's list came or went (`Share.decide`). The list holds the requests to join and the suggestions. When a row goes, the next one moves up under the host's pointer, and the second press of a double click would let in a guest that the host did not choose. A guest can move the rows too, by asking to join or by leaving.

**Remove** acts at once. If it waited, a guest could keep watching by moving the list. A second press can therefore remove the next guest, who can ask again from a new tab.

## Considered Options

- **Refuse the press with a message, as Copy does**: the panel draws the message above the list, so it moves the rows again. It would also tell a host who pressed twice to press **Approve** again, on a guest they did not choose. After a press that does nothing, the guest still waits in the list, so the host sees what happened.
- **Turn the buttons off in the panel for a second**: the typings of Orca's panel API list no timer. The panel would also not protect the worker from a press that crosses with a change of the list.

## Consequences

- **A decision holds for one browser tab.** An approved guest who reloads the page comes back without asking again. A denied or removed guest stays refused in that tab, but can ask again from a new one. Only the end of the share makes the link useless.
- **Someone with the link can ask again and again.** The host is notified at once, then at most every 30 seconds.
- **A host who approves several guests waits a second between two presses.** A press that comes sooner does nothing.
- **Someone with the link can hold off every approval**, with a request to join each second. The host can then only stop the share and send a new link.
- **An approval never carries over.** Each share has a new token and an empty guest list.
