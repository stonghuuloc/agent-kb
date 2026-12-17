import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, getDoc } from "../src/store.js";
import { search } from "../src/search.js";
import { configDirs, listTranscripts, readSession, resumeCmd, shellQuote } from "../src/adapters/claude-code.js";
import { backfillTier0 } from "../src/backfill.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-kb-cc-"));
const line = (o) => JSON.stringify(o) + "\n";

/** A transcript in the shape Claude Code writes: <config>/projects/<project>/<session>.jsonl */
function writeSession(configDir, id, records, project = "-tmp-app") {
  const dir = path.join(configDir, "projects", project);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, records.map(line).join(""));
  return file;
}

const user = (text, extra = {}) => ({
  type: "user",
  sessionId: "s1",
  cwd: "/work/app",
  timestamp: "2026-11-01T10:00:00Z",
  message: { role: "user", content: text },
  ...extra,
});

const SESSION = [
  user("fix the flaky login test"),
  { type: "assistant", sessionId: "s1", timestamp: "2026-11-01T10:01:00Z", message: { content: [{ type: "text", text: "on it" }] } },
  user("meta line", { isMeta: true }),
  user([{ type: "tool_result", content: "tool output" }], { timestamp: "2026-11-01T10:02:00Z" }),
  user("<system-reminder>injected</system-reminder>then rotate the retry budget", { timestamp: "2026-11-01T10:03:00Z" }),
  user("sidechain prompt", { isSidechain: true }),
  user("model-written summary of the earlier conversation", { isCompactSummary: true }),
  user("<task-notification>agent done</task-notification><bash-stdout>ls output</bash-stdout>"),
  { type: "ai-title", sessionId: "s1", aiTitle: "Flaky login test" },
];

test("config dirs: override list, else CLAUDE_CONFIG_DIR plus ~/.claude without duplicates", () => {
  // Act
  const override = configDirs({ AGENT_KB_CLAUDE_DIRS: ["/a", "rel", "/a"].join(path.delimiter) }, "/home/u");
  const both = configDirs({ CLAUDE_CONFIG_DIR: "/p/home" }, "/home/u");
  const same = configDirs({ CLAUDE_CONFIG_DIR: "/home/u/.claude" }, "/home/u");

  // Assert
  assert.deepEqual(override, [path.resolve("/a"), path.resolve("rel")]);
  assert.deepEqual(both, [path.resolve("/p/home"), path.resolve("/home/u", ".claude")]);
  assert.deepEqual(same, [path.resolve("/home/u", ".claude")]);
});

test("only top-level session transcripts are listed; a dir without projects is skipped", () => {
  // Arrange
  const cfg = tmp();
  const file = writeSession(cfg, "s1", SESSION);
  fs.mkdirSync(path.join(cfg, "projects", "-tmp-app", "s1", "subagents"), { recursive: true });
  fs.writeFileSync(path.join(cfg, "projects", "-tmp-app", "s1", "subagents", "agent-1.jsonl"), "");
  fs.writeFileSync(path.join(cfg, "projects", "-tmp-app", "notes.txt"), "");

  // Act
  const found = listTranscripts([cfg, path.join(cfg, "missing")]);

  // Assert
  assert.deepEqual(found, [{ file, configDir: cfg }]);
});

test("a session keeps only what the user typed, plus its title, cwd and time span", async () => {
  // Arrange
  const file = writeSession(tmp(), "s1", SESSION);
  const bad = { type: "ai-title", sessionId: { x: 1 }, cwd: ["a b"], aiTitle: 5, timestamp: 5 };
  fs.appendFileSync(file, 'null\n3\n"text"\n' + line(bad) + '{"type":"user","message":{"content":"half-writ');

  // Act
  const s = await readSession(file);

  // Assert
  assert.deepEqual(s.prompts, ["fix the flaky login test", "then rotate the retry budget"]);
  assert.equal(s.title, "Flaky login test");
  assert.equal(s.cwd, "/work/app");
  assert.equal(s.sessionId, "s1");
  assert.equal(s.lastActivity, Date.parse("2026-11-01T10:03:00Z"));
});

