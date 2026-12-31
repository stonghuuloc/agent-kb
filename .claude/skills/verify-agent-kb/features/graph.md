# Ticket graph

Tickets named in sessions link those sessions and each other.

## Sub-features

- `kb_graph`: one ticket, the path between two, `stats`.
- `agent-kb graph build` / `query`, concept notes.

## How to get to it (user POV)

- "What else touches this ticket?"; set `AGENT_KB_JIRA_KEYS` to your project keys.

## Driving it with verify.sh

Preconditions: `s1` names `DEMO-99999` and `DEMO-88888`; the run sets `AGENT_KB_JIRA_KEYS=DEMO`.

- **Build.** `graph build` with a vault writes a concept note for the ticket.
- **Ask.** `kb_graph` links the ticket to the session and to the other ticket; an unknown ticket is an error.

## Gotchas

- Without the key list no ticket is recognised.
