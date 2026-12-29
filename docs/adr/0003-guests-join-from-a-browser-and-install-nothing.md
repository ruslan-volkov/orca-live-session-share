# Guests join from a browser and install nothing

The first idea was that a guest would join from their own Orca. Guests open the link in a browser instead, and the worker serves them one page, `guest/index.html`. A guest needs neither Orca nor the plugin. A guest who does use Orca can paste the link in an Orca browser tab, which shows the same page.

## Considered Options

These are ways to show the share inside the guest's Orca. They were compared from Orca's plugin reference (host API 1.10), and none was built.

- **A plugin panel**: it fits only in the right sidebar and has no network access, so the guest's worker would have to hold the connection. It would show the same plain text as the page.
- **A terminal that runs a viewer**: the plugin would need permission to type in the guest's terminals, only to display text.
- **A custom editor**: Orca shows one only for a file.

## Consequences

- **The page stays one file.** The server has no other file to give, and its Content-Security-Policy refuses any script or style that is not in the page (`src/server.ts`).
- **A guest is a browser tab.** The page keeps a random id in `sessionStorage`, so a new tab is a new guest (ADR 0005).

## If this is reopened

Look at a view inside Orca again when Orca gives plugins the raw terminal stream (ADR 0006), or a free view in its main area.
