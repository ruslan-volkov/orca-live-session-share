# Live Session Share

Live Session Share is an Orca plugin that lets other people watch one of your terminals. You send a link, they open it in a browser, and you approve each guest before they see anything.

Guests install nothing and cannot type in your terminal. A guest can suggest a prompt, which you read, copy, and paste yourself. For now guests see plain text without colours. The text passes through Cloudflare, or through Pinggy if you choose it. It is encrypted between your computer and each guest's browser, so they pass on text that they cannot read. [Privacy and security](#privacy-and-security) gives the limit of that.

You approve guests in Orca's right sidebar:

<img src="docs/images/panel.png" width="360" alt="The Live Session Share panel. It shows the link for guests, a guest who waits with Approve and Deny buttons, two approved guests, and a Stop sharing button.">

A guest watches in a browser:

<img src="docs/images/guest-page.png" width="720" alt="The guest page. It shows the text of the shared terminal, marked Live, read-only, above a field to suggest a prompt to the host.">

The screenshots show the next version, with example data. The guest page of version 0.1.0 has no field for suggestions.

## Requirements

- Orca 1.4.259 or later. Version 0.1.0 was tested on Orca 1.4.324.
- macOS or Linux, on an arm64 or x64 processor. Only macOS on arm64 (Apple silicon) has been tested. Windows is not supported.

## Install

```sh
orca plugin install ruslan-volkov/orca-live-session-share
```

The first run installs nothing. Orca lists the access that the plugin asks for, then prints the same command with `--approve <fingerprint>`. Run that command to approve and install.

| What you approve | What the plugin does with it |
|---|---|
| Read the output of your terminals, local and SSH | Reads the terminal you share, and no other. |
| Read your projects and workspaces (names, branches, paths, and agent status) and the terminals in them | Lists the terminals you can share, shows you which workspace the share belongs to, and ends the share when its terminal closes. |
| Show desktop notifications | Tells you when a guest asks to join or suggests a prompt. |
| Run its own code, with your user account's access | Runs a web server on `127.0.0.1` for the guest page, and `cloudflared` to give it a public link. Runs your system's clipboard program for **Copy link** and for **Copy** beside a suggestion, and `/usr/bin/ssh` only if you ask for a Pinggy link. |

To remove the plugin, run `orca plugin uninstall ruslan-volkov.live-session-share`. Then delete its `cloudflared` copy, which is in the `live-session-share` folder of your user cache folder (`Library/Caches` on macOS, `.cache` on most Linux systems).

## Share a terminal

