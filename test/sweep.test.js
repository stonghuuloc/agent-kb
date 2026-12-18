import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openStore, getDoc, acquireLock } from "../src/store.js";
import { listTranscripts, readDelta, readFirstPrompt } from "../src/adapters/claude-code.js";
import { backfillTier0 } from "../src/backfill.js";
import { deliverPending, fileStat, queuePending, markGone, sharesMarker, summarizeIdle, sweepOnce, sweepSince } from "../src/sweep.js";
import { search } from "../src/search.js";
import { formatHits } from "../src/format.js";
import { anthropicApi, claudeCli, summarizerFromEnv, NOTHING } from "../src/summarize.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "agent-kb-sw-"));
const line = (o) => JSON.stringify(o) + "\n";
const HOUR = 3_600_000;
const pad = "x".repeat(600); // enough conversation for one slice to be worth a call

const user = (text, ts = "2026-11-01T10:00:00Z") => ({ type: "user", sessionId: "s1", cwd: "/w", timestamp: ts, message: { content: text } });
const agent = (text) => ({ type: "assistant", sessionId: "s1", message: { content: [{ type: "text", text }, { type: "tool_use", name: "Bash", input: {} }] } });

/** A transcript last written `ageMs` ago. */
function session(cfg, id, records, ageMs = 2 * HOUR) {
  const dir = path.join(cfg, "projects", "-w");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, records.map(line).join(""));
  age(file, ageMs);
  return file;
}
const age = (file, ms) => fs.utimesSync(file, new Date(Date.now() - ms), new Date(Date.now() - ms));

/** A summarizer that records its inputs. */
function fake(reply = (input) => `## KNOWLEDGE\n- note ${input.length}`) {
  const calls = [];
  const fn = async (input) => {
    calls.push(input);
    return typeof reply === "function" ? reply(input) : reply;
  };
  return Object.assign(fn, { calls });
}

test("a delta holds prompts and replies after `start`, and stops before a half-written line", () => {
  // Arrange
  const file = session(tmp(), "s1", [user("first"), agent("answer one")]);
  const firstEnd = fs.readFileSync(file).length;
  fs.appendFileSync(file, line(user("second", "2026-11-02T10:00:00Z")) + line({ ...agent("side"), isSidechain: true }) + '{"type":"user","mess');

  // Act
  const all = readDelta(file);
  const tail = readDelta(file, firstEnd);

  // Assert
  assert.deepEqual(all.turns.map((t) => t.text), ["first", "answer one", "second"]);
  assert.deepEqual(tail.turns, [{ role: "user", text: "second" }]);
  assert.equal(tail.end, fs.statSync(file).size - '{"type":"user","mess'.length);
  assert.equal(tail.lastActivity, Date.parse("2026-11-02T10:00:00Z"));
});

test("an idle session is summarized into #w1; an active one waits; a rerun calls nothing", async () => {
  // Arrange
  const cfg = tmp();
  const idle = session(cfg, "idle", [user(`fix login ${pad}`), agent("done")]);
  session(cfg, "busy", [user(`still going ${pad}`)], 60_000);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);
  await backfillTier0(db, t);
  const s = fake();

  // Act
  const first = await summarizeIdle(db, t, s);
  const second = await summarizeIdle(db, t, s);

  // Assert
  assert.equal(first.summarized, 1);
  assert.equal(first.active, 1);
  assert.equal(s.calls.length, 1);
  assert.equal(second.summarized, 0);
  assert.equal(s.calls.length, 1);
  const doc = getDoc(db, `${idle}#w1`);
  assert.match(doc.content, /## KNOWLEDGE/);
  assert.match(doc.title, /\(#w1\)$/);
  assert.match(doc.resume_cmd, /claude --resume s1$/);
  assert.match(getDoc(db, idle).content, /fix login/, "tier-0 row is kept beside the summary");
});

test("a resumed session gets #w2 from its new bytes only", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user(`old topic ${pad}`)]);
  const db = openStore(":memory:");
  const s = fake();
  await summarizeIdle(db, listTranscripts([cfg]), s);
  fs.appendFileSync(file, line(user(`new topic ${pad}`, "2026-11-03T10:00:00Z")));
  age(file, 2 * HOUR);

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.summarized, 1);
  assert.match(s.calls[1], /new topic/);
  assert.doesNotMatch(s.calls[1], /old topic/);
  assert.ok(getDoc(db, `${file}#w2`));
});

test("a small slice waits without moving the cursor; NOTHING moves it without a doc", async () => {
  // Arrange
  const cfg = tmp();
  const small = session(cfg, "small", [user("hi")]);
  const empty = session(cfg, "empty", [user(`chit chat ${pad}`)]);
  const db = openStore(":memory:");

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), fake(NOTHING));

  // Assert
  assert.equal(r.small, 1);
  assert.equal(r.nothing, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cursors WHERE source_path = ?").get(small).n, 0);
  assert.equal(db.prepare("SELECT offset FROM cursors WHERE source_path = ?").get(empty).offset, fs.statSync(empty).size);
  assert.equal(getDoc(db, `${empty}#w1`), null);
});

