---
name: verify-agent-kb
description: Prove a change to agent-kb works by driving its real MCP server, CLI, hooks and Obsidian sync on an empty, sandboxed data folder. Use after any change under src/, bin/ or hooks/, and before calling such a change done. macOS only.
---

# Verify agent-kb

One command drives the code in this worktree, never the installed plugin and never your own knowledge base.

```sh
npm ci --ignore-scripts                              # once per fresh worktree
.claude/skills/verify-agent-kb/verify.sh             # drive the 5 features
.claude/skills/verify-agent-kb/verify.sh --self-test # also prove broken copies are caught
```

The primary surface is the MCP server (`src/server.js`, stdio, what agents use). The CLI (`bin/agent-kb.js`) is second.

## Launch

`verify.sh` makes one `mktemp` folder, gives each drive its own empty `HOME`, data dir, `TMPDIR` and vault inside it,
clears the environment (`env -i`), turns background sweeps off and runs `drive.mjs` under `sandbox-exec`:
no network, writes only inside the folder, and no reading of your home folder's files except this repo and the Node
install (so not the live knowledge base, agent config or notes). No server stays running; the drive starts and closes
its own.

## Doctor

Run `verify.sh --doctor` first when anything looks off. It checks macOS, Node, dependencies and the guard, and drives
nothing. `REFUSED: …` with exit 2 means nothing of agent-kb was started. A shell that is already sandboxed cannot
start a second sandbox: run it outside that sandbox, never remove the guard.

## Drive

Each feature prints one `PASS name: …` or `FAIL name: …` line. The recipes are in [`features/`](features/README.md).
To cover a change, add assertions to that feature's function in `drive.mjs`; to cover a new feature, add a function and
a feature file. Never weaken an assertion to make a change pass.

`--self-test` drives an unbroken copy (must pass), then a copy whose `redact()` passes text through (must fail at
`save-redact`) and one whose `search()` finds nothing (must fail at `capture-search`). The mutation stops the run if it
matches anything but exactly one function.

## Evidence

The last lines name it: `/tmp/agent-kb-verify-evidence/<run>/<drive>/`. `<drive>` is `main`, or `control`, `redact`
and `search` for the self-test. It holds `drive.log`, one transcript of calls and replies per feature, the handoff
file, the vault notes and the server's stderr if it wrote any. Quote the `PASS` / `FAIL` lines and the exit code.

## Cleanup

Automatic, also after a failure or Ctrl-C: it fails the run if a process of the run is still alive, copies the evidence
out, then removes only its own temp folder. Evidence stays; delete it by hand when you are done. Runs do not share
anything, so two can run at once.

## Not covered

Summaries and any model call, `backfill-remote` (network), `prune`, Claude data import, Cowork and Desktop sources,
the `.mcpb` bundle and first-start install (`scripts/smoke-launch.mjs` covers launch), a real Claude Code session
(hooks are driven through `bin/agent-kb.js hook`), Linux and Windows. `npm test` is separate: run it too, without
`AGENT_KB_SWEEP` set.
