# Obsidian sync

Sessions are written into a vault as notes, and the user's own vault notes become searchable.

## Sub-features

- Notes out: `<vault>/agent-kb/sessions/`.
- Notes in: hand-written Markdown in the vault.

## How to get to it (user POV)

- Set `AGENT_KB_VAULT`; the sweep syncs, or run `agent-kb obsidian sync`.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcript; the run's own empty vault.

- **Sync.** Add `pelican.md`, run `obsidian sync`: it prints `in: 1 indexed` and writes one zebrafish session note.
- **Find.** `kb_query "pelican cutover"` returns the vault note.
- **Redaction.** No file in the vault holds the raw token.

## Gotchas

- `AGENT_KB_VAULT` is set for that one command only; the other features run without a vault.