test("a failed call keeps the cursor for a retry; three failures in a row stop the run", async () => {
  // Arrange
  const cfg = tmp();
  for (let i = 0; i < 5; i++) session(cfg, `s${i}`, [user(`topic ${i} ${pad}`)]);
  const db = openStore(":memory:");
  const broken = fake(() => {
    throw new Error("no key");
  });

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), broken);

  // Assert
  assert.equal(r.failed, 3);
  assert.equal(broken.calls.length, 3);
  assert.equal(r.error, "no key");
  assert.deepEqual(db.prepare("SELECT DISTINCT offset, failures FROM cursors").all().map((r) => ({ ...r })), [{ offset: 0, failures: 0 }], "an outage counts against no file");
});

test("a long idle delta becomes several slices; no middle is skipped", async () => {
  // Arrange
  const cfg = tmp();
  const turn = (tag, n) => `${tag}-start ` + "y".repeat(n) + ` ${tag}-end`;
  const file = session(cfg, "long", [user(turn("HEAD", 45_000)), user(turn("MIDDLE", 25_000)), user(turn("TAIL", 1_000))]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.summarized, 2);
  for (const tag of ["HEAD-start", "HEAD-end"]) assert.ok(s.calls[0].includes(tag), tag);
  for (const tag of ["MIDDLE-start", "MIDDLE-end", "TAIL-start", "TAIL-end"]) assert.ok(s.calls[1].includes(tag), tag);
  assert.ok(s.calls.every((c) => !c.includes("…")), "no slice is clipped");
  assert.ok(getDoc(db, `${file}#w2`));
  assert.equal(db.prepare("SELECT offset FROM cursors").get().offset, fs.statSync(file).size);
});

test("files that keep failing wait a week, so older sessions are still summarized", async () => {
  // Arrange
  const cfg = tmp();
  for (let i = 0; i < 3; i++) session(cfg, `poison${i}`, [user(`POISON ${i} ${pad}`)], 2 * HOUR);
  const good = session(cfg, "good", [user(`fine ${pad}`)], 5 * HOUR);
  const db = openStore(":memory:");
  const s = fake((input) => {
    if (input.includes("POISON")) throw new Error("refused (cyber)");
    return "## KNOWLEDGE\n- ok";
  });
  const t = listTranscripts([cfg]);

  const at = (h) => ({ now: Date.now() + h * HOUR });
  const failures = () => db.prepare("SELECT failures FROM cursors WHERE source_path LIKE '%poison%'").all().map((r) => r.failures);

  // Act
  const first = await summarizeIdle(db, t, s, at(0));
  const second = await summarizeIdle(db, t, s, at(2));
  const counted = failures();
  const soon = await summarizeIdle(db, t, s, at(2.5));
  db.prepare("UPDATE cursors SET failures = 3 WHERE source_path LIKE '%poison%'").run();
  const days = await summarizeIdle(db, t, s, at(3 * 24));
  const weekLater = await summarizeIdle(db, t, s, at(8 * 24));

  // Assert
  assert.equal(first.failed, 3);
  assert.equal(first.summarized, 0, "nothing else succeeded, so the failures do not count yet");
  assert.equal(second.summarized, 1, "failed files go last, so the older session is summarized");
  assert.ok(getDoc(db, `${good}#w1`));
  assert.deepEqual(counted, [1, 1, 1], "counted: another call in that run worked");
  assert.equal(soon.backoff, 3, "an hour between tries");
  assert.equal(days.backoff, 3, "a week after 3 counted failures");
  assert.equal(weekLater.failed, 3, "retried after the week");
});

test("a run stops when its lock expired and another process took it", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "a", [user(`a ${pad}`)], 2 * HOUR);
  session(cfg, "b", [user(`b ${pad}`)], 3 * HOUR);
  const db = openStore(":memory:");
  const s = fake(() => {
    db.prepare("UPDATE locks SET owner = 'other', expires_ms = ?").run(Date.now() + 60_000); // a slow call outlived the TTL
    return "## KNOWLEDGE\n- x";
  });

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(s.calls.length, 1);
  assert.equal(r.locked, true);
  assert.equal(db.prepare("SELECT owner FROM locks").get().owner, "other", "the new owner keeps its lock");
  assert.equal(db.prepare("SELECT count(*) AS n FROM documents").get().n, 0, "the late note is dropped");
  assert.equal(db.prepare("SELECT count(*) AS n FROM cursors").get().n, 0, "the new owner summarizes this slice");
});

