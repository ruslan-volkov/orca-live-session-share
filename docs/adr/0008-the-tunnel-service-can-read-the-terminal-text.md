# The tunnel service can read the terminal text

**Replaced by ADR 0017.** Since then, messages are encrypted between the host and each guest. The rest of this record describes version 0.1.0.

There is no end-to-end encryption between the host and a guest. The guest's HTTPS connection ends at the tunnel service, which passes the traffic on to the host's computer. Cloudflare or Pinggy can therefore read the terminal's text, the guests' names and the token in the link. Pinggy's documentation says that it reads this traffic. For Cloudflare we infer it from the headers that its servers add.

The plugin adds no encryption of its own, and tells the host instead. The README says it for both services, and the panel says it before the host opens a Pinggy link.

The reason for leaving encryption out is not recorded. The development notes state the fact and compare no design that has it, so this ADR does not argue against one.

## Consequences

- Each new tunnel service is one more company that can read a terminal. That is one reason why the plugin never picks Pinggy by itself (ADR 0012).
- The panel does not say that Cloudflare can read the text. Only the README does.
