# Save and redact

A note saved from a chat is searchable, and secrets never reach disk or a reply.

## Sub-features

- `kb_save` stores a note.
- Redaction on saved notes and on captured transcripts.

## How to get to it (user POV)

- Ask an agent to "save this to the kb"; or let capture index a session that had a token in it.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcript.

- **Save.** `kb_save` with a fake token answers with a `kb-save:` path.
- **Read back.** `kb_query quokka`, `kb_get` of the note and of the transcript show `[REDACTED:github-token]`.
- **Bytes.** No file in the data dir (database, WAL, shm) holds the raw token; the same scan finds the note's words.

## Gotchas

- The scan counts only because it also finds stored words. If storage becomes compressed or encrypted, it fails.
- The note's path is a hash of title and text, so it is the same on every run.