test("a run whose call outlived its lock writes nothing after another process finished the file", async () => {
  // Arrange
  const cfg = tmp();
  const turn = (tag) => `${tag} ` + "q".repeat(30_000);
  const file = session(cfg, "s1", [user(turn("ONE")), user(turn("TWO")), user(turn("THREE"))]);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);
  const b = fake((input) => `## KNOWLEDGE\n- B ${input.slice(0, 5)}`);
  const a = fake(async () => {
    db.prepare("UPDATE locks SET expires_ms = 0").run(); // A slept past the TTL
    await summarizeIdle(db, t, b); // B takes the lock, does the whole file, releases it
    return "## KNOWLEDGE\n- A late";
  });

  // Act
  const r = await summarizeIdle(db, t, a);

  // Assert
  assert.equal(r.locked, true);
  assert.equal(a.calls.length, 1);
  assert.equal(b.calls.length, 3);
  assert.deepEqual({ ...db.prepare("SELECT offset, chunks FROM cursors").get() }, { offset: fs.statSync(file).size, chunks: 3 });
  assert.match(getDoc(db, `${file}#w1`).content, /- B /);
  assert.equal(db.prepare("SELECT count(*) AS n FROM locks").get().n, 0, "A does not re-take the released lock");
});

test("a call that fails after another process finished the file records no failure", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user(`one ${pad}`)]);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);
  const a = fake(async () => {
    db.prepare("UPDATE locks SET expires_ms = 0").run();
    await summarizeIdle(db, t, fake());
    throw new Error("network gone");
  });

  // Act
  await summarizeIdle(db, t, a);

  // Assert
  assert.deepEqual({ ...db.prepare("SELECT offset, failures, failed_ts FROM cursors").get() }, { offset: fs.statSync(file).size, failures: 0, failed_ts: 0 });
});

test("the sweep window starts a day before the first sweep and then stays put", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "recent", [user(`r ${pad}`)], 2 * HOUR);
  session(cfg, "history", [user(`h ${pad}`)], 3 * 24 * HOUR);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const first = sweepSince(db, 1_000_000_000);
  const second = sweepSince(db, 2_000_000_000);
  db.prepare("DELETE FROM meta").run();
  const r = await summarizeIdle(db, listTranscripts([cfg]), s, { since: sweepSince(db) });

  // Assert
  assert.equal(first, 1_000_000_000 - 24 * HOUR);
  assert.equal(second, first);
  assert.equal(r.summarized, 1);
  assert.equal(r.old, 1);
});

test("a short prompt before one huge line joins its slice, so the file never stalls on a small slice", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user("short question"), user("z".repeat(70_000))]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.summarized, 1);
  assert.match(s.calls[0], /short question/);
  assert.equal(db.prepare("SELECT offset FROM cursors").get().offset, fs.statSync(file).size);
});

test("a slice that fails after an earlier success in the same run counts one failure, not the old total", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user("a".repeat(45_000)), user("REJECT " + "b".repeat(20_000))]);
  const db = openStore(":memory:");
  db.prepare("INSERT INTO cursors (source_path, offset, chunks, failures, failed_ts) VALUES (?, 0, 0, 2, 1)").run(file);
  const s = fake((input) => {
    if (input.includes("REJECT")) throw new Error("refused");
    return "## KNOWLEDGE\n- a";
  });

  // Act
  await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(db.prepare("SELECT failures FROM cursors").get().failures, 1);
});

test("an estimate never writes a cursor, even for a file it cannot read", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "locked", [user(`a ${pad}`)]);
  fs.chmodSync(file, 0o000);
  const db = openStore(":memory:");

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), null);
  fs.chmodSync(file, 0o644);

  // Assert
  assert.equal(r.failed, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cursors").get().n, 0);
});

test("a record longer than one read block is parsed whole, and offsets stay exact", () => {
  // Arrange
  const file = session(tmp(), "s1", [{ type: "user", toolUseResult: "t".repeat(3_500_000) }, user("after the big one")]);

  // Act
  const d = readDelta(file);

  // Assert
  assert.deepEqual(d.turns.map((t) => t.text), ["after the big one"]);
  assert.equal(d.end, fs.statSync(file).size);
});

test("a record over 32 MB is skipped without being held, and the text after it is kept", () => {
  // Arrange
  const file = session(tmp(), "s1", [user("before"), { type: "user", toolUseResult: "t".repeat(33 << 20) }, user("after")]);

  // Act
  const d = readDelta(file);

  // Assert
  assert.deepEqual(d.turns.map((t) => t.text), ["before", "after"]);
  assert.equal(d.end, fs.statSync(file).size);
});

test("many tiny turns are cut by the formatted size, so no slice is clipped", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "tiny", Array.from({ length: 20_000 }, (_, i) => user(String(i % 10))));
  const db = openStore(":memory:");
  const s = fake();

  // Act
  await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.ok(s.calls.length >= 4, `${s.calls.length} slices`);
  assert.ok(s.calls.every((c) => c.length <= 60_000 && !c.includes("\n…\n")), "no slice is clipped");
});

