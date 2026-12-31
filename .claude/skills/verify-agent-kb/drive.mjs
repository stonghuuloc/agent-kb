// usage (through verify.sh only): drive.mjs <source root under test> <run folder>
// Drives agent-kb as an installed plugin would: the MCP server and hooks come from .mcp.json and hooks/hooks.json.
// One PASS/FAIL line per feature.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [src, root] = process.argv.slice(2);
const { HOME, AGENT_KB_HOME, TMPDIR } = process.env;
// never run outside the isolated environment verify.sh builds
assert.ok(root && [HOME, AGENT_KB_HOME, TMPDIR].every((p) => p?.startsWith(root + path.sep)), "run through verify.sh");

const evidence = path.join(root, "evidence");
const vault = path.join(root, "vault");
const TOOLS = ["kb_fork", "kb_get", "kb_graph", "kb_query", "kb_resume", "kb_save"];

// a copy that looks installed: the dependency marker is in place, so the launcher never runs npm
const plugin = path.join(root, "plugin");
for (const f of ["src", "bin", "hooks", "package.json", "package-lock.json", ".mcp.json"]) fs.cpSync(path.join(src, f), path.join(plugin, f), { recursive: true });
fs.mkdirSync(path.join(plugin, "node_modules"));
for (const f of fs.readdirSync(path.join(src, "node_modules"))) {
  if (!f.startsWith(".")) fs.symlinkSync(path.join(src, "node_modules", f), path.join(plugin, "node_modules", f));
}
fs.writeFileSync(path.join(plugin, "node_modules", ".agent-kb-ok"), "");

// secrets are built at run time, so the repo holds nothing that looks like one; `value` is what must never appear
const SECRETS = [
  ["GitHub token", "ghp_" + "Zq7".repeat(12)],
  ["second GitHub token", "ghp_" + "Kd4".repeat(12)],
  ["AWS key id", "AKIA" + "Q7RT2MZP".repeat(2)],
  ["assignment", "Vx9!" + "kTm3qLp8", (v) => `DB_PASSWORD=${v}`],
  ["flag", "Hn4" + "wRt8yKs2", (v) => `--password ${v}`],
  ["URL password", "s3cr" + "3tPw9Lm", (v) => `postgres://app:${v}@db.example.com/x`],
  ["passphrase", "Harbor 2031 " + "lantern", (v) => `password: ${v}`],
].map(([kind, value, wrap = (v) => v]) => ({ kind, value, line: wrap(value) }));
const secretText = SECRETS.map((s) => s.line).join("\n");
const masked = (text) => SECRETS.reduce((t, s) => t.replaceAll(s.value, `<fake ${s.kind}>`), String(text));
const noSecret = (text, where) => {
  for (const s of SECRETS) assert.ok(!text.includes(s.value), `raw ${s.kind} in ${where}`);
};

// --- fixtures: three folders that need shell quoting, two Claude config folders
const work = path.join(root, "work");
const APP = path.join(work, "my app");
const OTHER = path.join(work, "other");
const TOOLS_DIR = path.join(work, "it's tools");
const CONFIG = path.join(HOME, ".claude");
const CONFIG2 = path.join(HOME, "work config");
for (const d of [APP, OTHER, TOOLS_DIR]) fs.mkdirSync(d, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = CONFIG2;
process.env.AGENT_KB_JIRA_KEYS = "DEMO";

let minute = 10;
const record = (type, id, cwd, content) =>
  JSON.stringify({ type, sessionId: id, cwd, timestamp: `2026-11-01T10:${minute++}:00Z`, message: { role: type, content } });
const say = (id, cwd, text) => record("user", id, cwd, text);
const transcriptOf = (id, cwd, config = CONFIG) => path.join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"), `${id}.jsonl`);
function session(id, cwd, prompts, config = CONFIG) {
  const file = transcriptOf(id, cwd, config);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, prompts.map((p) => say(id, cwd, p) + "\n").join(""));
  return file;
}
const append = (file, id, cwd, text) => fs.appendFileSync(file, say(id, cwd, text) + "\n");

