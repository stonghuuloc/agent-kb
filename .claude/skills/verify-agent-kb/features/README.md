# agent-kb verification map

The user-facing behaviour `verify.sh` proves. Read the file for the feature your change touches.

| Feature | File | What a user gets |
|---|---|---|
| `capture-search` | [capture-search.md](capture-search.md) | past sessions are indexed and found |
| `save-redact` | [save-redact.md](save-redact.md) | a saved note is kept without its secrets |
| `resume-fork` | [resume-fork.md](resume-fork.md) | a past session can be continued |
| `recall-hooks` | [recall-hooks.md](recall-hooks.md) | a new session is told what happened before |
| `obsidian` | [obsidian.md](obsidian.md) | notes go to the vault and vault notes come back |

Baseline: `drive.mjs` writes one transcript (`s1`, folder `/work/app`, topic "zebrafish login flake", one fake GitHub
token built at run time) into the empty `HOME`. Features run in the order above and share that run's database, so
`capture-search` indexes for all of them.