test("a finished session's short last slice is summarized; a recent one waits", async () => {
  // Arrange
  const cfg = tmp();
  const fill = (c) => c.repeat(49_985); // fills a slice, so the next turn starts the short last one
  const done = session(cfg, "done", [user(fill("a")), user("decided: ship it on Friday after the migration lands")], 7 * HOUR);
  const recent = session(cfg, "recent", [user(fill("b")), user("still going")], 2 * HOUR);
  const tools = session(cfg, "tools", [user(fill("c"))], 7 * HOUR);
  const thanks = session(cfg, "thanks", [user(fill("d")), user("ok thanks")], 7 * HOUR);
  const db = openStore(":memory:");
  const s = fake();
  await summarizeIdle(db, listTranscripts([cfg]), s);
  fs.appendFileSync(tools, line({ type: "user", toolUseResult: "ok" }));
  age(tools, 7 * HOUR);
  const callsBefore = s.calls.length;

  // Act
  await summarizeIdle(db, listTranscripts([cfg]), s);
  const offset = (f) => db.prepare("SELECT offset FROM cursors WHERE source_path = ?").get(f).offset;

  // Assert
  assert.ok(s.calls.some((c) => c.includes("decided: ship it on Friday after the migration lands")));
  assert.equal(offset(done), fs.statSync(done).size);
  assert.ok(offset(recent) < fs.statSync(recent).size, "a recent session's short tail waits");
  assert.equal(offset(tools), fs.statSync(tools).size, "tool output alone moves the cursor");
  assert.equal(s.calls.length, callsBefore, "with no model call");
  assert.ok(!s.calls.some((c) => c.includes("ok thanks")), "a two-word tail costs no call");
  assert.equal(offset(thanks), fs.statSync(thanks).size);
});

test("a transcript replaced by a shorter one is read again from the start", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user(`old ${pad}`), user(`more old ${pad}`)]);
  const db = openStore(":memory:");
  const s = fake();
  await summarizeIdle(db, listTranscripts([cfg]), s);
  fs.writeFileSync(file, line(user(`NEW ${pad}`)));
  age(file, 2 * HOUR);

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.summarized, 1);
  assert.match(s.calls.at(-1), /NEW/);
  assert.ok(getDoc(db, `${file}#w1`) && getDoc(db, `${file}#w2`), "the old summary stays; the new one is #w2");
  assert.equal(db.prepare("SELECT offset FROM cursors").get().offset, fs.statSync(file).size);
});

test("summarize reports folders it could not read and exits 1", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async () => {
  // Arrange
  const { spawnSync } = await import("node:child_process");
  const cfg = tmp();
  session(cfg, "s1", [user(`a ${pad}`)]);
  const locked = path.join(cfg, "projects", "-w");
  fs.chmodSync(locked, 0o000);
  const cli = new URL("../bin/agent-kb.js", import.meta.url).pathname;

  // Act
  const r = spawnSync(process.execPath, [cli, "summarize"], {
    env: { ...process.env, AGENT_KB_HOME: path.join(tmp(), "kb"), AGENT_KB_CLAUDE_DIRS: cfg, AGENT_KB_DESKTOP_DIR: cfg, AGENT_KB_SUMMARIZER: "" },
    encoding: "utf8",
  });
  fs.chmodSync(locked, 0o755);

  // Assert
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /could not be read/);
});

test("a transcript replaced by a longer file at the same path is read again from the start", { skip: process.platform === "win32" }, async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user(`old ${pad}`)]);
  const db = openStore(":memory:");
  const s = fake();
  await summarizeIdle(db, listTranscripts([cfg]), s);
  const next = `${file}.new`;
  fs.writeFileSync(next, line(user(`FIRST ${pad}`)) + line(user(`SECOND ${pad}`)));
  fs.renameSync(next, file); // a new inode at the same path
  age(file, 2 * HOUR);

  // Act
  await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.match(s.calls.at(-1), /FIRST/, "its beginning is not skipped");
  assert.ok(getDoc(db, `${file}#w2`));
  assert.equal(db.prepare("SELECT offset FROM cursors").get().offset, fs.statSync(file).size);
});

test("an inode past 2^53 (NTFS) is stored and read back without a crash", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user(`a ${pad}`)]);
  const db = openStore(":memory:");
  db.prepare("INSERT INTO cursors (source_path, offset, chunks, ino) VALUES (?, 1, 0, ?)").run(file, String(2 ** 60 + 2 ** 50));
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.failed, 0);
  assert.equal(r.summarized, 1, "a different inode: read from the start");
  assert.equal(db.prepare("SELECT ino FROM cursors").get().ino, fs.statSync(file, { bigint: true }).ino.toString());
});

test("the inode is read as an exact BigInt, so two inodes past 2^53 stay distinct", () => {
  // Arrange
  const big = [2n ** 60n + 1n, 2n ** 60n + 2n];
  const file = session(tmp(), "s1", [user("x")]);

  // Act
  const st = fileStat(file);

  // Assert
  assert.equal(Number(big[0]), Number(big[1]), "as numbers they collide");
  assert.notEqual(big[0].toString(), big[1].toString(), "as text they do not");
  assert.equal(st.ino, fs.statSync(file, { bigint: true }).ino.toString());
  assert.equal(typeof st.ino, "string");
});

