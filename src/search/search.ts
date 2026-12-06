// Keyword (FTS5/BM25), semantic (cosine over embeddings), and hybrid (reciprocal-rank fusion) search.
import { all, type DB, get } from '../db/db.ts';
import { embedderFrom } from '../llm/client.ts';
import { dot, toVec } from './embed.ts';

export type SearchMode = 'keyword' | 'semantic' | 'hybrid';
export interface SearchOpts { mode?: SearchMode; kind?: string; repo?: string; limit?: number }
export interface SearchHit {
  key: string; kind: string; repo_uri: string; file_path: string | null; class_name: string | null; symbol_name: string | null;
  signature: string | null; purpose: string | null; purpose_source: string | null; start_line: number | null; end_line: number | null; score: number; matched: SearchMode[];
}

const COLS = 'e.key, e.kind, e.repo_uri, e.file_path, e.class_name, e.symbol_name, e.signature, e.purpose, e.purpose_source, e.start_line, e.end_line';

function filters(opts: SearchOpts): { sql: string; params: string[] } {
  const w: string[] = [];
  const params: string[] = [];
  if (opts.kind) { w.push('e.kind = ?'); params.push(opts.kind); }
  if (opts.repo) { w.push("(e.repo_uri = ? OR e.repo_uri LIKE '%/' || ?)"); params.push(opts.repo, opts.repo); }
  return { sql: w.length ? ' AND ' + w.join(' AND ') : '', params };
}

/** Split camelCase so "getUser" also matches "get user"; OR the terms and let BM25 rank. */
export function ftsQuery(q: string): string {
  const toks = q.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]{2,}/g) ?? [];
  const STOP = new Set(['the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'want', 'build', 'new', 'app', 'how', 'does', 'what', 'where', 'which', 'like', 'make', 'our', 'need']);
  return [...new Set(toks.filter((t) => !STOP.has(t)))].map((t) => `"${t}"*`).join(' OR ');
}

export function keywordSearch(db: DB, q: string, opts: SearchOpts = {}): SearchHit[] {
  const match = ftsQuery(q);
  if (!match) return [];
  const f = filters(opts);
  return all(db, `SELECT ${COLS}, -bm25(entries_fts, 2.0, 4.0, 6.0, 2.0, 1.0, 3.0) AS score FROM entries_fts JOIN entries e ON e.id = entries_fts.rowid WHERE entries_fts MATCH ?${f.sql} ORDER BY score DESC LIMIT ?`, match, ...f.params, opts.limit ?? 20)
    .map((r) => ({ ...(r as unknown as SearchHit), matched: ['keyword'] }));
}

export async function semanticSearch(db: DB, q: string, opts: SearchOpts = {}): Promise<SearchHit[]> {
  const f = filters(opts);
  // Vectors from different models are not comparable: search the model most entries were embedded with.
  const model = get(db, 'SELECT model FROM embeddings GROUP BY model ORDER BY count(*) DESC LIMIT 1')?.model;
  if (!model) return [];
  const rows = all(db, `SELECT ${COLS}, v.vec, v.model FROM embeddings v JOIN entries e ON e.key = v.entry_key WHERE v.model = ?${f.sql}`, String(model), ...f.params);
  if (!rows.length) return [];
  const [qv] = await embedderFrom(String(model), { db }).embed([q]);
  return rows
    .map((r) => { const { vec, model: _m, ...rest } = r; return { ...(rest as unknown as SearchHit), score: dot(qv!, toVec(vec as Uint8Array)), matched: ['semantic'] as SearchMode[] }; })
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit ?? 20);
}

export async function search(db: DB, q: string, opts: SearchOpts = {}): Promise<SearchHit[]> {
  const mode = opts.mode ?? 'hybrid';
  const limit = opts.limit ?? 10;
  if (mode === 'keyword') return keywordSearch(db, q, { ...opts, limit });
  let sem: SearchHit[] = [];
  try { sem = await semanticSearch(db, q, { ...opts, limit: limit * 3 }); } catch { if (mode === 'semantic') throw new Error('semantic search needs the embedding provider reachable (rcb embed)'); }
  if (mode === 'semantic') return sem.slice(0, limit);
  const kw = keywordSearch(db, q, { ...opts, limit: limit * 3 });
  const fused = new Map<string, SearchHit>();
  const K = 60;
  for (const list of [kw, sem]) list.forEach((h, rank) => {
    const prev = fused.get(h.key);
    const add = 1 / (K + rank);
    if (prev) { prev.score += add; prev.matched = [...new Set([...prev.matched, ...h.matched])]; } else fused.set(h.key, { ...h, score: add });
  });
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