const s1 = session("s1", APP, ["DEMO-99999 fix the zebrafish login flake, clock skew, after DEMO-88888", `rotate the narwhal deploy token afterwards\n${secretText}`]);
const s2 = session("s2", OTHER, ["walrus invoice export is slow"]);
const s3 = session("s3", TOOLS_DIR, ["axolotl cache warmup for the tools folder"], CONFIG2);
const s4 = session("s4", OTHER, ["manatee report that will be deleted"]);

// stand-ins for the claude CLI: one records how a resume command starts it, one plays the summarizer
const stubs = path.join(root, "bin");
fs.mkdirSync(stubs);
fs.writeFileSync(path.join(stubs, "claude"), `#!/bin/sh\nprintf 'cwd=%s\\nconfig=%s\\n' "$PWD" "$CLAUDE_CONFIG_DIR"\nprintf 'arg=%s\\n' "$@"\n`, { mode: 0o755 });
const summarizer = path.join(stubs, "summarizer");
fs.writeFileSync(
  summarizer,
  `#!${process.execPath}\nlet input = "";\nprocess.stdin.on("data", (d) => (input += d)).on("end", () => {\n  require("fs").appendFileSync(${JSON.stringify(path.join(evidence, "model-input.txt"))}, input);\n  const marker = /marker-[a-z]+/.exec(input)?.[0] ?? "none";\n  console.log(JSON.stringify({ subtype: "success", result: "- kingfisher decision for " + marker }));\n});\n`,
  { mode: 0o755 },
);

let log = [];
const note = (label, value) => log.push(`$ ${label}\n${String(value).trimEnd()}\n`);

function cli(args, { env } = {}) {
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(plugin, "bin", "agent-kb.js"), ...args], {
    env: { ...process.env, ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  note(`agent-kb ${args.join(" ")}`, `${r.stdout}${r.stderr}[exit ${r.status}]`);
  assert.equal(r.status, 0, `agent-kb ${args[0]} exited ${r.status}`);
  return r.stdout;
}

/** Runs one hook exactly as hooks.json declares it, and returns the context it adds. */
function hook(event, input, env = {}) {
  const [{ command, timeout }] = JSON.parse(fs.readFileSync(path.join(plugin, "hooks", "hooks.json"), "utf8")).hooks[event][0].hooks;
  const stdin = typeof input === "string" ? input : JSON.stringify(input);
  const r = spawnSync("/bin/sh", ["-c", command], {
    env: { ...process.env, CLAUDE_PLUGIN_ROOT: plugin, ...env },
    input: stdin,
    encoding: "utf8",
    timeout: timeout * 1000,
  });
  note(`hook ${event} <<< ${stdin}`, `${r.stdout}${r.stderr}[exit ${r.status}]`);
  assert.equal(r.status, 0, `the ${event} hook exited ${r.status ?? r.signal}`);
  return r.stdout ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : "";
}

/** A client on the server .mcp.json starts, with the given plugin settings and environment. */
async function connect(settings = {}, env = process.env) {
  const spec = JSON.parse(fs.readFileSync(path.join(plugin, ".mcp.json"), "utf8")).mcpServers["agent-kb"];
  const values = { summarizer: "off", sources: "", vault_dir: "", vault_folder: "agent-kb", api_key: "", ...settings };
  const fill = (s) => s.replace("${CLAUDE_PLUGIN_ROOT}", plugin).replace(/\$\{user_config\.(\w+)\}/, (_, k) => values[k]);
  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args.map(fill),
    env: { ...env, ...Object.fromEntries(Object.entries(spec.env).map(([k, v]) => [k, fill(v)])) },
    stderr: "pipe",
  });
  transport.stderr.on("data", (d) => fs.appendFileSync(path.join(evidence, "server.stderr.log"), d));
  const client = new Client({ name: "verify-agent-kb", version: "0" });
  await client.connect(transport);
  return client;
}