test("secrets are redacted before the model sees the slice", async () => {
  // Arrange
  const cfg = tmp();
  const secret = "ghp_" + "aB3dE9xK2m".repeat(4);
  const dbPassword = "Zt7pQ2" + "wLm9aB".repeat(3);
  session(cfg, "s1", [user(`push with ${secret} ${pad}`), agent(`used DB_PASSWORD=${dbPassword} ok`)]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(s.calls.length, 1);
  assert.ok(!s.calls[0].includes(secret) && !s.calls[0].includes(dbPassword), s.calls[0].slice(0, 200));
});

test("an estimate calls nothing, writes nothing, and honours --since and --limit", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "new1", [user(`a ${pad}`)], 2 * HOUR);
  session(cfg, "new2", [user(`b ${pad}`)], 3 * HOUR);
  session(cfg, "old", [user(`c ${pad}`)], 40 * 24 * HOUR);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);

  // Act
  const recent = await summarizeIdle(db, t, null, { since: Date.now() - 30 * 24 * HOUR });
  const one = await summarizeIdle(db, t, null, { limit: 1 });

  // Assert
  assert.equal(recent.slices, 2);
  assert.equal(recent.old, 1);
  assert.ok(recent.inputChars > 600);
  assert.equal(one.slices, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM cursors").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM documents").get().n, 0);
});

test("a second summarizer waits while another process holds the lock", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "s1", [user(`a ${pad}`)]);
  const db = openStore(":memory:");
  acquireLock(db, "summarize", "other-process", 60_000);
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.locked, true);
  assert.equal(s.calls.length, 0);
});

test("a deleted transcript flags its docs as gone, and a restored one clears the flag", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "s1", [user(`a ${pad}`)]);
  const db = openStore(":memory:");
  await backfillTier0(db, listTranscripts([cfg]));
  await summarizeIdle(db, listTranscripts([cfg]), fake());
  const saved = fs.readFileSync(file);

  // Act
  fs.rmSync(file);
  const goneCount = markGone(db);
  const flags = [getDoc(db, file).transcript_gone, getDoc(db, `${file}#w1`).transcript_gone];
  const goneHits = formatHits(search(db, "KNOWLEDGE"));
  fs.writeFileSync(file, saved);
  const backCount = markGone(db);

  // Assert
  assert.equal(goneCount, 1, "one transcript, though it has two docs");
  assert.deepEqual(flags, [1, 1]);
  assert.match(goneHits, /resume: transcript deleted/);
  assert.doesNotMatch(goneHits, /claude --resume/);
  assert.equal(backCount, 0);
  assert.equal(getDoc(db, file).transcript_gone, 0);
  assert.match(getDoc(db, `${file}#w1`).content, /KNOWLEDGE/, "summaries outlive the transcript");
});

/** A stand-in `claude` that records its argv and stdin, then prints `reply`. */
function fakeClaude(reply, exit = 0) {
  const dir = tmp();
  const bin = path.join(dir, "claude");
  const log = path.join(dir, "log.json");
  fs.writeFileSync(
    bin,
    `#!/usr/bin/env node
let input = "";
process.stdin.on("data", (d) => (input += d)).on("end", () => {
  require("fs").writeFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), input, child: process.env.AGENT_KB_CHILD }));
  process.stdout.write(${JSON.stringify(reply)});
  process.exit(${exit});
});
`,
  );
  fs.chmodSync(bin, 0o755);
  return { bin, read: () => JSON.parse(fs.readFileSync(log, "utf8")) };
}

test("the claude CLI backend runs without tools, MCP, hooks or a session file, marked as our child", { skip: process.platform === "win32" }, async () => {
  // Arrange
  const c = fakeClaude(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "## OPEN\n- x" }));

  // Act
  const out = await claudeCli({ bin: c.bin, model: "m1" })("the slice");

  // Assert
  const { argv, input, child } = c.read();
  assert.equal(child, "1", "our own hooks and MCP server stay idle inside a summary call");
  assert.equal(out, "## OPEN\n- x");
  assert.equal(input, "the slice");
  for (const flag of ["-p", "--no-session-persistence", "--strict-mcp-config"]) assert.ok(argv.includes(flag), flag);
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "");
  assert.equal(argv[argv.indexOf("--model") + 1], "m1");
});

test("the claude CLI backend rejects an error result, bad output and a missing binary", { skip: process.platform === "win32" }, async () => {
  // Arrange
  const errored = fakeClaude(JSON.stringify({ subtype: "error_during_execution", is_error: true, result: "auth" }));
  const garbage = fakeClaude("not json", 1);

  // Act + Assert
  await assert.rejects(claudeCli({ bin: errored.bin })("x"), /error_during_execution/);
  await assert.rejects(claudeCli({ bin: garbage.bin })("x"), /exited 1/);
  await assert.rejects(claudeCli({ bin: path.join(tmp(), "nope") })("x"), /ENOENT/);
});

