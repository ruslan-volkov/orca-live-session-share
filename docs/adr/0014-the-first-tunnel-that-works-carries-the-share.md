# The first tunnel that works carries the share

**Get a link now** (ADR 0012) opens the Pinggy tunnel next to the Cloudflare tunnel, which keeps starting. The first of the two that works carries the share, and the plugin stops the other (`src/link-race.ts`). If Pinggy fails, the panel says why, the wait for Cloudflare goes on, and the host can try again. The share ends only when no tunnel is left.

## Considered Options

- **Replace the Cloudflare tunnel with the Pinggy one**: this was built first, and only one tunnel runs at a time. But when Pinggy failed, the share ended and the host lost the time already spent waiting for Cloudflare.
- **Keep to Pinggy once the host has asked for it**: a Cloudflare link that is ready first has none of Pinggy's costs, so it is the better link.

## Consequences

- **Pinggy usually wins**, because it takes about 2 seconds. The Cloudflare tunnel is mostly there for when Pinggy fails.
- **Both tunnels lead to the same server and token.** Whichever wins, the guest reaches the same share.
- **A message about a failed Pinggy start must be true in two places**: while the share still waits, and after it has ended. It never says to share again, and a test checks that.
- **Each log line names its tunnel**, because two can start at the same time.
- **Only a start is a race.** Once the share is live, it ends if its tunnel goes down.
