// usage (through verify.sh only): drive.mjs <source root under test> <run folder>
// Drives agent-kb over MCP stdio and the CLI, one PASS/FAIL line per feature.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [src, root] = process.argv.slice(2);
const { HOME, AGENT_KB_HOME, TMPDIR } = process.env;
// never run outside the isolated environment verify.sh builds
assert.ok(root && [HOME, AGENT_KB_HOME, TMPDIR].every((p) => p?.startsWith(root + path.sep)), "run through verify.sh");

const vault = path.join(root, "vault");
const evidence = path.join(root, "evidence");
const project = path.join(HOME, ".claude", "projects", "-work-app");
const transcript = path.join(project, "s1.jsonl");
const TOOLS = ["kb_fork", "kb_get", "kb_graph", "kb_query", "kb_resume", "kb_save"];
// built at run time, so the repo holds nothing that looks like a secret
const TOKEN = "ghp_" + "Zq7".repeat(12);

const record = (type, text, minute) =>
  JSON.stringify({ type, sessionId: "s1", cwd: "/work/app", timestamp: `2026-11-01T10:0${minute}:00Z`, message: { role: type, content: text } });
fs.mkdirSync(project, { recursive: true });
fs.writeFileSync(
  transcript,
  [
    record("user", "DEMO-99999 fix the zebrafish login flake, clock skew in token expiry", 0),
    record("assistant", [{ type: "text", text: "Root cause is clock skew." }], 1),
    record("user", `rotate the narwhal deploy token ${TOKEN} afterwards`, 2),
  ].join("\n") + "\n",
);

let log = [];
const note = (label, value) => log.push(`$ ${label}\n${String(value).trimEnd()}\n`);

function cli(args, { input, env } = {}) {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(src, "bin", "agent-kb.js"), ...args, ...(args[0] === "hook" ? [root] : [])], {
    env: { ...process.env, ...env },
    input,
    encoding: "utf8",
    timeout: 60_000,
  });
  note(`agent-kb ${args.join(" ")}${input ? ` <<< ${input}` : ""}`, `${r.stdout}${r.stderr}[exit ${r.status}]`);
  assert.equal(r.status, 0, `agent-kb ${args[0]} exited ${r.status}`);
  return r.stdout;
}

let client;
async function connect() {
  if (client) return client;
  const transport = new StdioClientTransport({
    command: process.execPath,
    // the server ignores extra arguments; the run folder lets verify.sh find leftover processes
    args: ["--disable-warning=ExperimentalWarning", path.join(src, "src", "server.js"), root],
    env: { ...process.env },
    stderr: "pipe",
  });
  transport.stderr.on("data", (d) => fs.appendFileSync(path.join(evidence, "server.stderr.log"), d));
  const c = new Client({ name: "verify-agent-kb", version: "0" });
  await c.connect(transport);
  return (client = c);
}

async function tool(name, args) {
  const r = await (await connect()).callTool({ name, arguments: args });
  const text = r.content[0].text;
  note(`mcp ${name} ${JSON.stringify(args).replaceAll(TOKEN, "<fake token>")}`, text);
  assert.ok(!r.isError, `${name} returned an error: ${text}`);
  return text;
}

/** Files under `dir` whose bytes contain `needle`. */
function holding(dir, needle) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => fs.readFileSync(f).includes(needle));
}