test("a hung claude CLI is cut off at the timeout", { skip: process.platform === "win32" }, async () => {
  // Arrange
  const bin = path.join(tmp(), "claude");
  fs.writeFileSync(bin, "#!/bin/sh\nsleep 30\n", { mode: 0o755 });

  // Act + Assert
  await assert.rejects(claudeCli({ bin, timeoutMs: 300 })("x"), /timed out/);
});

test("the API backend returns the text blocks and throws on a refusal", async () => {
  // Arrange
  const requests = [];
  const options = [];
  const client = (res) => ({ messages: { create: async (r, o) => (requests.push(r), options.push(o), res) } });
  const ok = anthropicApi({ client: client({ stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: "## FILES\n- a.js" }] }) });
  const refused = anthropicApi({ client: client({ stop_reason: "refusal", stop_details: { category: "cyber" }, content: [] }) });

  // Act
  const out = await ok("slice");

  // Assert
  assert.equal(out, "## FILES\n- a.js");
  assert.equal(requests[0].model, "claude-haiku-5-5");
  assert.ok(options[0]?.signal instanceof AbortSignal, "the whole call, retries included, has a deadline");
  assert.deepEqual(requests[0].messages, [{ role: "user", content: "slice" }]);
  await assert.rejects(refused("slice"), /refused \(cyber\)/);
});

test("the API backend tags an error as the input's fault only for a refusal, a 413 or a prompt-too-long 400", async () => {
  // Arrange
  const failing = (e) => anthropicApi({ client: { messages: { create: async () => { throw Object.assign(new Error(e.message), { status: e.status }); } } } });
  const tag = (e) => failing(e)("slice").then(() => "resolved", (err) => err.reply === true);
  const refusal = anthropicApi({ client: { messages: { create: async () => ({ stop_reason: "refusal", content: [] }) } } })("slice").catch((err) => err.reply === true);

  // Act
  const tags = await Promise.all([
    tag({ status: 413, message: "request_too_large" }),
    tag({ status: 400, message: "prompt is too long: 250000 tokens > 200000 maximum" }),
    tag({ status: 400, message: "Your credit balance is too low to access the Anthropic API" }),
    tag({ status: 429, message: "rate_limit_error" }),
    tag({ status: undefined, message: "Connection error." }),
  ]);

  // Assert
  assert.deepEqual(tags, [true, true, false, false, false], "credit, rate limit and network are the setup, not the input");
  assert.equal(await refusal, true);
});

test("no summarizer unless AGENT_KB_SUMMARIZER names one", () => {
  // Act + Assert
  assert.equal(summarizerFromEnv({}), null);
  assert.equal(summarizerFromEnv({ AGENT_KB_SUMMARIZER: "yes" }), null);
  assert.equal(typeof summarizerFromEnv({ AGENT_KB_SUMMARIZER: "claude" }), "function");
  assert.equal(typeof summarizerFromEnv({ AGENT_KB_SUMMARIZER: "api" }), "function");
});

test("daily entries that could not be written wait in a queue, and a later sweep delivers them without a model call", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "s1", [user(`fix login ${pad}`), agent("done")]);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);
  await backfillTier0(db, t);
  const s = fake("## KNOWLEDGE\n- login fixed\n\nDAILY: [ticket] CH-1 login fixed with token ghp_" + "Z".repeat(36) + "\n");
  const blocked = path.join(tmp(), "not-a-dir");
  fs.writeFileSync(blocked, "a file where the daily folder should be");
  const daily = path.join(tmp(), "daily");

  // Act
  const run = await summarizeIdle(db, t, s, { daily: blocked });
  const queued = db.prepare("SELECT key, value FROM meta WHERE key LIKE 'daily!_pending:%' ESCAPE '!'").all();
  const off = deliverPending(db, null);
  const stillDown = deliverPending(db, blocked);
  const back = deliverPending(db, daily);
  const note = fs.readFileSync(path.join(daily, fs.readdirSync(daily)[0]), "utf8");

  // Assert
  assert.equal(run.summarized, 1, "the summary is stored even though the note could not be written");
  assert.equal(queued.length, 1);
  assert.equal(JSON.stringify(queued).includes("Z".repeat(36)), false, "the queue holds redacted entries only");
  assert.deepEqual(off, { delivered: 0, left: 1, off: true }, "daily notes off: kept and reported as off, not as a failure");
  assert.deepEqual([stillDown.delivered, stillDown.left], [0, 1]);
  assert.deepEqual([back.delivered, back.left], [1, 0]);
  assert.match(note, /CH-1\]\] login fixed/);
  assert.equal(s.calls.length, 1, "delivery made no model call");
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'daily!_pending:%' ESCAPE '!'").get().n, 0, "a delivered row is deleted");
});

