# A share belongs to its terminal's workspace

The panel follows the workspace that is focused in Orca, and a share goes on when the host moves to another one. The panel used to show the running share in the same way everywhere, as if it belonged to the workspace on the screen.

Now a share belongs to the workspace that listed its terminal at the start, and stays visible in the others. The worker keeps that workspace's id and name on the terminal (`workspaceOf` in `src/worker.ts`), and the panel compares the id with the focused workspace's (`isElsewhere` in `src/panel.tsx`). In another workspace, the panel keeps all that it shows in the share's own, and adds:

- the name of the share's workspace, under the title
- the terminals of the focused workspace, without a **Share** button, because one share runs at a time

The workspace's name is for the host. The panel and the status bar show it, and guests and the plugin log never get it.

## Considered Options

- **Hide the share in other workspaces**: the host could forget that people watch, and miss a request to join.
- **Show a short summary in other workspaces**, without the link, the limits of a Pinggy link and the list of approved guests: this was built first. One share runs at a time, so nobody can take its link for another one's, and the host had to go back to copy it or to remove a guest.
- **End the share when the host moves to another workspace**: a look at another project would cut every guest off.
- **Allow several shares, one for each workspace**: each needs its own tunnel, and the host could approve a guest for the wrong terminal.

## Consequences

- **A share whose workspace is unknown is not marked as another workspace's anywhere.** This happens when the host leaves the workspace while the plugin still checks the start, or when Orca gives no id for it. Closing such a terminal does not end the share either (ADR 0006).
- **The name is the one at the start.** A rename during the share does not show.
- **Two worktrees of one repository are two workspaces**, so the panel shows a share of one as another workspace's in the other.
