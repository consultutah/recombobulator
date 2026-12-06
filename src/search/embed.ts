// Semantic vectors from any embedding provider (default ollama:embeddinggemma; openai/openrouter/compat work too).
// One vector per entry (per symbol, plus file and repo rollups), keyed by content_hash + purpose_hash, so only
// new/changed entries are embedded on each run and nothing is re-billed.
import { all, type DB } from '../db/db.ts';
import type { Embedder } from '../llm/client.ts';

export const embedText = (r: Record<string, unknown>) =>
  [`${r.kind} ${[r.class_name, r.symbol_name].filter(Boolean).join('.')}`, r.file_path, r.signature, r.purpose, r.doc].filter(Boolean).join('\n').slice(0, 1500);

export async function embedPending(db: DB, embedder: Embedder, limit: number): Promise<{ embedded: number; remaining: number; ms: number }> {
  const t0 = Date.now();
  const model = embedder.model;
  const pending = `FROM entries e LEFT JOIN embeddings v ON v.entry_key = e.key WHERE v.entry_key IS NULL OR v.content_hash != e.content_hash || coalesce(e.purpose_hash,'') OR v.model != ?`;
  const rows = all(db, `SELECT e.key, e.kind, e.class_name, e.symbol_name, e.file_path, e.signature, e.purpose, e.doc, e.content_hash, e.purpose_hash ${pending} LIMIT ?`, model, limit);
  const up = db.prepare('INSERT INTO embeddings(entry_key, model, content_hash, dim, vec) VALUES (?,?,?,?,?) ON CONFLICT(entry_key) DO UPDATE SET model = excluded.model, content_hash = excluded.content_hash, dim = excluded.dim, vec = excluded.vec');
  for (let i = 0; i < rows.length; i += 32) {
    const batch = rows.slice(i, i + 32);
    const vecs = await embedder.embed(batch.map(embedText));
    db.exec('BEGIN');
    batch.forEach((r, j) => up.run(String(r.key), model, `${r.content_hash}${r.purpose_hash ?? ''}`, vecs[j]!.length, new Uint8Array(vecs[j]!.buffer)));
    db.exec('COMMIT');
  }
  const remaining = Number((db.prepare(`SELECT count(*) n ${pending}`).get(model) as { n: number }).n);
  return { embedded: rows.length, remaining, ms: Date.now() - t0 };
}

export const toVec = (blob: Uint8Array) => new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / 4);
export function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}
