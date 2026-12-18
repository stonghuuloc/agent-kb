import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { acquireLock, getDoc, releaseLock, renewLock, upsertDoc } from "./store.js";
import { SOURCE_TYPE, TRANSCRIPT_TYPES, configDirs, cwdOfResume, isInternalPrompt, readDelta, readFirstPrompt } from "./adapters/claude-code.js";
import { backfillTier0 } from "./backfill.js";
import { allTranscripts, desktopDir, enabledSources } from "./adapters/claude-desktop.js";
import { NOTHING, summaryInput } from "./summarize.js";
import { scanConflicts, tagKind } from "./judge.js";
import { dailyDir, obsidianConfig, syncObsidian } from "./obsidian.js";
import { fullId, hasEntries, journalDocs, parseJournal, redactEntries, sessionId, today, writeDaily } from "./journal.js";
import { indexRoots, indexSources } from "./indexer.js";
import { buildGraph, graphConfig } from "./graph.js";
import { exportConcepts } from "./concepts.js";

export const IDLE_MS = 20 * 60_000;
const LOCK = "summarize";
// Each call renews the lock first, and one call ends well inside the TTL (claude CLI 5 min, API 5 min).
const LOCK_TTL_MS = 10 * 60_000;
// A slice with less conversation than this is not worth a model call; it waits until the session grows.
const MIN_SLICE_CHARS = 500;
// A session idle this long is finished: its last short slice is summarized instead of waiting forever.
export const FINAL_MS = 6 * 3_600_000;
// A finished session's tail shorter than this ("ok", "thanks") is not worth a call; the cursor just moves.
const TRIVIAL_CHARS = 50;
// A longer delta is cut into several slices, each kept whole by the model input clip.
const MAX_SLICE_CHARS = 50_000;
// A file that failed this many runs in a row, each in a run where another call succeeded, waits a week.
const MAX_FAILURES = 3;
const BACKOFF_MS = 7 * 86_400_000;
// A `sweep --ended` run (SessionEnd, PreCompact): a cap and a gap per run; the rest of a long session waits for the next hook or the timer.
export const ENDED_BUDGET = { limit: 8, pauseMs: 15_000, maxFailures: 1 };
// Sessions started in a scratch dir (scheduled tasks, monitors, agent work dirs) are not worth a call; AGENT_KB_SKIP_CWD (path-delimited prefixes; empty = none) replaces the list.
const SKIP_CWD = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders"];
export const skipCwdFromEnv = (env = process.env) => (env.AGENT_KB_SKIP_CWD === undefined ? SKIP_CWD : env.AGENT_KB_SKIP_CWD.split(path.delimiter).filter(Boolean));
// normalized first: `/tmp/../work` is not scratch, `/tmp-project` is not inside `/tmp`
const inside = (cwd, prefixes) => {
  if (!cwd) return false;
  const c = path.resolve(cwd);
  return prefixes.some((p) => {
    const r = path.resolve(p);
    return c === r || c.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
  });
};
const scratchSession = (db, file, skipCwd) =>
  !!skipCwd?.length && inside(cwdOfResume(db.prepare("SELECT resume_cmd FROM documents WHERE source_path = ?").get(file)?.resume_cmd), skipCwd);

// Slices a day across the timer, the hooks and the pins.
export const DAILY_SLICES = 40;

// Slices summarized today (local date), across processes and across the timer and the hooks; older days are dropped.
const dayKey = (now) => `summarized_day:${new Date(now).toLocaleDateString("en-CA")}`;
export const dailyUsed = (db, now = Date.now()) => Number(db.prepare("SELECT value FROM meta WHERE key = ?").get(dayKey(now))?.value ?? 0);
export function addDaily(db, n, now = Date.now()) {
  if (!n) return;
  const key = dayKey(now);
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = CAST(CAST(value AS INTEGER) + ? AS TEXT)").run(key, String(n), n);
  db.prepare("DELETE FROM meta WHERE key LIKE 'summarized_day:%' AND key < ?").run(key);
}
// Any failed file waits this long before its next try (an outage, or a bad slice while nothing else succeeds).
const RETRY_MS = 3_600_000;

/** sha256 of bytes [start, end) of `file`: offsets alone miss a same-length rewrite. */
export function sliceHash(file, start, end) {
  const buf = Buffer.alloc(end - start);
  const fd = fs.openSync(file, "r");
  try {
    for (let n = 0; n < buf.length; ) {
      const r = fs.readSync(fd, buf, n, buf.length - n, start + n);
      if (!r) break; // file shrank: the zero tail makes the hash differ
      n += r;
    }
  } finally {
    fs.closeSync(fd);
  }
  return crypto.createHash("sha256").update(buf).digest("hex");
}
// The first sweep after opt-in reaches back this far; older history is `agent-kb summarize`.
const FIRST_SWEEP_MS = 86_400_000;

