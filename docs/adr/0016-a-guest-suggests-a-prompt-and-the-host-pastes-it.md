# A guest suggests a prompt, and the host pastes it

An approved guest can send the host a suggestion from the guest page. The host reads it in the panel, presses **Copy**, and pastes it in the terminal. The plugin puts text on the clipboard and never types, so the manifest asks for no new access and ADR 0004 still holds.

No guest had asked to write when this was built. Suggestions cost no new access, so they show whether guests want to take part before the plugin asks every host for `terminal:send`.

The host's reading is the only check on what a suggestion does. These rules make sure that the host pastes what they read:

- **A suggestion is one line with nothing hidden.** Whitespace becomes single spaces. Control characters, format characters and the characters that Unicode draws as nothing are removed (`cleanSuggestion` in `src/share.ts`). So a paste cannot press Enter or start an escape sequence, and the clipboard holds no text that the panel does not show.
- **A guest has one slot, and cannot replace a suggestion that waits.** The guest sends the next one only after the host has copied or dismissed the first. A guest cannot fill the panel.
- **Copy names a suggestion, not a guest.** A suggestion never changes its text, and each one gets a random id. A press on a suggestion that is gone copies nothing.
- **Copy waits for a second after a row of the panel's list came or went** (`Share.textToCopy`). The list holds the requests to join and the suggestions. A guest can change it at any moment, with the next suggestion after one that was copied or with a request to join, and the rows under the host's pointer then move. Without the wait, the second press of a double click would copy a text that the host did not choose. **Dismiss** waits too, as **Approve** and **Deny** do (ADR 0005). Only **Copy** says so, because the host would otherwise paste what the clipboard held before.
- **The text shows in the panel only.** The notification names the guest. The log, the status bar and the notification never hold the text.

## Considered Options

- **Ask for `terminal:send`, and type a suggestion that the host approves**: the host presses once and pastes nothing. But every host must approve the new access, also those who want guests to watch only, and the plugin could then type in every terminal, local and SSH. Orca asks for that approval again, and a later version cannot take it back from hosts who gave it.
- **Let a guest send several suggestions**: a guest could fill the host's panel, so it needs a rate limit and a way to order and remove what waits. One slot needs neither.
- **Keep the line breaks**: a pasted line break runs the line in a shell that has no bracketed paste. The host would have to check how the panel draws each one.
- **Let Copy name the guest**: the guest could then change the text between the host's reading and the press.

## Consequences

- **A prompt of several lines arrives as one line.**
- **The host can still paste a harmful command.** The rules keep the text honest, not safe.
- **A guest cannot take a suggestion back**, and waits until the host acts on it.
- **In a busy share the host presses Copy twice.** Each request to join and each new suggestion starts the second again.
- **An emoji made of joined parts comes apart**, and a script that needs a zero-width joiner loses it. A guest's name is cleaned the same way.
- **The page counts 500 UTF-16 units and the server 500 code points.** A guest can type 250 emoji where the server would take 500.
- **A guest who was away when the host acted is not told.** The form is free again on return.
- **If hosts want one press, `terminal:send` is the next step.** It is a new decision, and it changes the access that the manifest asks for.
