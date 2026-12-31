# Recall hooks

A new Claude Code session is given recent sessions for its folder, and a prompt is given matching notes.

## Sub-features

- `hook session-start`: recent sessions of the folder.
- `hook user-prompt`: notes matching the prompt, own project only.

## How to get to it (user POV)

- Automatic, through the plugin's hooks, on session start and on each prompt.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcript.

- **Session start.** `hook session-start` with `{"cwd":"/work/app"}` on stdin lists the session.
- **Prompt.** `hook user-prompt` in `/work/app` returns it; the same prompt in `/work/other` returns nothing.

## Gotchas

- Hooks always exit 0, so only the output proves anything.
- `hooks/run.sh` does nothing without `node_modules/.agent-kb-ok`; the drive calls `bin/agent-kb.js hook` instead, so
  a change to `run.sh` or `hooks.json` is not covered.
