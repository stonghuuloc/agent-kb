# Resume and fork

Find a past session by topic and get the command that continues it.

## Sub-features

- `kb_resume` / `agent-kb resume` give the resume command.
- `kb_fork` with `to: claude` writes a handoff file and gives a start command.

## How to get to it (user POV)

- "Resume the session about X", or `agent-kb resume X` in a terminal.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcript.

- **Resume.** MCP and CLI both give `cd /work/app && claude --resume s1`.
- **Fork.** The start command reads a `handoff.md` under the run's `TMPDIR` that mentions the topic.

## Gotchas

- Nothing is run: the commands are only checked as text. No `claude` process starts.
