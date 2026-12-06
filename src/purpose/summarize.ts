// LLM upgrade pass: rewrites heuristic/docstring purposes with model-written ones.
// The queue IS the table (rows whose purpose isn't llm-written for the current content), so it is resumable.
import { all, type DB, get, nowIso } from '../db/db.ts';
import type { Llm } from '../llm/client.ts';
import { parseJsonObject } from '../llm/json.ts';

const BATCH = 6;
const ORDER = "CASE kind WHEN 'method' THEN 1 WHEN 'function' THEN 1 WHEN 'class' THEN 2 WHEN 'file' THEN 3 ELSE 4 END";

export interface SummarizeStats { summarized: number; failed: number; remaining: number; ms: number }

export async function summarize(db: DB, llm: Llm, opts: { limit: number; repo?: string; kinds?: string[] }): Promise<SummarizeStats> {
  const t0 = Date.now();
  const where = ["(purpose_source IS NOT 'llm' OR purpose_hash IS NOT content_hash)"];
  const params: string[] = [];
  if (opts.repo) { where.push('repo_uri = ?'); params.push(opts.repo); }
  if (opts.kinds?.length) where.push(`kind IN (${opts.kinds.map(() => '?').join(',')})`), params.push(...opts.kinds);
  const rows = all(db, `SELECT key, kind, repo_uri, file_path, class_name, symbol_name, signature, doc, code, content_hash, purpose FROM entries WHERE ${where.join(' AND ')} ORDER BY ${ORDER}, repo_uri, file_path LIMIT ?`, ...params, opts.limit);
  const upd = db.prepare("UPDATE entries SET purpose = ?, purpose_source = 'llm', purpose_model = ?, purpose_hash = ? WHERE key = ? AND content_hash = ?");
  let summarized = 0;
  let failed = 0;
  const batches: Array<typeof rows> = [];
  for (let i = 0; i < rows.length; i += BATCH) batches.push(rows.slice(i, i + BATCH));
  // All batches are issued at once; the provider's semaphore bounds real concurrency.
  await Promise.all(batches.map(async (batch) => {
    const items = await Promise.all(batch.map(async (r, j) => {
      const label = r.kind === 'repo' ? `repository ${r.repo_uri}` : r.kind === 'file' ? `file ${r.file_path}` : `${r.kind} ${[r.class_name, r.symbol_name].filter(Boolean).join('.')} in ${r.file_path}`;
      const body = r.kind === 'file' || r.kind === 'repo' ? await childContext(db, llm, r) : String(r.code ?? r.signature ?? '').slice(0, 1800);
      return `### ${j + 1}: ${label}\n${body}`;
    }));
    const prompt = `You document a codebase. For each numbered item write ONE sentence (max 30 words) saying what it is for, in plain business terms where possible. Do not start with "This".\nReturn only JSON: {"1": "...", "2": "..."}\n\n${items.join('\n\n')}`;
    try {
      const out = parseJsonObject(await llm.complete(prompt, { json: true, kind: 'summary' }));
      batch.forEach((r, j) => {
        const text = out?.[String(j + 1)];
        if (typeof text === 'string' && text.trim().length > 5) {
          upd.run(text.trim().slice(0, 400), llm.model, String(r.content_hash), String(r.key), String(r.content_hash));
          summarized++;
        } else failed++;
      });
    } catch (e) {
      failed += batch.length;
      process.stderr.write(`summarize batch failed: ${(e as Error).message}\n`);
    }
  }));
  const remaining = Number(get(db, `SELECT count(*) n FROM entries WHERE ${where.join(' AND ')}`, ...params)?.n ?? 0);
  db.prepare("INSERT INTO meta(key, value) VALUES ('last_summarize', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(nowIso());
  return { summarized, failed, remaining, ms: Date.now() - t0 };
}

/** Symbols per rollup chunk. A file with more children than this is summarized map-reduce style. */
const ROLLUP_CHUNK = 40;

/** Files and repos are summarized from their children's purposes (cheaper and better than raw code).
 *  Large files (hundreds of symbols) are chunked: each chunk of child purposes is condensed to one line
 *  first, so the file rollup sees the whole file, not just its first N symbols. Chunk calls are cached. */
async function childContext(db: DB, llm: Llm, r: Record<string, unknown>): Promise<string> {
  if (r.kind === 'file') {
    const kids = all(db, "SELECT kind, class_name, symbol_name, start_line, purpose FROM entries WHERE repo_uri = ? AND file_path = ? AND kind != 'file' ORDER BY start_line", String(r.repo_uri), String(r.file_path));
    const lines = kids.map((k) => `- ${k.kind} ${[k.class_name, k.symbol_name].filter(Boolean).join('.')}: ${k.purpose}`);
    if (!lines.length) return String(r.code ?? '').slice(0, 1500);
    if (lines.length <= ROLLUP_CHUNK) return lines.join('\n');
    const chunks: string[][] = [];
    for (let i = 0; i < lines.length; i += ROLLUP_CHUNK) chunks.push(lines.slice(i, i + ROLLUP_CHUNK));
    const parts = await Promise.all(chunks.map(async (c, i) => {
      const startLine = kids[i * ROLLUP_CHUNK]?.start_line;
      try {
        const out = await llm.complete(`These are consecutive symbols from one source file (part ${i + 1} of ${chunks.length}). In ONE sentence (max 35 words) say what this part of the file does. Reply with just the sentence.\n\n${c.join('\n')}`, { kind: 'summary', maxTokens: 120 });
        return `- part ${i + 1} (from line ${startLine}, ${c.length} symbols): ${out.trim().split('\n')[0]}`;
      } catch {
        return `- part ${i + 1} (from line ${startLine}): ${c.slice(0, 5).map((l) => l.slice(2)).join('; ')}`;
      }
    }));
    return `Large file: ${kids.length} symbols in ${chunks.length} parts.\n${parts.join('\n')}`;
  }
  const files = all(db, "SELECT file_path, purpose FROM entries WHERE repo_uri = ? AND kind = 'file' ORDER BY length(file_path) LIMIT 30", String(r.repo_uri));
  return `README excerpt:\n${String(r.code ?? '').slice(0, 1200)}\nFiles:\n${files.map((f) => `- ${f.file_path}: ${f.purpose}`).join('\n')}`;
}