test("each queued slice is its own row, so a delivery never rewrites a row another process added", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "a1", [user(`first ${pad}`), agent("done")]);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);
  await backfillTier0(db, t);
  const blocked = path.join(tmp(), "not-a-dir");
  fs.writeFileSync(blocked, "x");
  await summarizeIdle(db, t, fake("## KNOWLEDGE\n- a\n\nDAILY: [ticket] CH-1 first\n"), { daily: blocked });
  const daily = path.join(tmp(), "daily");
  const [row] = db.prepare("SELECT key FROM meta WHERE key LIKE 'daily!_pending:%' ESCAPE '!'").all();

  // Act: a second process has queued its own failed slice as a separate row
  db.prepare("INSERT INTO meta (key, value) VALUES ('daily_pending:2026-11-16:other:1', ?)").run(JSON.stringify({ day: "2026-11-16", session: "other", slice: 1, entries: { daily: ["[ticket] CH-2 other"], learned: [], friction: [], searched: [] } }));
  const r = deliverPending(db, daily);
  const left = db.prepare("SELECT key FROM meta WHERE key LIKE 'daily!_pending:%' ESCAPE '!'").all().map((x) => x.key);

  // Assert
  assert.equal(r.delivered, 2, "both rows delivered, each deleted by its own key");
  assert.deepEqual(left, []);
  assert.ok(row.key.startsWith("daily_pending:"));
});

test("queued slices of one session are delivered in slice order, w9 before w10", () => {
  // Arrange
  const db = openStore(":memory:");
  const daily = path.join(tmp(), "daily");
  const item = (slice) => ({ day: "2026-11-16", session: "s1", slice, entries: { daily: [`[ticket] CH-${slice} step`], learned: [], friction: [], searched: [] } });
  for (const slice of [10, 9]) queuePending(db, item(slice), new Error("vault offline"));

  // Act
  deliverPending(db, daily);
  const note = fs.readFileSync(path.join(daily, "2026-11-16.md"), "utf8");

  // Assert
  assert.ok(note.indexOf("CH-9]]") < note.indexOf("CH-10]]"), "w9 lands before w10");
});

test("past 500 queued slices the oldest day goes first, then the lowest slice", () => {
  // Arrange: one row on an older day, then 500 on a newer day, w9 and w10 among them
  const db = openStore(":memory:");
  const item = (day, session, slice) => ({ day, session, slice, entries: { daily: [], learned: [], friction: [], searched: [] } });
  queuePending(db, item("2026-11-15", "z9", 1), new Error("x"));
  queuePending(db, item("2026-11-16", "s1", 10), new Error("x"));
  queuePending(db, item("2026-11-16", "s1", 9), new Error("x"));
  for (let i = 0; i < 497; i++) queuePending(db, item("2026-11-16", "s2", 100 + i), new Error("x"));
  const keys = () => db.prepare("SELECT key FROM meta WHERE substr(key, 1, 14) = 'daily_pending:' ORDER BY key").all().map((r) => r.key);
  assert.equal(keys().length, 500, "at the cap nothing is dropped");

  // Act
  queuePending(db, item("2026-11-16", "s2", 999), new Error("x"));
  const once = keys();
  queuePending(db, item("2026-11-16", "s3", 1), new Error("x"));
  const twice = keys();

  // Assert
  assert.equal(once.length, 500);
  assert.ok(!once.some((k) => k.includes("2026-11-15")), "the older day is dropped first");
  assert.ok(once.includes("daily_pending:2026-11-16:s1:000009"));
  assert.ok(!twice.includes("daily_pending:2026-11-16:s1:000009"), "then w9, before w10");
  assert.ok(twice.includes("daily_pending:2026-11-16:s1:000010"));
});

test("a process stopped right after the slice commit still delivers its daily entries on the next sweep", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "s1", [user(`fix login ${pad}`), agent("done")]);
  const db = openStore(":memory:");
  const t = listTranscripts([cfg]);
  await backfillTier0(db, t);
  const daily = path.join(tmp(), "daily");
  const crash = () => {
    throw new Error("stopped");
  };

  // Act
  await summarizeIdle(db, t, fake("## KNOWLEDGE\n- login fixed\n\nDAILY: [ticket] CH-1 login fixed\n"), { daily, afterCommit: crash });
  const cursor = db.prepare("SELECT offset FROM cursors").get();
  const queued = db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key LIKE 'daily!_pending:%' ESCAPE '!'").get().n;
  const next = deliverPending(db, daily);

  // Assert
  assert.ok(cursor.offset > 0, "the slice was committed");
  assert.equal(queued, 1, "its entries were queued in the same transaction");
  assert.deepEqual([next.delivered, next.left], [1, 0]);
  assert.match(fs.readFileSync(path.join(daily, fs.readdirSync(daily)[0]), "utf8"), /CH-1\]\] login fixed/);
});

