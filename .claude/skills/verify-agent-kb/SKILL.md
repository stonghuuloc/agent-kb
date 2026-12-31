---
name: verify-agent-kb
description: Prove a change to agent-kb works by driving its MCP server (started as .mcp.json starts it), CLI, the four hooks in hooks.json and Obsidian sync on an empty, sandboxed data folder. Use after a change under src/, bin/ or hooks/, and before calling such a change done; see "Not covered" first. macOS only.
---

# Verify agent-kb

One command drives the code in this worktree, never the installed plugin and never your own knowledge base.

```sh
npm ci --ignore-scripts                              # once per fresh worktree
.claude/skills/verify-agent-kb/verify.sh             # drive the 7 features, about 20s
.claude/skills/verify-agent-kb/verify.sh --self-test # also prove broken copies are caught, about 2 min
```

The drive runs a copy of this worktree inside its temp folder, set up like an installed plugin (dependencies linked,
install marker in place). The MCP server comes from `.mcp.json` through `hooks/launch.cjs`, the hooks from
`hooks/hooks.json` through `hooks/run.sh`. The CLI (`bin/agent-kb.js`) is driven directly.

## Launch

`verify.sh` makes one `mktemp` folder, gives each drive its own empty `HOME`, data dir, `TMPDIR` and vault inside it,
clears the environment (`env -i`) and runs `drive.mjs` under `sandbox-exec`: no network, writes only inside the folder,
and no reading of your home folder's files except this repo and the Node install (so not the live knowledge base, agent
config or notes). `AGENT_KB_HOME`, `AGENT_KB_VAULT` and `CLAUDE_CONFIG_DIR` from your shell are denied too, symlinks
resolved. No model is called: a script stands in for the `claude` CLI.

## Doctor

Run `verify.sh --doctor` first when anything looks off. It checks macOS, Node, `/usr/bin/python3`, dependencies, every
read and write deny, and that leftover processes can be told apart; it drives nothing. `REFUSED: …` with exit 2 means
nothing of agent-kb was started. A shell that is already sandboxed cannot start a second sandbox: run it outside that
sandbox, never remove the guard.

## Drive

Each feature prints one `PASS name: …` or `FAIL name: …` line. The recipes are in [`features/`](features/README.md).
To cover a change, add assertions to that feature's function in `drive.mjs`; to cover a new feature, add a function and
a feature file. Assert what a user would notice, and the case that must *not* happen: a check that only sees that
something came back passes on broken code. Never weaken an assertion to make a change pass.

`--self-test` drives an unbroken copy (must pass), then four broken ones, each of which must fail at a named feature:
redaction off (`save-redact`), search finds nothing (`capture-search`), hooks exit at once (`recall-hooks`), a grown
session is not re-read (`capture-search`). A mutation stops the run if its text does not occur exactly once.

## Evidence

The last lines name it: `/tmp/agent-kb-verify-evidence/<run>/<drive>/`. `<drive>` is `main`, or `control`, `redact`,
`search`, `hooks` and `reindex` for the self-test. It holds `drive.log`, one transcript of calls and replies per feature,
what was sent to the stand-in model, the vault notes and the server's stderr if it wrote any. Fake secrets are masked
in the transcripts. Quote the `PASS` / `FAIL` lines and the exit code.

## Cleanup

Automatic, also after a failure or Ctrl-C. A process left under the run's sandbox is listed, killed and fails the run,
whatever its arguments, folder or environment. It is recognised by what only that sandbox allows: writing in the run's
temp folder but not one file in it. Until the run has proven that test on your machine, it stops nothing but its own two
probes.
Then the evidence is copied out and the run's own temp folder removed. Evidence stays; delete it by hand when you are
done. Runs do not share anything, so two can run at once.

## Not covered

- Real model calls: summary quality, the `api` summarizer, judging, `distill`, `summarize`.
- `backfill-remote` (network), `prune`, `import`, `import-kb`, `resume` shell integration (`shell-init`), `eval`,
  `pin`, `label`, `dismiss`, `conflicts`.
- Desktop Code tab titles and Cowork sessions.
- The server's repeating 15-minute sweep: only its first run is driven.
- In `hooks/`: the first-start `npm ci`, its lock, and the too-old-Node paths of `launch.cjs` and `run.sh`.
- The `.mcpb` bundle, `manifest.json`, `.claude-plugin/` and `commands/`.
- A real Claude Code session, an existing database from an older version, Linux and Windows.

`npm test` is separate: run it too, without `AGENT_KB_SWEEP` set.