test("a first record with an object sessionId and an array cwd still gives a usable session", async () => {
  // Arrange
  const cfg = tmp();
  const file = path.join(cfg, "s9.jsonl");
  fs.writeFileSync(file, line({ sessionId: { x: 1 }, cwd: ["a b"] }) + line({ type: "user", message: { content: "hello there" } }));

  // Act
  const s = await readSession(file);

  // Assert
  assert.equal(s.sessionId, "s9");
  assert.equal(s.cwd, null);
  assert.equal(resumeCmd(s, cfg, "/home/u"), `CLAUDE_CONFIG_DIR=${shellQuote(cfg)} claude --resume s9`);
});

test("resume command adds CLAUDE_CONFIG_DIR only outside ~/.claude and quotes paths", () => {
  // Arrange
  const s = { sessionId: "s1", cwd: "/work/my app" };

  // Act
  const home = resumeCmd(s, "/home/u/.claude", "/home/u");
  const profile = resumeCmd(s, "/Users/u/Library/Application Support/p", "/home/u");

  // Assert
  assert.equal(home, "cd '/work/my app' && claude --resume s1");
  assert.equal(profile, "cd '/work/my app' && CLAUDE_CONFIG_DIR='/Users/u/Library/Application Support/p' claude --resume s1");
});

test("tier 0 makes sessions searchable and resumable, skips unchanged files, re-reads grown ones", async () => {
  // Arrange
  const cfg = tmp();
  const file = writeSession(cfg, "s1", SESSION);
  writeSession(cfg, "s2", [{ type: "ai-title", sessionId: "s2", aiTitle: "empty" }]);
  const db = openStore(":memory:");

  // Act
  const first = await backfillTier0(db, listTranscripts([cfg]));
  const second = await backfillTier0(db, listTranscripts([cfg]));
  fs.appendFileSync(file, line(user("also bump the timeout", { timestamp: "2026-11-02T09:00:00Z" })));
  fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));
  const third = await backfillTier0(db, listTranscripts([cfg]));

  // Assert
  assert.deepEqual(first, { indexed: 1, unchanged: 0, empty: 1, failed: 0 });
  assert.deepEqual(second, { indexed: 0, unchanged: 2, empty: 0, failed: 0 });
  assert.deepEqual(third, { indexed: 1, unchanged: 1, empty: 0, failed: 0 });
  const doc = getDoc(db, file);
  assert.equal(doc.title, "Flaky login test");
  assert.equal(doc.event_ts, Date.parse("2026-11-02T09:00:00Z"));
  assert.match(doc.resume_cmd, /^cd \/work\/app && CLAUDE_CONFIG_DIR=\S+ claude --resume s1$/);
  assert.deepEqual(search(db, "timeout").map((h) => h.source_path), [file]);
});

test("a secret typed into a prompt never reaches the store", async () => {
  // Arrange
  const cfg = tmp();
  const secret = "ghp_" + "aB3dE9xK2m".repeat(4);
  const file = writeSession(cfg, "s1", [user(`use ${secret} for the push`)]);
  const db = openStore(":memory:");

  // Act
  await backfillTier0(db, listTranscripts([cfg]));

  // Assert
  const doc = getDoc(db, file);
  assert.ok(!doc.content.includes(secret) && !doc.title.includes(secret));
});

test("a session without an AI title is named by its first prompt, markup removed", async () => {
  // Arrange
  const cfg = tmp();
  const file = writeSession(cfg, "s1", [user('<teammate-message id="x">\nWave 4:   deploy the API</teammate-message>')]);
  const db = openStore(":memory:");

  // Act
  await backfillTier0(db, listTranscripts([cfg]));

  // Assert
  assert.equal(getDoc(db, file).title, "Wave 4: deploy the API");
});

