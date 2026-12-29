# Guests see the terminal's plain text

A share shows a terminal that is already open in Orca, whatever runs in it, so it works with any agent and not only Claude Code. While an approved guest is connected, the plugin reads the terminal twice a second with `terminal.read`, and sends the last 200 lines when they have changed (`src/terminal-source.ts`).

`terminal.read` is the only way that Orca's host API 1.10 gives a plugin the content of an open terminal, and it returns text alone. Guests therefore see no colours, bold text, cursor or blank lines. We accept that instead of waiting for an API with no release date.

## Considered Options

- **Wait for `terminal.subscribe`**: it would stream the terminal with its colours. It was in an open pull request for host API 1.11, and a call to it failed in the Orca release we tested.
- **Record the terminal with `script(1)`**: the copy is faithful, but it covers only sessions that the plugin starts. On macOS the recorded program also kept its old width after a resize.
- **Orca's internal `terminal.subscribe`**: undocumented, and wider than the access the host approves. It was not tried.
- **Share an agent's conversation instead of its terminal**, on top of a tool such as `shared-session`: quick to build, but for Claude Code only.
- **Draw the page with xterm.js**: it adds nothing while the text has no escape sequences. The page uses a `<pre>`.

## Consequences

- **Colours need a new version of the plugin.** No code looks for the newer API, because it could not be tested. A streaming source can take the place of the polling one behind `TerminalSource`, with its own members in `Frame`.
- **Guests can see more than the screen.** The 200 lines can include text from above the visible part, or from before the share started. The reason for the number 200 is not recorded.
- **A read does not show that a terminal is closed.** Orca answers with no lines and no error. So the worker also asks for the list of terminals every 2 seconds, and ends the share when two lists in a row do not have this one. That call needs Orca 1.4.259. A terminal outside the focused workspace is not watched.
