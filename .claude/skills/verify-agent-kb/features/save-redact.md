# Save and redact

A note saved from a chat is searchable, and secrets never reach disk or a reply.

## Sub-features

- `kb_save` stores a note; one per chat URL.
- Redaction of saved notes and captured transcripts.

## How to get to it (user POV)

- Ask an agent to "save this to the kb"; or let capture index a session that had a secret in it.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcripts.

- **Save.** A note with a secret title and six secrets keeps its ordinary words and shows `[REDACTED:…]`.
- **Keep apart.** A second note does not replace the first; saving the same chat again drops the old text.
- **Bytes.** No file in the data dir holds any raw secret; the same scan finds the note's words.

## Gotchas

- The byte scan counts only because it also finds stored words. If storage becomes compressed, it fails.
- A new redaction rule needs a row in `SECRETS`, or nothing here guards it.
