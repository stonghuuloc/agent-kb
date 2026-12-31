# Resume and fork

Find a past session by topic and continue it.

## Sub-features

- `kb_resume` / `agent-kb resume`.
- `kb_fork` / `agent-kb fork`.
- A deleted transcript is no longer resumable.

## How to get to it (user POV)

- "Resume the session about X", or `agent-kb resume X` in a terminal.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcripts.

- **Run it.** The printed command is run in `sh` with a stand-in `claude`, which reports its folder, config folder and
  arguments. Checked for a folder with a space, and one with a quote under the second config folder.
- **Fork.** The start command hands the new session the prompts of the old one.
- **Delete.** Remove a transcript, `sweep`: no resume command, notes still searchable.

## Gotchas

- The real `claude` never starts, so what it does with the command is not proven.