const features = {
  async "capture-search"() {
    assert.match(cli(["backfill"]), /^1 indexed, 0 unchanged, 0 empty, 0 failed/);
    const { tools } = await (await connect()).listTools();
    const names = tools.map((t) => t.name).sort();
    note("mcp tools/list", names.join(" "));
    assert.deepEqual(names, TOOLS);
    assert.ok(fs.existsSync(path.join(AGENT_KB_HOME, "kb.sqlite")), "no kb.sqlite in the isolated data dir");
    assert.match(await tool("kb_query", { query: "zebrafish" }), /DEMO-99999 fix the zebrafish login flake/);
    assert.equal(await tool("kb_query", { query: "platypus" }), "No matches.");
    assert.match(await tool("kb_get", { path: transcript }), /clock skew in token expiry/);
    assert.match(cli(["search", "zebrafish"]), /zebrafish/);
    return `1 transcript indexed; kb_query, kb_get and CLI search return it; ${names.length} tools`;
  },

  async "save-redact"() {
    const saved = await tool("kb_save", { title: "verify canary", note: `quokka rollout used ${TOKEN}` });
    const key = /kb-save:[0-9a-f]{16}/.exec(saved)?.[0];
    assert.ok(key, "kb_save printed no path");
    for (const reply of [await tool("kb_query", { query: "quokka" }), await tool("kb_get", { path: key }), await tool("kb_get", { path: transcript })]) {
      assert.ok(!reply.includes(TOKEN), "the raw token is in a tool reply");
      assert.match(reply, /\[REDACTED:github-token\]/);
    }
    // the scan must be able to see stored text, or finding no token would prove nothing
    const seen = holding(AGENT_KB_HOME, "quokka");
    assert.ok(seen.length, "the byte scan cannot see the saved note in the data dir");
    assert.deepEqual(holding(AGENT_KB_HOME, TOKEN), [], "the raw token is in the database files");
    note("byte scan of the data dir", `files holding the note: ${seen.map((f) => path.basename(f)).join(" ")}\nfiles holding the raw token: none`);
    fs.writeFileSync(path.join(evidence, "saved-path.txt"), key + "\n");
    return `${key} redacted in replies; raw token in none of the database files (${seen.length} hold the note)`;
  },

  async "resume-fork"() {
    assert.match(await tool("kb_resume", { query: "zebrafish" }), /resume: cd \/work\/app && claude --resume s1$/);
    assert.equal(cli(["resume", "zebrafish"]).trim(), "cd /work/app && claude --resume s1");
    const forked = await tool("kb_fork", { query: "zebrafish", to: "claude" });
    const file = /start: cd \/work\/app && claude "\$\(cat '?([^')]+handoff\.md)'?\)"/.exec(forked)?.[1];
    assert.ok(file, "kb_fork printed no start command");
    assert.ok(file.startsWith(TMPDIR), `handoff written outside TMPDIR: ${file}`);
    assert.match(fs.readFileSync(file, "utf8"), /zebrafish/);
    fs.copyFileSync(file, path.join(evidence, "handoff.md"));
    return "resume command and handoff file are right";
  },

  async "recall-hooks"() {
    const context = (hook, input) => {
      const out = cli(["hook", hook], { input: JSON.stringify(input) });
      return out ? JSON.parse(out).hookSpecificOutput.additionalContext : "";
    };
    const start = context("session-start", { cwd: "/work/app" });
    assert.match(start, /recent sessions in this folder/);
    assert.match(start, /zebrafish/);
    assert.match(context("user-prompt", { cwd: "/work/app", prompt: "why does the zebrafish login flake" }), /zebrafish login flake/);
    assert.equal(context("user-prompt", { cwd: "/work/other", prompt: "why does the zebrafish login flake" }), "");
    return "session-start and user-prompt inject the session; another project gets nothing";
  },

  async obsidian() {
    fs.writeFileSync(path.join(vault, "pelican.md"), "# Pelican cutover\n\nThe pelican cutover waits for the billing freeze.\n");
    const env = { AGENT_KB_VAULT: vault };
    assert.match(cli(["obsidian", "sync"], { env }), /in:\s+1 indexed/);
    const sessions = path.join(vault, "agent-kb", "sessions");
    const written = fs.readdirSync(sessions).filter((f) => f.includes("zebrafish"));
    assert.equal(written.length, 1, "no session note in the vault");
    assert.match(await tool("kb_query", { query: "pelican cutover" }), /pelican\.md/);
    assert.deepEqual(holding(vault, TOKEN), [], "the raw token is in the vault");
    fs.cpSync(vault, path.join(evidence, "vault"), { recursive: true });
    return `session note written; the hand-written vault note is searchable`;
  },
};

let failed = 0;
for (const [i, [name, run]] of Object.entries(features).entries()) {
  log = [];
  let line;
  try {
    line = `PASS ${name}: ${await run()}`;
  } catch (e) {
    failed++;
    line = `FAIL ${name}: ${e.message.split("\n")[0].replaceAll(TOKEN, "<fake token>")}`;
  }
  console.log(line);
  fs.writeFileSync(path.join(evidence, `${i + 1}-${name}.txt`), [...log, line].join("\n").replaceAll(TOKEN, "<fake token>") + "\n");
}
await client?.close();
console.log(`${Object.keys(features).length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
