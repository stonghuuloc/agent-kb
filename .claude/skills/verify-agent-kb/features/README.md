# agent-kb verification map

The user-facing behaviour `verify.sh` proves. Read the file for the feature your change touches.

| Feature | File | What a user gets |
|---|---|---|
| `capture-search` | [capture-search.md](capture-search.md) | past sessions are indexed and found |
| `save-redact` | [save-redact.md](save-redact.md) | a saved note is kept without its secrets |
| `resume-fork` | [resume-fork.md](resume-fork.md) | a past session can be continued |
| `recall-hooks` | [recall-hooks.md](recall-hooks.md) | a new session is told what happened before |
| `obsidian` | [obsidian.md](obsidian.md) | notes go to the vault and vault notes come back |
| `graph` | [graph.md](graph.md) | tickets link sessions together |
| `background` | [background.md](background.md) | sessions are picked up and summarized without being asked |

Baseline: `drive.mjs` writes four transcripts into the empty `HOME`: `s1` in `work/my app` ("zebrafish", six kinds of
fake secret built at run time), `s2` and `s4` in `work/other` ("walrus", "manatee"), `s3` in `work/it's tools` under a
second Claude config folder ("axolotl"). The folder names need shell quoting on purpose. Features run in the order above
and share that run's database, so `capture-search` indexes for all of them.

After every feature, its whole output is searched for the fake secrets.
