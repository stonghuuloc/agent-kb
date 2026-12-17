import fs from "node:fs";
import { upsertDoc } from "./store.js";
import { redact } from "./redact.js";
import { SOURCE_TYPE, isInternalPrompt, readSession, resumeCmd } from "./adapters/claude-code.js";
import { clip } from "./text.js";

export const MAX_CHARS = 32_000;

/** Fallback title: the first prompt without markup (<teammate-message …>), one line. */
const firstLine = (p) => p.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);

/**
 * Tier 0: every transcript on disk becomes a searchable, resumable doc of its title and the
 * user's own prompts. No model call. Unchanged files (same size and mtime) are skipped.
 * A transcript's `title` (from Claude Desktop) wins over the transcript's own.
 */
export async function backfillTier0(db, transcripts) {
  const getScan = db.prepare("SELECT size, mtime_ms FROM scans WHERE source_path = ?");
  const setScan = db.prepare(
    `INSERT INTO scans (source_path, size, mtime_ms) VALUES (?, ?, ?)
     ON CONFLICT(source_path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms`,
  );
  const counts = { indexed: 0, unchanged: 0, empty: 0, failed: 0 };
  const getTitle = db.prepare("SELECT title FROM documents WHERE source_path = ?");
  for (const { file, configDir, unreadable, title, sourceType = SOURCE_TYPE, resumable = true } of transcripts) {
    if (unreadable) {
      counts.failed++;
      continue;
    }
    try {
      const st = fs.statSync(file);
      const mtime = Math.trunc(st.mtimeMs);
      const cur = getScan.get(file);
      // unchanged, unless Desktop renamed the session since the last index
      const renamed = title && getTitle.get(file)?.title !== redact(title).text;
      if (cur && cur.size === st.size && cur.mtime_ms === mtime && !renamed) {
        counts.unchanged++;
        continue;
      }
      const s = await readSession(file);
      if (isInternalPrompt(s.prompts[0])) counts.empty++;
      else if (s.prompts.length) {
        upsertDoc(db, {
          source_path: file,
          source_type: sourceType,
          tier: "episodic",
          title: title ?? s.title ?? firstLine(redact(s.prompts[0]).text),
          // Redact before clipping: a cut inside a secret would leave a fragment no rule recognises.
          content: clip(redact(s.prompts.join("\n\n")).text, MAX_CHARS),
          event_ts: s.lastActivity ?? mtime,
          resume_cmd: resumable ? resumeCmd(s, configDir) : null,
        });
        counts.indexed++;
      } else counts.empty++;
      setScan.run(file, st.size, mtime);
    } catch {
      counts.failed++; // vanished or unreadable mid-scan; the next run retries it
    }
  }
  return counts;
}