// `sweep --ended` retries a held lock this often, for up to one lock TTL.
const ENDED_WAIT = { everyMs: 5_000, maxMs: LOCK_TTL_MS };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chunkPath = (file, n) => `${file}#w${n}`;

/**
 * Inside the slice's transaction: its daily entries are queued with the summary and cursor, so a process
 * stopped right after the commit still delivers them on the next sweep. Returns the queued item, or null.
 */
function stageDaily(db, daily, file, entries, slice) {
  if (!daily || !hasEntries(entries)) return null;
  const item = { day: today(), entries: redactEntries(entries), session: sessionId(file), source: path.basename(file), slice };
  queuePending(db, item, null);
  return item;
}

/**
 * After the slice is stored: journal lines as their own docs, then the day's note. A delivered item leaves the
 * queue; one that cannot be written (vault offline, the note kept changing) stays with its error, and the next
 * sweep delivers it without another model call.
 */
function journalSlice(db, daily, file, { entries, base, item }, event_ts) {
  if (!hasEntries(entries)) return;
  try {
    journalDocs(db, file, entries, { title: base?.title ?? file, resume_cmd: base?.resume_cmd ?? null, event_ts });
  } catch {}
  if (!daily || !item) return;
  try {
    writeDaily(daily, { ...item, shared: sharesMarker(db, item) });
    db.prepare("DELETE FROM meta WHERE key = ?").run(pendingKey(item));
  } catch (e) {
    queuePending(db, item, e);
  }
}

/**
 * Whether another transcript the kb knows shares this item's 8-char session marker: then an untagged daily line with
 * that marker may be the other session's, and must not count as this one's.
 */
