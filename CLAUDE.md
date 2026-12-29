# Live Session Share

## Pull requests

Every pull request description has a `## Reversibility` section, placed after `## Blast Radius`. Put this rule in the brief of any agent that opens a pull request.

- **Two-way door.** Write one line that says how to undo the change, such as "Two-way. Revert the PR."
- **One-way door.** Say what cannot be undone, why, and what was done to reduce the risk. A change is one-way when a revert does not restore the earlier state. Examples are a released plugin version, a change to the access the manifest asks for, deleted data, and anything guests or hosts have already received.