let main;
async function call(name, args, client) {
  const r = await (client ?? (main ??= await connect())).callTool({ name, arguments: args });
  const text = r.content[0].text;
  note(`mcp ${name} ${JSON.stringify(args)}`, text);
  return { text, isError: Boolean(r.isError) };
}
async function tool(name, args, client) {
  const r = await call(name, args, client);
  assert.ok(!r.isError, `${name} returned an error: ${r.text}`);
  return r.text;
}
const query = (q, client) => tool("kb_query", { query: q }, client);

async function until(what, check, ms = 30_000) {
  for (const end = Date.now() + ms; !(await check()); await sleep(500)) assert.ok(Date.now() < end, `${what} did not happen within ${ms / 1000}s`);
}

/** Files under `dir` whose bytes contain `needle`. */
function holding(dir, needle) {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    .filter((f) => fs.readFileSync(f).includes(needle));
}
function noSecretFiles(dir, where) {
  for (const s of SECRETS) assert.deepEqual(holding(dir, s.value), [], `raw ${s.kind} in ${where}`);
}

const notes = (dir, word) => {
  const sessions = path.join(dir, "agent-kb", "sessions");
  if (!fs.existsSync(sessions)) return [];
  return fs.readdirSync(sessions).filter((f) => f.includes(word)).map((f) => path.join(sessions, f));
};

/** Runs a printed resume or start command in a shell, with the stand-in `claude` on PATH. */
function started(command) {
  const r = spawnSync("/bin/sh", ["-c", command], { env: { PATH: `${stubs}:/usr/bin:/bin`, HOME }, encoding: "utf8" });
  note(`sh -c ${command}`, `${r.stdout}${r.stderr}[exit ${r.status}]`);
  assert.equal(r.status, 0, `the command does not run in a shell: ${command}`);
  return r.stdout;
}

