import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import { getDoc, upsertDoc } from "./store.js";
import { CHAT } from "./adapters/claude-chat.js";
import { search } from "./search.js";
import { formatHits, truncate } from "./format.js";
import { scanConflicts, tagKind } from "./judge.js";
import { redact } from "./redact.js";
import { describeHit, findResume, forkCommand, handoffPrompt } from "./resume.js";
import { graphPath, graphStats, queryGraph } from "./graph.js";

const CHAT_URL = /^https:\/\/claude\.ai\/chat\/[0-9a-f-]{36}$/;
const text = (t) => ({ content: [{ type: "text", text: t }] });
const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));

export function createServer(db, { judges = null } = {}) {
  const server = new McpServer({ name: "agent-kb", version });

  server.registerTool(
    "kb_query",
    {
      description:
        "Search the user's personal knowledge base of past agent sessions and notes. " +
        "Use before asking the user for context they may have discussed before. Words are ANDed.",
      inputSchema: {
        query: z.string().min(1).describe("Search words, e.g. a ticket id, file name or topic"),
        limit: z.number().int().min(1).max(50).optional().describe("Max hits, default 10"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit }) => text(formatHits(search(db, query, { limit }))),
  );

  server.registerTool(
    "kb_graph",
    {
      description:
        "Traverse the knowledge base's entity graph: a Jira ticket, PR, repo or Confluence page and its neighbours. " +
        "Use for 'which PRs touch this ticket', 'what else is in this repo', 'how are these two related'.",
      inputSchema: {
        ref: z.string().min(1).describe("Entity: CH-58201, ticket:CH-58201, Policies, repo:Policies, pr:acme/Policies#3628; or 'stats'"),
        to: z.string().optional().describe("Second entity: return the shortest link between the two instead"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ ref, to }) => {
      if (ref.trim().toLowerCase() === "stats") {
        const s = graphStats(db);
        return text(
          `entities:\n${s.entities.map((e) => `  ${e.etype}: ${e.n}`).join("\n") || "  (empty — run agent-kb graph build)"}\n` +
            `edges:\n${s.edges.map((e) => `  ${e.rel}: ${e.n} (weight ${e.w})`).join("\n")}`,
        );
      }
      if (to) {
        const path = graphPath(db, ref, to);
        return text(path ? `path (${path.length - 1} hops): ${path.join(" → ")}` : `No link up to 3 hops between ${ref} and ${to}.`);
      }
      const r = queryGraph(db, ref);
      if (!r) return { ...text(`No entity ${ref}. Build the graph with: agent-kb graph build`), isError: true };
      const around = Object.entries(r.neighbours)
        .map(([kind, list]) => `  ${kind} (${list.length}): ${list.slice(0, 10).map((n) => n.label).join(", ")}`)
        .join("\n");
      const about = r.docs.map((d) => `  - ${d.source_path} [${d.source_type}]`).join("\n");
      return text(`${r.id} — ${r.ndocs} docs${around ? `\nnearby:\n${around}` : ""}${about ? `\ndocs about it:\n${about}` : ""}`);
    },
  );

  server.registerTool(
    "kb_get",
    {
      description: "Fetch one knowledge-base document in full by the path a kb_query hit printed.",
      inputSchema: {
        path: z.string().min(1),
        max_chars: z.number().int().min(200).max(200_000).optional().describe("Truncate, default 20000"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ path, max_chars = 20_000 }) => {
      const d = getDoc(db, path);
      if (!d) return { ...text(`No document at ${path}`), isError: true };
      return text(`[${d.tier}/${d.source_type}] ${d.title ?? d.source_path}\n\n${truncate(d.content, max_chars)}`);
    },
  );

  server.registerTool(
    "kb_resume",
    {
      description:
        "Find a past session by what it was about and return the shell command that resumes it. " +
        "Nothing is run; give the command to the user. Deleted, Cowork and chat sessions say what to do instead.",
      inputSchema: { query: z.string().min(1).describe("Search words, e.g. a ticket id or topic") },
      annotations: { readOnlyHint: true },
    },
    async ({ query }) => {
      const r = findResume(db, query);
      if (!r) return text("No matches.");
      return text(`${describeHit(r.hit)}\n${r.cmd ? `resume: ${r.cmd}` : r.why}`);
    },
  );

  server.registerTool(
    "kb_fork",
    {
      description:
        "Build a handoff prompt from a past session's notes (summary, transcript path, a re-check-live-state warning) " +
        'to start a fresh session from. With to="claude" it also writes the prompt to a temp file and returns a command ' +
        "that starts a new claude session in the original folder with it. Nothing is run.",
      inputSchema: {
        query: z.string().min(1).describe("Search words, e.g. a ticket id or topic"),
        to: z.string().min(1).optional().describe('Target harness; only "claude" gets a start command, others the prompt alone'),
      },
    },
    async ({ query, to }) => {
      const hit = search(db, query, { limit: 1 })[0];
      if (!hit) return text("No matches.");
      const prompt = handoffPrompt(db, hit);
      const start = to === "claude" ? forkCommand(db, hit, prompt) : null;
      return text(`${describeHit(hit)}\n${start ? `start: ${start.cmd}\n${start.warning ? `warning: ${start.warning}\n` : ""}` : ""}\n${prompt}`);
    },
  );

  server.registerTool(
    "kb_save",
    {
      description:
        "Save a note about the current conversation to the user's knowledge base, when the user asks " +
        '("save this to kb") or their instructions say to. Write the note yourself: decisions, facts worth ' +
        "keeping, open questions. Secrets are removed before it is stored.",
      inputSchema: {
        title: z.string().min(1).max(200).describe("A short name for the conversation"),
        note: z.string().min(1).max(50_000).describe("The note: what was decided and learned, in a few bullets"),
        chat_url: z.string().regex(CHAT_URL).optional().describe("This chat's https://claude.ai/chat/<id> address, if known"),
      },
    },
    async ({ title, note, chat_url }) => {
      // one saved note per chat (a later save replaces it); without a URL, one per distinct note
      const sourcePath = chat_url ? `${chat_url}#saved` : `kb-save:${crypto.createHash("sha256").update(JSON.stringify([title, note])).digest("hex").slice(0, 16)}`;
      // the same note text again: nothing to tag or re-scan (a re-scan would revive a dismissed conflict); a new title is just stored
      const prev = getDoc(db, sourcePath);
      if (prev && prev.content === redact(note).text) {
        if (prev.title === redact(title).text) return text(`Already saved in the knowledge base as ${sourcePath}`);
        upsertDoc(db, { source_path: sourcePath, source_type: CHAT, tier: prev.tier, title, content: note, event_ts: Date.now(), resume_cmd: chat_url ?? null });
        return text(`Saved to the knowledge base as ${sourcePath}`);
      }
      judges?.refresh();
      const kind = await tagKind(judges, note);
      upsertDoc(db, { source_path: sourcePath, source_type: CHAT, tier: kind.tier, title, content: note, event_ts: Date.now(), resume_cmd: chat_url ?? null });
      if (kind.judgment) judges.log("kind", [sourcePath], kind.judgment, { acted: judges.acts("kind") });
      await scanConflicts(db, judges, sourcePath).catch(() => {});
      return text(`Saved to the knowledge base as ${sourcePath}`);
    },
  );

  return server;
}
