# Background capture and summaries

Sessions are picked up and summarized without anyone asking.

## Sub-features

- The MCP server's own sweep.
- Plugin settings reaching the server and hooks.
- `SessionEnd` and `PreCompact` summaries.

## How to get to it (user POV)

- Nothing to do: it happens while you work.

## Driving it with verify.sh

Preconditions: background sweeps on for this feature only; a script stands in for the `claude` CLI.

- **Sweep.** A second server, with the vault given as a plugin setting, indexes a new session and writes its note.
- **Summaries.** `SessionEnd` and `PreCompact` each store a summary; `kb_fork` hands it on.
- **Model input.** What the stand-in received holds no raw secret.

## Gotchas

- The first sweep starts 10s after the server, so this feature is the slow one.
- The stand-in proves the plumbing, not the quality of a summary.
