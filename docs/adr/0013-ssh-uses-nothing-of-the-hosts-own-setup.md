# ssh uses nothing of the host's own setup

A Pinggy tunnel is an ssh connection, so it needs no download and no account. The plugin runs `/usr/bin/ssh`, and never another `ssh` from the `PATH`. By default, ssh offers its user's keys to the server and sends their login name. So the plugin gives it no configuration file, key, agent or `SSH_*` variable, turns its prompts off, and sets a fixed user name (`src/pinggy-tunnel.ts`).

ssh accepts one host key for Pinggy, the one in `src/pinggy-known-hosts`. A server that shows another key gets no tunnel.

## Consequences

- **If Pinggy changes its key, the Pinggy link stops working** until a new version of the plugin has the new key. The panel gives the reason, and the share still waits for Cloudflare (ADR 0014). Check a new key against the fingerprint that Pinggy publishes, as was done for this one.
- **A host whose network needs their ssh configuration cannot use the Pinggy link**, for example to go through a proxy.
- **The path of the plugin's folder matters.** ssh gives `"`, `\` and `${` a meaning inside the path of the key file, so the panel does not offer the link when the path has one of them.