1. Open the **Live Session Share** panel in Orca's right sidebar.
2. The first time, press **Install cloudflared**.
3. Press **Share** next to a terminal. The panel lists the terminals of the workspace that is open.
4. Wait for the link. This usually takes a few seconds, but see [When Cloudflare is slow](#when-cloudflare-is-slow).
5. Press **Copy link**, then send the link to your guests.
6. When a guest asks to join, press **Approve** or **Deny**. These buttons do nothing for a second after the list changes, because another guest may have moved under your pointer.
7. Press **Remove** to cut off one guest, or **Stop sharing** to end the share.

While you share, Orca's status bar shows how many guests are watching.

The share goes on when you open another workspace. The panel stays the same there, and also names the workspace that the share belongs to. Version 0.1.0 does not name it.

The panel also lists the terminals of the workspace that is open. To share one of them, stop the current share first.

## Use a guest's suggestion

An approved guest can suggest a prompt. Version 0.1.0 does not have suggestions. They are in the next version.

1. A notification and the status bar tell you that a suggestion waits. Open the panel and read the suggestion under **Suggested prompts**.
2. To use it, press **Copy**, click in the terminal, and paste. Nothing runs until you press Enter.
3. To refuse it, press **Dismiss**.

The plugin never types in your terminal. It puts the text on your clipboard, and you do the rest.

The guest learns that you copied or dismissed the suggestion, and can then send another one.

For a second after a request to join or a suggestion comes or goes, **Copy** copies nothing and says so, and **Dismiss** does nothing. A row may have moved under your pointer. Check the suggestion, then press the button again.

`cloudflared` is Cloudflare's tunnel program, and it needs no account. The plugin downloads version 2026.12.2 (20 to 41 MB) from Cloudflare's GitHub releases, only when you press **Install cloudflared**. It checks the program's SHA-256 hash against the one in its own code, after the download and before every use. It never uses a `cloudflared` that is already on your computer.

A share also ends when its terminal closes, when the tunnel program stops, or when Orca stops the plugin. The link then stops working, and your next share gets a new one.

## Join as a guest

1. Open the link in a browser.
2. Type a name for the host to see, then press **Ask to join**.
3. Keep the page open until the host approves you. The terminal's text then appears and stays up to date.
4. To suggest a prompt, type it in the field under the terminal and press **Send**. The host can copy it or dismiss it, and the page tells you which. You can then send another one.

If you use Orca, you can paste the link in an Orca browser tab, without the plugin. This was tested with a Cloudflare link.

## When Cloudflare is slow

At busy hours, Cloudflare can take minutes to publish the link. The plugin waits for up to 10 minutes, then ends the share with an error.

After 15 seconds, the panel offers **Get a link now**, which opens a link through Pinggy, another tunnel service. That link has costs:

- Guests first see a Pinggy warning page, which shows your public IP address. The link contains the address too.
- Free Pinggy links last 60 minutes.

The plugin opens this link with `/usr/bin/ssh`. You need no account, and your ssh keys and configuration are not used.

The share keeps waiting for Cloudflare while Pinggy starts, and the first link that works carries the share. If Pinggy fails, the panel says why, and the share still waits for Cloudflare.

## Privacy and security

- **The link** contains a random token that is new for each share. Anyone who has the link can ask to join. The terminal's text and title go only to guests you approve.
- **Approved guests** see everything the terminal shows, passwords and keys included, and can copy it. That can include lines printed before the share started.
- **Guests cannot type in the terminal.** The plugin does not ask Orca for permission to write to terminals. It accepts two messages from a guest: the request to join, and a suggestion from a guest you approved.
- **A suggestion is a guest's text, and only you can run it.** The plugin makes it one line, and removes control characters and characters that you could not see. So a paste cannot press Enter, and the text holds nothing hidden. The plugin cannot judge what the text does. Read all of it before you press Enter.
- **Your approval** is the only check on who a guest is. Guests choose their own name. The panel also shows their browser and system, and their country on a Cloudflare link. None of these proves who they are.
- **Denied and removed guests** stay refused in that browser tab, but can ask again from a new one. To make the link useless, stop the share.
- **The service that carries the link cannot read what it passes on.** Your computer and each guest's browser agree on a key, and encrypt every message with it. That covers the terminal's text and title, the guests' names, and suggestions. Cloudflare or Pinggy still sees the link with its token, the IP addresses, and the time and size of each message. Version 0.1.0 does not have this encryption. It is in the next version.
- **That service could still attack you.** It also delivers the guest page. If it changed the page or took the place of one side, it could read everything, and the plugin would not notice. Do not share a terminal that shows something you could not risk with Cloudflare or Pinggy.
- **Orca's plugin log** gets start, stop, and error messages, without terminal text, guest names, suggestions, or the link's token. If a tunnel fails, it also gets the last three lines that `cloudflared` or `ssh` printed. They can show a file path or the address of a Cloudflare link, without its token. To read the log, run `orca plugin logs ruslan-volkov.live-session-share`. The plugin itself has no analytics.

## Limits

- You can run one share at a time, in all your workspaces together, with up to 20 guests on its list. Guests who wait for approval count, and so do approved guests who have left. Press **Remove** to free a place.
- Guests see at most the last 200 lines of the terminal, updated about twice a second.
- A suggestion is one line of at most 500 characters. Line breaks become spaces. Each guest can have one suggestion with you at a time, and cannot take it back.
- An emoji that is made of several joined parts comes apart in a suggestion or a guest's name, because the plugin removes the invisible characters that join them.
- Colours, bold text, the cursor, and blank lines are missing, because Orca gives plugins only the plain text.
- Cloudflare offers these free tunnels for testing, with no uptime guarantee. If `cloudflared` loses its connection but keeps running, the panel still says **Live**.
- If Pinggy changes its server key, **Get a link now** fails until the plugin is updated.
- On Linux, **Copy link** and **Copy** need `wl-copy`, `xclip`, or `xsel`. Without one, select the link and copy it yourself. **Copy** beside a suggestion then fails and says so.
- The guest page was tested by hand in Chrome on macOS and in an Orca browser tab. An iPhone joined and stayed connected, which was checked from the host's side only.
- Automated tests run the guest page in the Chromium, Firefox, and WebKit builds that Playwright ships, with a link on the same computer. WebKit is the engine of Safari, not Safari itself.
- Not tested: Safari itself on a computer, Firefox with a public link, Android, a network that has only IPv6, and a share on a computer that goes to sleep.

## Development

The plugin is TypeScript that Orca runs as it is, with no build step and no runtime dependencies. In a clone of the repository, run:

```sh
orca plugin validate .   # checks the manifest and the files it names
orca plugin check .      # draws the panel in each of its states
orca plugin test .       # runs the tests
```

Orca removes the types when it loads a file and does not check them. To check them, run:

```sh
orca plugin types .      # writes Orca's typings to .orca/types
npm install              # installs TypeScript, Biome, the Node.js typings, and Playwright
npm run typecheck
```

To check the format and the lint rules with [Biome](https://biomejs.dev), run `npm run lint`. To correct the format, run `npm run format`.

Orca draws the panel in a sandboxed frame that has no Node.js, but `orca plugin check` and `orca plugin test` run it in Node.js. To check that `src/panel.tsx` loads no worker code, run `npm run check:deps`.

To test the guest page in Chromium, Firefox, and WebKit, run:

```sh
npx playwright install   # downloads the three browsers, once per Playwright version
npm run test:e2e
```

These tests run the plugin's worker on a fake Orca, so they need neither Orca nor a tunnel. They are in `e2e`, and `orca plugin test .` does not run them.

`orca plugin inspect .` refuses a folder that has `node_modules` in it, so move that folder away before you run it. Orca skips `node_modules` when it loads a development folder.

The reasons behind the lasting design decisions are in [`docs/adr`](docs/adr).

## License

MIT. See [LICENSE](LICENSE).
