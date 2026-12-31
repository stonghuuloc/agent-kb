# Capture and search

A session on disk is indexed, then found by an agent or in the terminal.

## Sub-features

- `backfill` indexes new and grown transcripts.
- `kb_query` / `kb_get`, `agent-kb search` / `get`.
- `agent-kb index` for your own rules files.

## How to get to it (user POV)

- The sweeper or `agent-kb backfill` picks sessions up; an agent calls `kb_query`, then `kb_get`.

## Driving it with verify.sh

Preconditions: empty data dir, the baseline transcripts.

- **Index.** `backfill` indexes 4; `kb.sqlite` is in the isolated data dir; `tools/list` has the 6 `kb_*` tools.
- **Find and not find.** Each query returns its own session only; two words from different sessions find nothing;
  `limit` is honoured; a missing document is an error.
- **Grow.** Append a prompt, `backfill` again, the new words are found.
- **Own files.** `index` makes `~/.claude/CLAUDE.md` searchable.

## Gotchas

- A new or removed tool changes `TOOLS` in `drive.mjs` (and `manifest.json`).
