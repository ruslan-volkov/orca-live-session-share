# Messages are encrypted between the host and each guest

A guest's HTTPS connection ends at the tunnel service, so Cloudflare or Pinggy could read everything that they passed on (ADR 0008). Now the host's worker and the guest's browser encrypt each message themselves, and the service passes on bytes that it cannot read.

The two sides agree on a key, and the link stays as it was:

1. Each share has a key pair of its own, which is gone when the share ends. The guest page carries the public key.
2. For each connection, the page makes a new key pair and puts its public key in the address of the socket (`g`, next to the token `k`).
3. Both sides compute the same secret from the other's public key and their own private key (ECDH on P-256). HKDF with SHA-256 turns it into one AES-256-GCM key for that connection.
4. Every message in both directions is encrypted with that key (`src/seal.ts`). There is no message in the clear, and no connection without a key.

**This protects against a service that reads or records, and not against one that attacks.** The service also delivers the guest page. It could change the page, or put its own public keys in place of the real ones, and nothing in the plugin would notice. The README says so.

## Considered Options

- **Put a key in the link after `#`**, which browsers never send: the service would have to change the page to read anything, and could not simply swap the public keys. It was the first plan. But a Pinggy link then never opens. The **Enter** button of Pinggy's warning page sets `window.location` to itself, and with a `#` in the address the browser takes that as a jump within the page. Chromium, Firefox and WebKit all stayed on the warning page until a reload (measured on 29 December 2026). The key would also protect no better against a changed page.
- **Show the host and the guest a short code to compare**: it would uncover swapped keys, but not a changed page, which can show any code. It asks people to do something each time.
- **Leave it as it was, and say so**: free, but the service could keep a copy of every shared terminal, and nobody would know.
- **A library for encryption**: Node.js and browsers have all of this built in (ADR 0007).
- **The curve X25519 in place of P-256**: browsers got it much later, so a guest with an older one could not join.

## Consequences

- **The service still sees some things**: the link with its token, the IP addresses, the browser's name, and when and how much each side sends.
- **The token alone still lets someone ask to join.** The host's approval is the check, as before (ADR 0005).
- **The page needs a secure address.** Browsers offer this encryption only over HTTPS or on the same computer. A Pinggy link also answers over plain HTTP, so the page then moves itself to HTTPS before it does anything.
- **A message can be held back or repeated by the service**, which is an attack as above. The encryption finds a changed message, not a repeated one.