test("a note write that fails during a sweep is reported by that sweep, not the next one", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "s1", [user(`fix login ${pad}`), agent("done")]);
  const db = openStore(":memory:");
  await backfillTier0(db, listTranscripts([cfg]));
  const vault = tmp();
  fs.writeFileSync(path.join(vault, "daily"), "a file where the daily folder should be");
  const empty = tmp();

  // Act
  const r = await sweepOnce(db, { dirs: [cfg], desktop: empty, sources: new Set(["claude-code"]), env: { AGENT_KB_VAULT: vault }, summarize: fake("## KNOWLEDGE\n- a\n\nDAILY: [ticket] CH-1 first\n") });

  // Assert
  assert.equal(r.s.summarized, 1);
  assert.equal(r.dailyPending?.left, 1, "the slice queued in this sweep is counted");
  assert.ok(r.dailyPending?.error, "with the error that kept it");
});

test("two sessions that share the 8-character marker queue separate rows", () => {
  // Arrange
  const db = openStore(":memory:");
  const item = (file, text) => ({ day: "2026-11-16", session: file.slice(0, 8), source: file, slice: 1, entries: { daily: [text], learned: [], friction: [], searched: [] } });

  // Act
  queuePending(db, item("abcd1234-0000-4000-8000-000000000001.jsonl", "[ticket] CH-1 first"), new Error("x"));
  queuePending(db, item("abcd1234-0000-4000-8000-000000000002.jsonl", "[ticket] CH-2 second"), new Error("x"));
  const rows = db.prepare("SELECT value FROM meta WHERE substr(key, 1, 14) = 'daily_pending:'").all();

  // Assert
  assert.equal(rows.length, 2, "neither payload overwrites the other");
});

test("an untagged daily line counts as this session only when no other known transcript shares its marker", () => {
  // Arrange
  const db = openStore(":memory:");
  const mine = "/p/abcd1234-0000-4000-8000-000000000001.jsonl";
  const theirs = "/p/abcd1234-0000-4000-8000-000000000002.jsonl";
  db.prepare("INSERT INTO cursors (source_path, offset, chunks, failures, failed_ts, ino) VALUES (?, 0, 0, 0, 0, '1')").run(mine);
  const item = { session: "abcd1234", source: path.basename(mine) };

  // Act
  const alone = sharesMarker(db, item);
  db.prepare("INSERT INTO cursors (source_path, offset, chunks, failures, failed_ts, ino) VALUES (?, 0, 0, 0, 0, '2')").run(theirs);
  const shared = sharesMarker(db, item);

  // Assert
  assert.equal(alone, false, "only this transcript has the marker");
  assert.equal(shared, true, "another transcript has it too");
});

test("an internal session stays skipped after the host appends turns to it", async () => {
  // Arrange
  const cfg = tmp();
  const file = session(cfg, "internal", [user(`The conversation so far, each turn of it answered already. ${pad}`)]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const first = await summarizeIdle(db, listTranscripts([cfg]), s);
  fs.appendFileSync(file, line(user(`a later turn ${pad}`, "2026-11-03T10:00:00Z")));
  age(file, 2 * HOUR);
  const second = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(s.calls.length, 0);
  assert.equal(first.summarized, 0);
  assert.equal(second.summarized, 0);
  assert.equal(second.automated, 1);
});

test("an internal session whose first prompt exceeds the head block stays skipped", async () => {
  // Arrange
  const cfg = tmp();
  const big = "y".repeat(300_000);
  session(cfg, "big", [user(`The conversation so far, each turn of it answered already. ${big}`)]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(s.calls.length, 0);
  assert.equal(r.summarized, 0);
  assert.equal(r.automated, 1);
});

test("an internal session whose first prompt exceeds the 16 MiB head cap stays skipped", async () => {
  // Arrange
  const cfg = tmp();
  const huge = "z".repeat(17 * 1024 * 1024);
  session(cfg, "huge", [user(`The conversation so far, each turn of it answered already. ${huge}`)]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(s.calls.length, 0);
  assert.equal(r.automated, 1);
});

test("a long ordinary first prompt is still summarized", async () => {
  // Arrange
  const cfg = tmp();
  session(cfg, "long", [user(`fix the login flow ${"w".repeat(200_000)}`)]);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const r = await summarizeIdle(db, listTranscripts([cfg]), s);

  // Assert
  assert.equal(r.automated ?? 0, 0);
  assert.ok(s.calls.length >= 1);
});

test("readFirstPrompt throws on a path it cannot read, so the sweep reports it per file", () => {
  // Arrange
  const dir = tmp();

  // Act + Assert
  assert.throws(() => readFirstPrompt(dir));
});

test("a failed head read counts as one failed file and does not reject the sweep", { skip: process.platform === "win32" }, async () => { // a Windows directory stats as size 0 and never reaches the read
  // Arrange
  const cfg = tmp();
  const good = session(cfg, "good", [user(`fix login ${pad}`), agent("done")]);
  const bad = path.join(path.dirname(good), "bad.jsonl");
  fs.mkdirSync(bad);
  age(bad, 2 * HOUR);
  const db = openStore(":memory:");
  const s = fake();

  // Act
  const r = await summarizeIdle(db, [{ file: bad, configDir: cfg }, { file: good, configDir: cfg }], s);

  // Assert
  assert.equal(r.failed, 1);
  assert.equal(r.summarized, 1);
});
