# A share belongs to its terminal's workspace

The panel follows the workspace that is focused in Orca, and a share goes on when the host moves to another one. The panel used to show the running share in the same way everywhere, as if it belonged to the workspace on the screen.

Now a share belongs to the workspace that listed its terminal at the start, and stays visible in the others. The worker keeps that workspace's id and name on the terminal (`workspaceOf` in `src/worker.ts`), and the panel compares the id with the focused workspace's (`isElsewhere` in `src/panel.tsx`). In another workspace, the panel shows:

- the share's title and workspace, and how many guests watch
- what the host can answer or end: the requests to join, the suggestions, and **Stop sharing**
- the terminals of the focused workspace, without a **Share** button, because one share runs at a time

The link and the list of approved guests are only in the share's own workspace.

The workspace's name is for the host. The panel and the status bar show it, and guests and the plugin log never get it.

## Considered Options

- **Hide the share in other workspaces**: the host could forget that people watch, and miss a request to join.
- **End the share when the host moves to another workspace**: a look at another project would cut every guest off.
- **Allow several shares, one for each workspace**: each needs its own tunnel, and the host could approve a guest for the wrong terminal.

## Consequences

- **A share whose workspace is unknown has the whole panel everywhere.** This happens when the host leaves the workspace while the plugin still checks the start, or when Orca gives no id for it. Closing such a terminal does not end the share either (ADR 0006).
- **The name is the one at the start.** A rename during the share does not show.
- **Two worktrees of one repository are two workspaces**, so the panel shows a share of one as another workspace's in the other.
