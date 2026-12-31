# Obsidian sync

Sessions are written into a vault, and your own vault notes become searchable.

## Sub-features

- Notes out: `<vault>/agent-kb/sessions/`, daily notes.
- Notes in: your Markdown in the vault.

## How to get to it (user POV)

- Set `AGENT_KB_VAULT`; the sweep syncs, or run `agent-kb obsidian sync`.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcripts; the run's own empty vault.

- **Out.** Session notes have the prompts in their body; a daily note links them.
- **In.** A hand-written note is found and readable, also after you edit it; agent-kb's own notes are not indexed back.
- **Yours stays.** Edit a note and delete another, sync again: the edit survives, the deleted note stays deleted, an
  untouched note is updated.
- **Redaction.** No file in the vault holds a raw secret.

## Gotchas

- The second sync must have something new to write, or "edit survives" proves nothing.
