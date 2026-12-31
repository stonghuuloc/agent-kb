# Recall hooks

A new Claude Code session, and each prompt, is given matching memory.

## Sub-features

- `SessionStart`: recent sessions of the folder, and a one-time setup hint.
- `UserPromptSubmit`: notes matching the prompt.

## How to get to it (user POV)

- Automatic, through the plugin's hooks.

## Driving it with verify.sh

Preconditions: `capture-search` indexed the transcripts.

- **Run as declared.** Each command comes from `hooks/hooks.json` and runs through `hooks/run.sh`, within its timeout.
- **Right memory.** The folder's own sessions, not other folders'; a relevant prompt gets the note.
- **Nothing else.** No memory for an unrelated prompt, another project, the two `off` switches, bad input, or no database
  (which a hook must not create).

## Gotchas

- Hooks always exit 0, so only the output proves anything.
