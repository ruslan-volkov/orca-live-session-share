# The plugin runs only its own pinned cloudflared

The plugin runs `cloudflared` with the host's account, and only a copy that it downloaded itself. `src/cloudflared-binary.ts` names one version, and the SHA-256 of its executable for each platform. The plugin checks the hash before it writes the file to the disk, and again before every start. A file that does not match is never run.

Orca's plugin directory refuses executables in a repository, so the plugin downloads this one from Cloudflare's GitHub releases. It does so only when the host presses **Install cloudflared**. A share never starts a download.

## Considered Options

- **Use a `cloudflared` that is already on the computer**: no download, but nobody knows which version it is.
- **Download it during the first share**: one step less, but the host would not have agreed to it.

## Consequences

- **A new `cloudflared` needs a new version of the plugin**, with the version, four hashes and four sizes changed together. `--no-autoupdate` stops the program from updating itself.
- **The hash is the executable's, not the archive's.** For macOS, Cloudflare publishes the hash of the program inside the `.tgz`. A check of the archive itself fails.
- **Only macOS and Linux are supported, on arm64 and x64.** Windows is left out because nothing could be tested there.
- **The file outlives the plugin.** It is in the user's cache folder, because Orca restarts a development plugin when a file in its own folder changes. The README tells the host to delete it after an uninstall.
