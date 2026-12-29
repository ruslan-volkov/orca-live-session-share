# A Pinggy link is offered when Cloudflare is slow

At busy hours a Cloudflare link takes minutes (ADR 0010). After 15 seconds of waiting, the panel offers **Get a link now**, which opens a free Pinggy tunnel. Such a link worked after about 2 seconds in five test starts.

It is an offer and never an automatic fallback, because the link costs the host something that they have to agree to. Guests first see a Pinggy warning page that shows the host's public IP address. The link contains that address too. Pinggy closes the link after 60 minutes. The panel lists these costs above the button. Until ADR 0017 there was one more, because Pinggy could read the terminal's text.

## Considered Options

- **Switch to Pinggy automatically**: the host would not have chosen who relays the share, or agreed to show their IP address.
- **Offer both services in the list of terminals**: it would present the worse link as an equal choice.
- **Stay with Cloudflare only**: none of these costs, but a host who waits minutes for a first link will probably give up.
- **localhost.run**: no warning page, but it replaced the tunnel's address after 4 to 20 minutes in every long test. New guests could then no longer join.
- **Serveo**: a warning page and the host's IP address in the link, as with Pinggy, and it closed the tunnel after about 10 minutes.

## Consequences

- **The 15 seconds come from a small sample.** Seven normal Cloudflare starts took at most 10 seconds, and thirteen slow ones took at least 40, on one network over two days. If the limit proves wrong, make the offer depend on the missing DNS record instead of tuning `FAST_LINK_OFFER_MS`.
- **The 60 minutes are what Pinggy announces.** No test held a link that long.
