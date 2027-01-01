# Live Session Share

## Pull requests

A pull request description uses pstack's headings, with two changes. Put these rules in the brief of any agent that opens a pull request.

The headings, in this order, with empty ones dropped: `## Why`, `## What changed`, `## Scope`, `## Tradeoffs`, `## Blast Radius`, `## Reversibility`, `## Evidence`.

### Reversibility

The section starts with the line `**Door:** two-way` or `**Door:** one-way`.

- **Two-way door.** Add one line that says how to undo the change, such as "Revert the PR."
- **One-way door.** Say what cannot be undone, why, and what was done to reduce the risk. A change is one-way when a revert does not restore the earlier state. Examples are a released plugin version, a change to the access the manifest asks for, deleted data, and anything guests or hosts have already received.

### Evidence

This section takes the place of pstack's `## Verification`. Show that the change works with a before and an after.

- **A screenshot comes first**, when the change is visible on a screen and the environment can take one.
- **Output from a run comes second.** Show the test or the command that failed before and passes after.
- **Then list the other checks that ran**, each with its result.
- When there is no before, such as for a new file, say so and show the after.
- Show only what was run. Do not describe a result that no one saw.
- End with what was not run, and what a person still has to check.