test("a secret cut by the 32K clip is still redacted", async () => {
  // Arrange
  const cfg = tmp();
  const secret = "Zt7pQ2wLm9" + "aB3dE9xK2m".repeat(2);
  // The 8,000-char tail starts right after "=", so clipping first would keep the bare value.
  const before = "x ".repeat(20_000) + "DB_PASSWORD=";
  const prompt = before + secret + " " + "y".repeat(8_000 - secret.length - 1);
  const file = writeSession(cfg, "s1", [user(prompt)]);
  const db = openStore(":memory:");

  // Act
  await backfillTier0(db, listTranscripts([cfg]));

  // Assert
  const doc = getDoc(db, file);
  assert.equal(prompt.length - 8_000, before.length);
  assert.ok(doc.content.includes("…"), "clipped");
  assert.ok(!doc.content.includes(secret.slice(0, 10)), "fragment leaked");
});

test("an unreadable project dir counts as failed, the others are still indexed", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  // Arrange
  const cfg = tmp();
  const file = writeSession(cfg, "s1", SESSION, "-ok");
  writeSession(cfg, "s2", SESSION, "-locked");
  const locked = path.join(cfg, "projects", "-locked");
  fs.chmodSync(locked, 0);

  // Act
  let counts;
  const db = openStore(":memory:");
  try {
    counts = await backfillTier0(db, listTranscripts([cfg]));
  } finally {
    fs.chmodSync(locked, 0o755);
  }

  // Assert
  assert.deepEqual(counts, { indexed: 1, unchanged: 0, empty: 0, failed: 1 });
  assert.ok(getDoc(db, file));
});

test("a secret cut by the 80-char fallback title is still redacted", async () => {
  // Arrange
  const cfg = tmp();
  const secret = "ghp_" + "aB3dE9xK2m".repeat(4);
  const file = writeSession(cfg, "s1", [user("f".repeat(50) + " " + secret + " tail")]);
  const db = openStore(":memory:");

  // Act
  await backfillTier0(db, listTranscripts([cfg]));

  // Assert
  const title = getDoc(db, file).title;
  assert.ok(title.startsWith("fff") && title.includes("[REDACTED:"), title);
  assert.ok(!title.includes(secret.slice(0, 20)), title);
});

test("an unreadable projects dir counts as failed; a missing one is silent", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  // Arrange
  const cfg = tmp();
  writeSession(cfg, "s1", SESSION);
  const projects = path.join(cfg, "projects");
  fs.chmodSync(projects, 0);
  const db = openStore(":memory:");

  // Act
  let counts;
  try {
    counts = await backfillTier0(db, listTranscripts([cfg, path.join(cfg, "missing")]));
  } finally {
    fs.chmodSync(projects, 0o755);
  }

  // Assert
  assert.deepEqual(counts, { indexed: 0, unchanged: 0, empty: 0, failed: 1 });
});

test("a config dir whose projects folder links to another's is listed once, under the real one", { skip: process.platform === "win32" }, () => {
  // Arrange
  const real = fs.mkdtempSync(path.join(os.tmpdir(), "agent-kb-real-"));
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "agent-kb-prof-"));
  fs.mkdirSync(path.join(real, "projects", "-w"), { recursive: true });
  fs.writeFileSync(path.join(real, "projects", "-w", "s1.jsonl"), "{}\n");
  fs.symlinkSync(path.join(real, "projects"), path.join(profile, "projects"));

  // Act
  const files = listTranscripts([profile, real]).map((t) => t.file);

  // Assert
  assert.deepEqual(files, [path.join(real, "projects", "-w", "s1.jsonl")]);
});

test("sessions agent-kb spawns or a host re-seeds with replayed history are not indexed", async () => {
  // Arrange
  const cfg = tmp();
  const prompts = [
    "You are building a long-term knowledge base from a Claude Code session transcript. Keep facts.",
    "<conversation_history>\nThe conversation so far, each turn of it answered already. Images and files in it were sent earlier.",
    "Reply with the single word OK",
  ];
  prompts.forEach((p, i) => writeSession(cfg, `internal-${i}`, [user(p)]));
  writeSession(cfg, "real", [user("fix the flaky login test")]);
  const db = openStore(path.join(tmp(), "kb.sqlite"));

  // Act
  const counts = await backfillTier0(db, listTranscripts([cfg]));

  // Assert
  assert.deepEqual(counts, { indexed: 1, unchanged: 0, empty: 3, failed: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM documents").get().n, 1);
});
