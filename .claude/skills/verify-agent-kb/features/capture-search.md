# Capture and search

A session transcript on disk is indexed, then found by an agent or in the terminal.

## Sub-features

- `backfill` indexes transcripts.
- `kb_query` / `kb_get` search and read over MCP.
- `agent-kb search` searches in the terminal.

## How to get to it (user POV)

- The sweeper or `agent-kb backfill` picks sessions up; an agent calls `kb_query`, then `kb_get`.

## Driving it with verify.sh

Preconditions: empty data dir, one transcript.

- **Index.** CLI `backfill` prints `1 indexed, … 0 failed`; `kb.sqlite` appears in the isolated data dir.
- **Connect.** MCP `tools/list` returns the 6 `kb_*` tools.
- **Find.** `kb_query zebrafish` shows the session; `kb_query platypus` answers `No matches.`
- **Read.** `kb_get <path>` returns the prompt text; CLI `search zebrafish` finds it too.

## Gotchas

- A new or removed tool changes `TOOLS` in `drive.mjs` (and `manifest.json`).
- The background sweeper is off, so nothing is indexed without `backfill`.
