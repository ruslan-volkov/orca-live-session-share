# Guests can only watch

Someone who can type in a terminal can run commands on the host's computer. So guests get no way to type, and no setting turns one on. The rule holds in two places:

- The manifest does not ask for `terminal:send`, the capability that Orca requires to type in a terminal.
- The server accepts one message from a guest, the request to join (`parseHello` in `src/share.ts`). Any other message closes the connection.

## Considered Options

- **Let guests write from the first version, with the host's approval**: `terminal:send` lets the plugin type and run commands in every terminal, local and SSH. The host could approve a guest's prompt, but not what the agent does with it afterwards. Writing is an idea for a later version, once real guests have used the read-only one, and it needs its own design first.

## Consequences

- Adding `terminal:send` later makes Orca ask every host for a new approval.
- Reading is still sensitive. An approved guest sees everything the terminal shows, passwords and keys included.
