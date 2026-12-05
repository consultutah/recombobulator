// Semantic vectors via Ollama embeddings (default embeddinggemma). Keyed by entry content_hash, so only
// new/changed entries are embedded on each run.
import { OLLAMA_URL } from '../config.ts';
import { all, type DB } from '../db/db.ts';

export const embedText = (r: Record<string, unknown>) =>
  [`${r.kind} ${[r.class_name, r.symbol_name].filter(Boolean).join('.')}`, r.file_path, r.signature, r.purpose, r.doc].filter(Boolean).join('\n').slice(0, 1500);

export async function embed(model: string, inputs: string[]): Promise<Float32Array[]> {
  const res = await fetch(`${OLLAMA_URL}/api/embed`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ model, input: inputs }) });
  if (!res.ok) throw new Error(`ollama embed ${res.status}: ${await res.text()}`);
  const body = (await res.json()) as { embeddings: number[][] };
  return body.embeddings.map((e) => normalize(Float32Array.from(e)));
}

function normalize(v: Float32Array): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < v.length; i++) v[i]! /= n;
  return v;
}

export async function embedPending(db: DB, model: string, limit: number): Promise<{ embedded: number; remaining: number; ms: number }> {
  const t0 = Date.now();
  const pending = `FROM entries e LEFT JOIN embeddings v ON v.entry_key = e.key WHERE v.entry_key IS NULL OR v.content_hash != e.content_hash || coalesce(e.purpose_hash,'') OR v.model != ?`;
  const rows = all(db, `SELECT e.key, e.kind, e.class_name, e.symbol_name, e.file_path, e.signature, e.purpose, e.doc, e.content_hash, e.purpose_hash ${pending} LIMIT ?`, model, limit);
  const up = db.prepare('INSERT INTO embeddings(entry_key, model, content_hash, dim, vec) VALUES (?,?,?,?,?) ON CONFLICT(entry_key) DO UPDATE SET model = excluded.model, content_hash = excluded.content_hash, dim = excluded.dim, vec = excluded.vec');
  for (let i = 0; i < rows.length; i += 32) {
    const batch = rows.slice(i, i + 32);
    const vecs = await embed(model, batch.map(embedText));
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