export function sharesMarker(db, item) {
  if (!item.source || !item.session) return false;
  const own = fullId(item.source);
  const rows = db
    .prepare(
      `SELECT source_path FROM cursors WHERE instr(source_path, ?) > 0
       UNION SELECT source_path FROM scans WHERE instr(source_path, ?) > 0
       UNION SELECT source_path FROM documents WHERE instr(source_path, ?) > 0`,
    )
    .all(item.session, item.session, item.session);
  return rows.some((r) => {
    const id = fullId(r.source_path.replace(/#.*$/, ""));
    return id.startsWith(item.session) && id !== own;
  });
}

// One meta row per queued slice (`daily_pending:<day>:<session>:<slice>`), so a process adding one and a
// process delivering others never overwrite each other's rows. Past PENDING_MAX the oldest days make room.
const PENDING = "daily_pending:";
const PENDING_MAX = 500;
// day first, then the full transcript name (two sessions can share the 8-char marker), then the slice
// zero-padded so w10 sorts after w9
const pendingKey = (item) => `${PENDING}${item.day}:${item.source ?? item.session}:${String(item.slice).padStart(6, "0")}`;
const pendingRows = (db) => db.prepare("SELECT key, value FROM meta WHERE substr(key, 1, ?) = ? ORDER BY key").all(PENDING.length, PENDING);

export function queuePending(db, item, e) {
  const value = JSON.stringify({ ...item, error: e ? String(e?.message ?? e).slice(0, 200) : null });
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(pendingKey(item), value);
  const n = db.prepare("SELECT COUNT(*) AS n FROM meta WHERE substr(key, 1, ?) = ?").get(PENDING.length, PENDING).n;
  if (n > PENDING_MAX)
    db.prepare("DELETE FROM meta WHERE key IN (SELECT key FROM meta WHERE substr(key, 1, ?) = ? ORDER BY key LIMIT ?)").run(PENDING.length, PENDING, n - PENDING_MAX);
}

/**
 * Delivers queued daily entries, oldest day first; a delivered row is deleted, one that still fails keeps
 * its latest error. With daily notes off the queue is kept untouched and reported as `off`, not as a failure.
 */
export function deliverPending(db, daily) {
  const rows = pendingRows(db);
  if (!rows.length) return { delivered: 0, left: 0 };
  if (!daily) return { delivered: 0, left: rows.length, off: true };
  const drop = db.prepare("DELETE FROM meta WHERE key = ?");
  const note = db.prepare("UPDATE meta SET value = ? WHERE key = ?");
  let delivered = 0;
  let error = null;
  for (const r of rows) {
    const item = JSON.parse(r.value);
    try {
      writeDaily(daily, { ...item, shared: sharesMarker(db, item) });
      drop.run(r.key);
      delivered++;
    } catch (e) {
      error = String(e?.message ?? e).slice(0, 200);
      note.run(JSON.stringify({ ...item, error }), r.key);
    }
  }
  return { delivered, left: rows.length - delivered, ...(error && { error }) };
}

/**
 * The queue as this sweep leaves it: the rows delivered at its start, plus every row still waiting, including
 * a slice summarized in this sweep whose note could not be written. Empty when there is nothing to say.
 */
function pendingReport(db, daily, start) {
  let rows;
  try {
    rows = pendingRows(db);
  } catch (e) {
    return { dailyPending: { ...start, error: String(e?.message ?? e) } };
  }
  const error = start?.error ?? rows.map((r) => JSON.parse(r.value).error).filter(Boolean).at(-1);
  const out = { delivered: start?.delivered ?? 0, left: rows.length, ...(!daily && rows.length && { off: true }), ...(error && { error }) };
  return out.delivered || out.left || out.error ? { dailyPending: out } : {};
}

/** Size and mtime as numbers; the inode as exact text, read as a BigInt (NTFS inodes pass 2^53). */
export function fileStat(file) {
  const b = fs.statSync(file, { bigint: true });
  return { size: Number(b.size), mtimeMs: Number(b.mtimeNs) / 1e6, ino: b.ino.toString() };
}

/**
 * Summarizes the unsummarized bytes of each idle transcript, newest first. Each slice becomes its
 * own doc (`<file>#w1`, `#w2` …) beside the tier-0 row; `cursors` records the bytes done, so no
 * byte is summarized twice. Active files (written in the last `idleMs`) wait. A failed slice
 * keeps its cursor and is retried after an hour. One process at a time (lock in the store).
 *
 * `summarize` is null for an estimate: nothing is called or written; `slices` and `inputChars` give the cost.
 */
export async function summarizeIdle(db, transcripts, summarize, opts = {}) {
  const { now = Date.now(), idleMs = IDLE_MS, finalMs = FINAL_MS, since = 0, limit = Infinity, judges = null, daily = null, afterCommit = null, pauseMs = 0, maxFailures = MAX_FAILURES, sleep: nap = sleep, minChars = MIN_SLICE_CHARS, strictMin = false, skipCwd = null, meter = null } = opts;
  const counts = {
    summarized: 0, nothing: 0, skipped: 0, automated: 0, small: 0, active: 0, done: 0, old: 0, backoff: 0, failed: 0,
    slices: 0, inputChars: 0, locked: false, error: null,
  };
  const owner = crypto.randomUUID();
  if (summarize && !acquireLock(db, LOCK, owner, LOCK_TTL_MS, now)) return { ...counts, locked: true };
  const getCursor = db.prepare("SELECT offset, chunks, failures, failed_ts, ino FROM cursors WHERE source_path = ?");
  const setCursor = db.prepare(
    `INSERT INTO cursors (source_path, offset, chunks, failures, failed_ts, ino) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(source_path) DO UPDATE SET offset = excluded.offset, chunks = excluded.chunks,
       failures = excluded.failures, failed_ts = excluded.failed_ts, ino = excluded.ino`,
  );
  // Writes only while this run still holds the lock and the cursor is where the slice started:
  // a call can outlive the lock (a sleeping laptop) while another process moves the cursor on.
  const guarded = (file, offset, chunks, write) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const c = getCursor.get(file) ?? { offset: 0, chunks: 0 };
      if (!renewLock(db, LOCK, owner, LOCK_TTL_MS) || c.offset !== offset || c.chunks !== chunks) {
        db.exec("ROLLBACK");
        return false;
      }
      write();
      db.exec("COMMIT");
      return true;
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
  };
  const failedFiles = [];
  let succeeded = false;
  try {
    const files = [];
    for (const t of transcripts) {
      if (t.unreadable) continue;
      try {
        files.push({ file: t.file, type: t.sourceType ?? SOURCE_TYPE, st: fileStat(t.file), cur: getCursor.get(t.file) ?? { offset: 0, chunks: 0, failures: 0, failed_ts: 0, ino: "" } });
      } catch {
        counts.failed++;
      }
    }
    // newest first; a file that failed last time goes after the rest, so it cannot block them
    files.sort((a, b) => (a.cur.failed_ts > 0) - (b.cur.failed_ts > 0) || b.st.mtimeMs - a.st.mtimeMs);
    let failedInARow = 0;
    let called = false;
    run: for (const { file, type, st, cur } of files) {
      if (cur.offset && (st.size < cur.offset || (cur.ino && cur.ino !== st.ino))) {
        // another file now sits at this path (shorter, or a new inode): read it from the start;
        // old #wN docs stay, numbering goes on
        if (summarize && !guarded(file, cur.offset, cur.chunks, () => setCursor.run(file, 0, cur.chunks, cur.failures, cur.failed_ts, st.ino))) {
          counts.locked = true;
          break;
        }
        cur.offset = 0;
      }
      if (st.size <= cur.offset) {
        counts.done++;
        continue;
      }
      if (st.mtimeMs < since) {
        counts.old++;
        continue;
      }
      if (now - st.mtimeMs < idleMs) {
        counts.active++;
        continue;
      }
      if (cur.failed_ts && now - cur.failed_ts < (cur.failures >= MAX_FAILURES ? BACKOFF_MS : RETRY_MS)) {
        counts.backoff++;
        continue;
      }
      if (scratchSession(db, file, skipCwd)) {
        counts.automated++;
        continue;
      }
      let { offset, chunks, failures } = cur;
      let headChecked = false;
      while (offset < st.size) {
        // the day's ceiling is read and booked here, under the summarize lock: runs cannot both take the last slot
        if (counts.slices >= limit || (meter && meter.left() <= 0)) break run;
        try {
          // judged on the file's first prompt, not the delta: turns appended to a skipped session stay skipped
          if (!headChecked) {
            headChecked = true;
            if (isInternalPrompt(readFirstPrompt(file))) {
              counts.automated++;
              if (summarize) guarded(file, offset, chunks, () => setCursor.run(file, st.size, chunks, 0, 0, st.ino));
              break;
            }
          }
          const delta = readDelta(file, offset, MAX_SLICE_CHARS, minChars);
          const chars = delta.turns.reduce((n, t) => n + t.text.length, 0);
          const finished = now - st.mtimeMs >= finalMs;
          if (delta.end === offset || (chars < minChars && (strictMin || !finished))) {
            counts.small++;
            break;
          }
          if (chars < TRIVIAL_CHARS) {
            // a finished session's tail of tool output or a word or two: nothing to summarize
            if (summarize && !guarded(file, offset, chunks, () => setCursor.run(file, delta.end, chunks, 0, 0, st.ino))) {
              counts.locked = true;
              break run;
            }
            offset = delta.end;
            continue;
          }
          const input = summaryInput(delta.turns);
          counts.inputChars += input.length;
          counts.slices++;
          meter?.add();
          if (!summarize) {
            offset = delta.end;
            continue;
          }
          // pacing: a gap after every model call of this run; the lock is renewed after the wait
          if (called && pauseMs) await nap(pauseMs);
          called = true;
          if (!renewLock(db, LOCK, owner, LOCK_TTL_MS)) {
            counts.locked = true; // the lock expired and another process took it: stop, it carries on
            break run;
          }
          // triage may skip the call, never delete: the cursor moves like NOTHING, and `pin` can bring the slice back
          // hash the bytes triage judges, before the call: a rewrite during it must not be fingerprinted as this slice
          const hash = judges?.acts("triage") ? sliceHash(file, offset, delta.end) : null;
          const tri = judges?.has("triage") ? await judges.run("triage", { text: input }) : null;
          if (tri && judges.acts("triage") && tri.label === "skip") {
            const skipped = guarded(file, offset, chunks, () => {
              judges.log("triage", [file], tri, { acted: true, sliceStart: offset, sliceEnd: delta.end, sliceHash: hash });
              setCursor.run(file, delta.end, chunks, 0, 0, st.ino);
            });
            if (!skipped) {
              counts.locked = true;
              break run;
            }
            counts.skipped++;
            offset = delta.end;
            continue;
          }
          const note = (await summarize(input)).trim();
          const keep = note && note !== NOTHING;
          if (keep && judges?.has("kind") && !renewLock(db, LOCK, owner, LOCK_TTL_MS)) {
            counts.locked = true;
            break run;
          }
          const kind = keep ? await tagKind(judges, note) : null;
          let journal = null;
          const wrote = guarded(file, offset, chunks, () => {
            if (keep) {
              const base = getDoc(db, file);
              const split = parseJournal(note);
              journal = { entries: split.entries, base, item: stageDaily(db, daily, file, split.entries, chunks + 1) };
              upsertDoc(db, {
                source_path: chunkPath(file, chunks + 1),
                source_type: type,
                tier: kind.tier,
                title: `${base?.title ?? file} (#w${chunks + 1})`,
                content: split.text.trim() ? split.text : note,
                event_ts: delta.lastActivity ?? Math.trunc(st.mtimeMs),
                resume_cmd: base?.resume_cmd ?? null,
              });
            }
            setCursor.run(file, delta.end, chunks + (keep ? 1 : 0), 0, 0, st.ino);
          });
          if (!wrote) {
            counts.locked = true;
            break run;
          }
          afterCommit?.(file); // test seam: a process stopped between the commit and the note write
          if (tri) judges.log("triage", [file], tri, { sliceStart: offset, sliceEnd: delta.end });
          if (keep) {
            chunks++;
            counts.summarized++;
            if (journal) journalSlice(db, daily, file, journal, delta.lastActivity ?? Math.trunc(st.mtimeMs));
            if (kind.judgment) judges.log("kind", [chunkPath(file, chunks)], kind.judgment, { acted: judges.acts("kind") });
            await scanConflicts(db, judges, chunkPath(file, chunks)).catch(() => {}); // flags only; never fails the slice
          } else counts.nothing++;
          offset = delta.end;
          failures = 0;
          failedInARow = 0;
          succeeded = true;
        } catch (e) {
          // model or read error: the cursor did not move, so a later run retries this slice
          counts.failed++;
          counts.error = String(e?.message ?? e).slice(0, 300);
          if (summarize) failedFiles.push({ file, offset, chunks, failures, ino: st.ino });
          if (++failedInARow >= maxFailures) break run; // no key, no CLI, rate limit: stop instead of failing every file
          break;
        }
      }
    }
    // A failure counts against a file only when another call in this run worked; an outage counts against
    // none. Either way the file moves to the back of the next run.
    for (const f of failedFiles) {
      const ok = guarded(f.file, f.offset, f.chunks, () =>
        setCursor.run(f.file, f.offset, f.chunks, f.failures + (succeeded ? 1 : 0), now, f.ino),
      );
      if (!ok) break;
    }
  } finally {
    if (summarize) releaseLock(db, LOCK, owner);
  }
  return counts;
}

/**
 * Summarizes the slices triage skipped and the user then said were worth keeping (`pin`, `label … yes`).
 * Each becomes the next `#wN` doc; the cursor offset stays where it is. A slice whose bytes changed since
 * (the transcript was replaced: offsets or slice hash differ) cannot be rebuilt and is given up. One lock, like `summarizeIdle`.
 */
export async function summarizePinned(db, summarize, now = Date.now(), daily = null, { limit = Infinity, pauseMs = 0, maxFailures = MAX_FAILURES, gapFirst = false, skipCwd = null, meter = null, sleep: nap = sleep } = {}) {
  const counts = { calls: 0, summarized: 0, nothing: 0, lost: 0, failed: 0, locked: false, backoff: false, error: null };
  const queue = () => db.prepare("SELECT id, docs, slice_start, slice_end, slice_hash, failures FROM judgments WHERE point = 'triage' AND acted = 1 AND truth = 'yes' AND redone = 0 ORDER BY id").all();
  if (!summarize || !queue().length) return counts;
  const failedAt = db.prepare("SELECT value FROM meta WHERE key = 'pinned_failed_ts'").get()?.value ?? 0;
  if (now - failedAt < RETRY_MS) return { ...counts, backoff: true };
  const owner = crypto.randomUUID();
  if (!acquireLock(db, LOCK, owner, LOCK_TTL_MS, now)) return { ...counts, locked: true };
  let failedInARow = 0;
  try {
    const pending = queue(); // read under the lock: another process may have finished a pin since
    const done = db.prepare("UPDATE judgments SET redone = 1 WHERE id = ?");
    for (const j of pending) {
      if (counts.calls >= limit || (meter && meter.left() <= 0)) break;
      const file = JSON.parse(j.docs)[0];
      if (scratchSession(db, file, skipCwd)) continue; // stays queued for a manual sweep
      let journal = null;
      try {
        // bounded at the skipped slice's end: a session that grew since still yields exactly that slice
        const delta = fs.existsSync(file) ? readDelta(file, j.slice_start, MAX_SLICE_CHARS, MIN_SLICE_CHARS, j.slice_end) : null;
        const cursor = db.prepare("SELECT chunks FROM cursors WHERE source_path = ?").get(file);
        if (!delta || delta.end !== j.slice_end || !cursor || (j.slice_hash && sliceHash(file, j.slice_start, j.slice_end) !== j.slice_hash)) {
          done.run(j.id);
          counts.lost++;
          continue;
        }
        if ((counts.calls || gapFirst) && pauseMs) {
          await nap(pauseMs);
          // the wait may outlive the lock: stop before a call another process may already have made
          if (!renewLock(db, LOCK, owner, LOCK_TTL_MS)) {
            counts.locked = true;
            break;
          }
        }
        counts.calls++;
        meter?.add();
        const note = (await summarize(summaryInput(delta.turns))).trim();
        db.exec("BEGIN IMMEDIATE");
        try {
          const c = db.prepare("SELECT chunks FROM cursors WHERE source_path = ?").get(file);
          if (!renewLock(db, LOCK, owner, LOCK_TTL_MS)) {
            db.exec("ROLLBACK");
            counts.locked = true;
            break;
          }
          if (!c) {
            done.run(j.id);
            counts.lost++;
          } else if (note && note !== NOTHING) {
            const base = getDoc(db, file);
            const split = parseJournal(note);
            journal = { entries: split.entries, base, item: stageDaily(db, daily, file, split.entries, c.chunks + 1) };
            upsertDoc(db, {
              source_path: chunkPath(file, c.chunks + 1),
              source_type: base?.source_type ?? SOURCE_TYPE,
              tier: "episodic",
              title: `${base?.title ?? file} (#w${c.chunks + 1})`,
              content: split.text.trim() ? split.text : note,
              event_ts: delta.lastActivity ?? base?.event_ts ?? null,
              resume_cmd: base?.resume_cmd ?? null,
            });
            db.prepare("UPDATE cursors SET chunks = ? WHERE source_path = ?").run(c.chunks + 1, file);
            done.run(j.id);
            counts.summarized++;
            failedInARow = 0;
          } else {
            done.run(j.id);
            counts.nothing++;
            failedInARow = 0;
          }
          db.exec("COMMIT");
          if (journal) journalSlice(db, daily, file, journal, delta.lastActivity ?? null);
        } catch (e) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw e;
        }
      } catch (e) {
        // a model or read error: retry in an hour; a slice that fails 3 times is given up, so it cannot block the pins after it
        counts.failed++;
        counts.error = String(e?.message ?? e).slice(0, 300);
        db.prepare("INSERT INTO meta (key, value) VALUES ('pinned_failed_ts', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(now);
        db.prepare("UPDATE judgments SET failures = failures + 1 WHERE id = ?").run(j.id);
        if (j.failures + 1 >= MAX_FAILURES) {
          done.run(j.id);
          counts.lost++;
        }
        if (++failedInARow >= maxFailures) break; // an outage, not one bad slice
      }
    }
  } finally {
    releaseLock(db, LOCK, owner);
  }
  return counts;
}

/**
 * The oldest mtime a background sweep summarizes: sessions changed since summaries were turned on
 * (the first sweep stores it), so opting in never bills the whole history. `summarize` covers the rest.
 */
export function sweepSince(db, now = Date.now()) {
  // two first sweeps may race: the first insert wins and both read it back
  db.prepare("INSERT INTO meta (key, value) VALUES ('sweep_since', ?) ON CONFLICT(key) DO NOTHING").run(now - FIRST_SWEEP_MS);
  return db.prepare("SELECT value FROM meta WHERE key = 'sweep_since'").get().value;
}

/**
 * Flags docs whose transcript the host app deleted (`transcript_gone`), and clears the flag when
 * the file is back (an unmounted drive). Summaries stay searchable either way.
 */
export function markGone(db) {
  const rows = db.prepare("SELECT id, source_path, transcript_gone FROM documents WHERE source_type IN (SELECT value FROM json_each(?))").all(JSON.stringify(TRANSCRIPT_TYPES));
  const set = db.prepare("UPDATE documents SET transcript_gone = ? WHERE id = ?");
  const gone = new Set();
  for (const r of rows) {
    const transcript = r.source_path.replace(/#w\d+$/, "");
    const g = fs.existsSync(transcript) ? 0 : 1;
    if (g !== r.transcript_gone) set.run(g, r.id);
    if (g) gone.add(transcript);
  }
  return gone.size; // transcripts, not docs
}

/**
 * One sweeper tick: index changed transcripts (tier 0), flag deleted ones, then summarize idle ones
 * when a summarizer is set. `ended` names one transcript whose session just ended: only it is
 * summarized, with no idle wait; a held lock is retried for up to 10 min. With a vault configured
 * (AGENT_KB_VAULT) the notes are synced last; `budget` (timer ticks) is passed on to `summarizeIdle` (idleMs, limit, pauseMs, maxFailures); a vault error is reported, never thrown.
 */
export async function sweepOnce(db, { summarize = null, ended = null, dirs = configDirs(), desktop = desktopDir(), sources = enabledSources(), wait = ENDED_WAIT, judges = null, env = process.env, index = null, graph = false, budget = null, now = Date.now() } = {}) {
  judges?.refresh();
  const all = allTranscripts(dirs, desktop, sources);
  // an ended session touches only its own file; a path outside the config dirs matches nothing.
  // The host may name it through a linked profile dir, which is listed under the real one.
  let transcripts = all;
  if (ended) {
    transcripts = all.filter((t) => t.file === ended);
    const r = transcripts.length ? null : realPath(ended);
    if (r) transcripts = all.filter((t) => !t.unreadable && realPath(t.file) === r);
  }
  if (!ended) dropAliases(db, all);
  const t0 = await backfillTier0(db, transcripts);
  // static sources (`index` = roots) only on the tick: the SessionEnd hook has a 1.5 s budget
  let statics = null;
  try {
    if (index?.length) statics = indexSources(db, { roots: index });
  } catch {
    statics = null; // a broken root must not stop a sweep
  }
  const gone = ended ? 0 : markGone(db);
  // a hook run or a budgeted tick: capped, paced, no scratch-dir sessions; a manual `sweep` is none of these
  const metered = !!(ended || budget);
  const opts = {
    since: sweepSince(db),
    judges,
    ...(ended ? { idleMs: 0, finalMs: 0, ...ENDED_BUDGET } : budget),
    ...(metered && { sleep: wait.sleep, skipCwd: skipCwdFromEnv(env) }),
  };
  // a hook run, lock-retry passes included, stays inside its own cap and what is left of the day's ceiling;
  // read on every pass: the process it waited for (a timer tick) spends the same ceiling
  // timer, hooks and pins book each slice against one ceiling, inside the lock that serializes them
  const meter = metered ? { left: () => DAILY_SLICES - dailyUsed(db, now), add: () => addDaily(db, 1, now) } : null;
  let dispatched = 0;
  const endedLeft = () => Math.max(0, Math.min(ENDED_BUDGET.limit - dispatched, DAILY_SLICES - dailyUsed(db, now)));
  const summarizeCounted = async () => {
    const r = await summarizeIdle(db, transcripts, summarize, { ...opts, ...(ended && { limit: endedLeft() }), daily, meter });
    dispatched += r.slices;
    return r;
  };
  // the daily journal: <vault>/daily by default; a config error is reported on the result, never thrown mid-sweep
  let daily = null;
  let dailyError = null;
  try {
    daily = dailyDir(env);
  } catch (e) {
    dailyError = String(e?.message ?? e);
  }
  let pendingOut = null;
  try {
    pendingOut = deliverPending(db, daily);
  } catch (e) {
    pendingOut = { error: String(e?.message ?? e) };
  }
  const work = summarize && !(ended && (!transcripts.length || !endedLeft()));
  let s = work ? await summarizeCounted() : null;
  // an ended session waits its turn: several sessions closing at once, or a tick mid-run, hold the lock
  for (const until = Date.now() + wait.maxMs; ended && s?.locked && endedLeft() && Date.now() < until; ) {
    await (wait.sleep ?? sleep)(wait.everyMs);
    s = await summarizeCounted();
  }
  // a budgeted tick: the pins get what the idle run left, after its gap, and none after a failed call
  const left = budget ? { limit: budget.limit - (s?.slices ?? 0), pauseMs: budget.pauseMs, maxFailures: budget.maxFailures, gapFirst: !!s?.slices, skipCwd: opts.skipCwd, meter, sleep: wait.sleep } : {};
  const pinned = summarize && !ended && !(budget && s?.error) ? await summarizePinned(db, summarize, Date.now(), daily, left) : null;
  // after the pins: notes rebuilt from a pin reach the vault in the same sweep
  let obsidian = null;
  try {
    const cfg = obsidianConfig(env);
    if (cfg) obsidian = syncObsidian(db, cfg);
  } catch (e) {
    obsidian = { error: String(e?.message ?? e) };
  }
  // the entity layer and the concept notes it renders: once a day, on the tick, never on the ended fast path
  let graphOut = null;
  if (graph && !ended) {
    try {
      const last = Number(db.prepare("SELECT value FROM meta WHERE key = 'graph_built_at'").get()?.value ?? 0);
      if (now - last >= 24 * 3_600_000) {
        const built = buildGraph(db, graphConfig(env));
        const cfg = obsidianConfig(env);
        graphOut = { ...built, concepts: cfg ? exportConcepts(db, cfg.vault) : null };
        // a concept note that kept changing is retried on the next tick, not a day later
        if (!graphOut.concepts?.conflict)
          db.prepare("INSERT INTO meta (key, value) VALUES ('graph_built_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(now));
      }
    } catch (e) {
      graphOut = { error: String(e?.message ?? e) };
    }
  }
  return { t0, index: statics, graph: graphOut, gone, s, pinned, obsidian, ...(dailyError && { daily: { error: dailyError } }), ...pendingReport(db, daily, pendingOut) };
}

/**
 * Claims the next tick across processes: true for at most one caller per `gapMs`. Every open
 * session runs its own MCP server, and only one of them should sweep. `key` keeps index-only
 * ticks from consuming the claim of a server that summarizes.
 */
export function claimTick(db, gapMs, now = Date.now(), key = "last_tick") {
  const r = db
    .prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE meta.value <= ?")
    .run(key, now, now - gapMs);
  return r.changes === 1;
}

const realPath = (f) => {
  try {
    return fs.realpathSync(f);
  } catch {
    return null;
  }
};

/**
 * Folds rows filed under a path that is no longer listed but is the same file as a listed one (a
 * profile dir linking its `projects` to ~/.claude/projects, indexed before such dirs were listed once).
 * Its tier-0 row and scan go: the listed path has its own. Of the two sets of summaries and cursors,
 * the one that got further through the transcript is kept under the listed path. Returns the paths folded.
 */
export function dropAliases(db, transcripts) {
  const listed = new Set(transcripts.filter((t) => !t.unreadable).map((t) => t.file));
  const known = db
    .prepare("SELECT source_path FROM documents WHERE source_type IN (SELECT value FROM json_each(?)) UNION SELECT source_path FROM cursors UNION SELECT source_path FROM scans WHERE source_path NOT LIKE '%.md'")
    .all(JSON.stringify(TRANSCRIPT_TYPES))
    .map((r) => r.source_path.replace(/#w\d+$/, ""));
  // unlisted and still on disk (a transcript deleted by the host is markGone's business)
  const candidates = [...new Set(known)].filter((f) => !listed.has(f)).map((f) => [f, realPath(f)]).filter(([, r]) => r);
  if (!candidates.length) return 0;
  const byReal = new Map();
  for (const f of listed) {
    const r = realPath(f);
    if (r) byReal.set(r, f);
  }
  const chunks = "substr(source_path, 1, length(?)) = ?"; // `<alias>#w…`, with no LIKE/GLOB escaping
  const q = {
    delDoc: db.prepare("DELETE FROM documents WHERE source_path = ?"),
    delScan: db.prepare("DELETE FROM scans WHERE source_path = ?"),
    cursor: db.prepare("SELECT offset FROM cursors WHERE source_path = ?"),
    delChunks: db.prepare(`DELETE FROM documents WHERE ${chunks}`),
    delCursor: db.prepare("DELETE FROM cursors WHERE source_path = ?"),
    moveChunks: db.prepare(`UPDATE documents SET source_path = ? || substr(source_path, length(?) + 1) WHERE ${chunks}`),
    moveCursor: db.prepare("UPDATE cursors SET source_path = ? WHERE source_path = ?"),
  };
  let folded = 0;
  for (const [alias, r] of candidates) {
    const target = byReal.get(r);
    if (!target) continue; // a file outside the listed dirs
    const prefix = `${alias}#w`;
    db.exec("BEGIN IMMEDIATE");
    try {
      q.delDoc.run(alias);
      q.delScan.run(alias);
      // keep the summaries of whichever path got further; a tie keeps the listed path's
      const mine = q.cursor.get(target);
      const theirs = q.cursor.get(alias);
      if (mine && (!theirs || mine.offset >= theirs.offset)) {
        q.delChunks.run(prefix, prefix);
        q.delCursor.run(alias);
      } else {
        const own = `${target}#w`;
        q.delChunks.run(own, own);
        q.delCursor.run(target);
        q.moveChunks.run(target, alias, prefix, prefix);
        q.moveCursor.run(target, alias);
      }
      db.exec("COMMIT");
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
    folded++;
  }
  return folded;
}