const features = {
  async "capture-search"() {
    assert.match(cli(["backfill"]), /^4 indexed, .*0 failed/);
    const { tools } = await (main ??= await connect()).listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), TOOLS);
    assert.ok(fs.existsSync(path.join(AGENT_KB_HOME, "kb.sqlite")), "no kb.sqlite in the isolated data dir");
    const hit = await query("zebrafish");
    assert.match(hit, /DEMO-99999 fix the zebrafish login flake/);
    assert.doesNotMatch(hit, /walrus/, "a query returns an unrelated session");
    assert.match(await query("walrus"), /walrus invoice export/);
    assert.equal(await query("zebrafish walrus"), "No matches.", "query words are no longer all required");
    assert.equal(await query("platypus"), "No matches.");
    assert.equal((await tool("kb_query", { query: "the", limit: 1 })).match(/ path: /g)?.length, 1, "limit is ignored");
    assert.match(await tool("kb_get", { path: s1 }), /rotate the narwhal deploy token afterwards/);
    assert.ok((await call("kb_get", { path: "no-such-doc" })).isError, "a missing document is not an error");
    assert.match(cli(["search", "zebrafish"]), /zebrafish/);
    assert.match(cli(["get", s1]), /narwhal/);

    append(s1, "s1", APP, "also bump the ocelot retry budget");
    const filler = "lorem ipsum ".repeat(500);
    const long = session("s8", OTHER, [filler, "the heliotrope decision sits in the middle", filler]);
    cli(["backfill"]);
    assert.ok((await query("ocelot")).includes(s1), "a session that grew is not indexed again");
    assert.ok((await query("heliotrope")).includes(long), "the middle of a long session is not searchable");

    fs.writeFileSync(path.join(CONFIG, "CLAUDE.md"), "# House rules\n\nAlways run the gecko linter.\n");
    cli(["index"]);
    assert.match(await query("gecko linter"), /House rules/);
    return "captured, searched, re-read after growing, rules file indexed; misses stay misses";
  },

  async "save-redact"() {
    const save = async (args) => /(kb-save:[0-9a-f]{16}|https:\S+#saved)/.exec(await tool("kb_save", args))?.[0];
    const first = await save({ title: `verify canary ${SECRETS[0].value}`, note: `quokka rollout went fine\n${secretText}` });
    const second = await save({ title: "second canary", note: "numbat rollout is next" });
    const chat_url = "https://claude.ai/chat/00000000-0000-4000-8000-000000000000";
    await save({ title: "chat note", note: "bilby first draft", chat_url });
    await save({ title: "chat note", note: "bilby final draft", chat_url });
    const body = await tool("kb_get", { path: first });
    assert.match(body, /quokka rollout went fine/, "the saved note lost its text");
    assert.match(body, /\[REDACTED:/);
    assert.match(await tool("kb_get", { path: second }), /numbat rollout is next/, "a second save replaced the first kind of note");
    assert.match(await tool("kb_get", { path: first }), /quokka/, "a second save overwrote an earlier note");
    assert.match(await query("bilby final"), /bilby/);
    assert.equal(await query("bilby first"), "No matches.", "saving a chat again keeps the stale note");
    await query("quokka");
    assert.match(await tool("kb_get", { path: s1 }), /narwhal deploy token/);
    assert.ok(holding(AGENT_KB_HOME, "quokka").length, "the byte scan cannot see the saved note");
    noSecretFiles(AGENT_KB_HOME, "the database files");
    fs.writeFileSync(path.join(evidence, "saved-path.txt"), first + "\n");
    return `${SECRETS.length} fake secrets never reach a reply or the database; notes keep their text`;
  },

  async "resume-fork"() {
    const resume = async (q) => /^resume: (.+)$/m.exec(await tool("kb_resume", { query: q }))?.[1];
    // ~/.claude is claude's default, so only the second config folder has to be named in the command
    for (const [q, id, cwd, config] of [["zebrafish", "s1", APP, ""], ["axolotl", "s3", TOOLS_DIR, CONFIG2]]) {
      for (const command of [await resume(q), cli(["resume", q]).trim()]) {
        assert.ok(command, `no resume command for ${id}`);
        const out = started(command);
        assert.ok(out.includes(`cwd=${cwd}\n`), `${id} resumes in the wrong folder`);
        assert.ok(out.includes(`arg=--resume\narg=${id}\n`), `${id} resumes the wrong session`);
        assert.ok(out.includes(`config=${config}\n`), `${id} resumes with the wrong config folder`);
      }
    }
    const forked = await tool("kb_fork", { query: "zebrafish", to: "claude" });
    const out = started(/^start: (.+)$/m.exec(forked)?.[1] ?? "false");
    assert.ok(out.includes(`cwd=${APP}\n`), "the forked session starts in the wrong folder");
    assert.match(out, /narwhal deploy token[\s\S]*ocelot retry budget/, "the handoff carries no notes");
    noSecret(out, "the handoff");
    assert.match(cli(["fork", "axolotl"]), /axolotl cache warmup/);

    session("s9", OTHER, [`weekly notes ${"and so on ".repeat(60)}one quetzal remark`]);
    session("s10", OTHER, ["quetzal migration: the quetzal plan"]);
    cli(["backfill"]);
    assert.match(await resume("quetzal"), /s10$/, "resume picks a worse match over the best one");

    assert.ok(await resume("manatee"), "no resume command before the transcript is deleted");
    fs.rmSync(s4);
    cli(["sweep"]);
    assert.equal(await resume("manatee"), undefined, "a deleted session is still offered for resume");
    assert.match(await query("manatee"), /manatee/, "the notes of a deleted session are gone");
    return "resume and fork commands run in the right folder and config; the handoff has the notes";
  },

  async "recall-hooks"() {
    const first = hook("SessionStart", { cwd: APP });
    assert.match(first, /zebrafish/);
    assert.doesNotMatch(first, /walrus|axolotl|quetzal|lorem/, "session start lists another folder's sessions");
    assert.match(first, /agent-kb-setup/, "no setup hint on the first session");
    const again = hook("SessionStart", { cwd: APP });
    assert.match(again, /zebrafish/);
    assert.doesNotMatch(again, /agent-kb-setup/, "the setup hint repeats");
    assert.ok(!hook("SessionStart", { cwd: APP, transcript_path: s1 }).includes(s1), "session start lists the current session");
    assert.equal(hook("SessionStart", { cwd: path.join(work, "empty") }), "", "a folder with no sessions gets context");
    assert.equal(hook("SessionStart", { cwd: APP }, { AGENT_KB_CONTEXT: "off" }), "", "AGENT_KB_CONTEXT=off is ignored");

    const ask = (cwd, prompt, env) => hook("UserPromptSubmit", { cwd, prompt }, env);
    const relevant = "why does the zebrafish login flake";
    assert.match(ask(APP, relevant), /zebrafish login flake/);
    assert.equal(ask(APP, "please redesign zebrafish dashboard colours"), "", "an unrelated prompt gets memory");
    assert.equal(ask(OTHER, relevant), "", "a prompt gets another project's memory");
    assert.equal(ask(APP, relevant, { AGENT_KB_PROMPT: "off" }), "", "AGENT_KB_PROMPT=off is ignored");
    assert.equal(hook("UserPromptSubmit", "not json"), "");

    const empty = path.join(root, "no-kb");
    assert.equal(ask(APP, relevant, { AGENT_KB_HOME: empty }), "");
    assert.ok(!fs.existsSync(path.join(empty, "kb.sqlite")), "a hook created a knowledge base");
    return "session start and prompt recall give this folder's memory, and nothing else";
  },

  async obsidian() {
    const hand = path.join(vault, "pelican.md");
    fs.writeFileSync(hand, "# Pelican cutover\n\nThe pelican cutover waits for the billing freeze.\n");
    const sync = () => cli(["obsidian", "sync"], { env: { AGENT_KB_VAULT: vault } });
    sync();
    const [mine] = notes(vault, "zebrafish");
    const [tools] = notes(vault, "axolotl");
    const [slow] = notes(vault, "walrus");
    assert.ok(mine && tools && slow, "a session has no note in the vault");
    assert.match(fs.readFileSync(mine, "utf8"), /narwhal deploy token[\s\S]*ocelot retry budget/, "the session note has no body");
    assert.ok(holding(path.join(vault, "agent-kb", "daily"), path.basename(mine, ".md")).length, "no daily note links the session");
    const found = await query("pelican cutover");
    assert.match(found, /pelican\.md/);
    assert.match(await tool("kb_get", { path: /path: (.*pelican\.md)/.exec(found)?.[1] ?? "" }), /billing freeze/);
    assert.doesNotMatch(await query("zebrafish"), /agent-kb\/sessions/, "agent-kb indexes its own notes again");

    fs.appendFileSync(mine, "\nmy own line, keep it\n");
    fs.appendFileSync(hand, "\nThe heron rehearsal comes first.\n");
    fs.rmSync(slow);
    append(s1, "s1", APP, "pangolin follow-up");
    append(s3, "s3", TOOLS_DIR, "sloth follow-up");
    cli(["backfill"]);
    sync();
    assert.match(fs.readFileSync(mine, "utf8"), /my own line, keep it/, "sync overwrote a note the user edited");
    assert.match(fs.readFileSync(tools, "utf8"), /sloth follow-up/, "sync does not update an untouched note");
    assert.ok(!fs.existsSync(slow), "sync brought back a note the user deleted");
    assert.match(await query("heron rehearsal"), /pelican\.md/, "an edited vault note is not re-read");
    noSecretFiles(vault, "the vault");
    fs.rmSync(hand);
    sync();
    assert.equal(await query("heron rehearsal"), "No matches.", "a deleted vault note is still found");
    fs.cpSync(vault, path.join(evidence, "vault"), { recursive: true });
    return "notes have their text, user edits and deletions survive, vault notes are searchable";
  },

  async graph() {
    cli(["graph", "build"], { env: { AGENT_KB_VAULT: vault } });
    assert.ok((await tool("kb_graph", { ref: "DEMO-99999" })).includes(s1), "kb_graph does not link the ticket to its session");
    assert.match(await tool("kb_graph", { ref: "DEMO-99999", to: "DEMO-88888" }), /DEMO-99999.*DEMO-88888/, "kb_graph finds no link between two tickets");
    assert.match(await tool("kb_graph", { ref: "stats" }), /ticket: 2\b/);
    assert.ok((await call("kb_graph", { ref: "DEMO-11111" })).isError, "an unknown ticket is not an error");
    assert.ok(cli(["graph", "query", "DEMO-99999"]).includes(s1));
    assert.ok(holding(path.join(vault, "concepts"), "DEMO-99999").length, "no concept note for the ticket");
    return "ticket found with its session and neighbour, over MCP and CLI";
  },

  async background() {
    // the server's own sweep, with the vault set the way the plugin settings set it
    const swept = path.join(root, "vault-from-settings");
    fs.mkdirSync(swept);
    const { AGENT_KB_SWEEP, ...live } = process.env;
    session("s5", APP, ["capybara session nobody backfills"]);
    const server = await connect({ vault_dir: swept }, live);
    try {
      await until("the running server indexing a new session", async () => (await query("capybara", server)) !== "No matches.");
      await until("the server writing to the vault from the plugin settings", () => notes(swept, "capybara").length > 0);
    } finally {
      await server.close();
    }

    // SessionEnd and PreCompact summarize at once, through the stand-in for the claude CLI
    const summaries = {
      CLAUDE_PLUGIN_OPTION_SUMMARIZER: "claude",
      AGENT_KB_CLAUDE_BIN: summarizer,
      AGENT_KB_SKIP_CWD: "",
      AGENT_KB_SWEEP: "on",
    };
    for (const [event, id, marker] of [["SessionEnd", "s6", "marker-ibis"], ["PreCompact", "s7", "marker-tapir"]]) {
      const file = session(id, APP, [`${marker} work to summarize, the ${event} case\n${secretText}`]);
      hook(event, { transcript_path: file, cwd: APP }, summaries);
      await until(`the ${event} summary`, async () => (await query(`kingfisher ${marker}`)) !== "No matches.");
    }
    assert.match(await tool("kb_fork", { query: "marker-tapir" }), /kingfisher decision for marker-tapir/, "the handoff ignores the summary");
    const sent = fs.readFileSync(path.join(evidence, "model-input.txt"), "utf8");
    assert.match(sent, /marker-ibis/);
    noSecret(sent, "the text sent to the model");
    noSecretFiles(AGENT_KB_HOME, "the database files");
    return "the server sweeps on its own; SessionEnd and PreCompact store a summary; the model sees no secret";
  },
};

let failed = 0;
for (const [i, [name, run]] of Object.entries(features).entries()) {
  log = [];
  let line;
  try {
    const proof = await run();
    noSecret(log.map((l) => l.slice(l.indexOf("\n"))).join(), `output of ${name}`);
    line = `PASS ${name}: ${proof}`;
  } catch (e) {
    failed++;
    line = `FAIL ${name}: ${masked(e.message.split("\n")[0])}`;
  }
  console.log(line);
  fs.writeFileSync(path.join(evidence, `${i + 1}-${name}.txt`), masked([...log, line].join("\n")) + "\n");
}
await main?.close();
console.log(`${Object.keys(features).length - failed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
