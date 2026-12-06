// Endpoint storage and link resolution. Endpoints are replaced per file; links cascade with them.
// resolveLinks() matches every unresolved endpoint against other repos' endpoints and is idempotent.
import { all, type DB, get, nowIso } from '../db/db.ts';
import { type EndpointFact, type LinkMatch, MATCH_VERSION, orient, type StoredEndpoint } from './model.ts';
import { matchHttp, matchPair } from './match.ts';

/** Replace one file's endpoints (call inside the file's transaction). `symbolAt` maps a line to the enclosing entry key. */
export function replaceEndpoints(db: DB, repoUri: string, filePath: string, eps: EndpointFact[], symbolAt: (line: number) => string | null = () => null): number {
  db.prepare('DELETE FROM link_endpoints WHERE repo_uri = ? AND file_path = ?').run(repoUri, filePath);
  const ins = db.prepare('INSERT INTO link_endpoints(repo_uri, file_path, line, entry_key, kind, role, key, snippet, meta) VALUES (?,?,?,?,?,?,?,?,?)');
  const insB = db.prepare('INSERT OR IGNORE INTO link_buckets(bucket, endpoint_id) VALUES (?,?)');
  const seen = new Set<string>();
  let n = 0;
  for (const e of eps) {
    const k = `${e.kind}\0${e.role}\0${e.key}`; // one endpoint per (file, kind, role, key): the first occurrence is the evidence
    if (seen.has(k)) continue;
    seen.add(k);
    const id = Number(ins.run(repoUri, filePath, e.line, symbolAt(e.line), e.kind, e.role, e.key, e.snippet, e.meta ? JSON.stringify(e.meta) : null).lastInsertRowid);
    for (const b of e.buckets ?? [e.key]) insB.run(`${e.kind}:${b}`, id);
    n++;
  }
  return n;
}

export const deleteEndpoints = (db: DB, repoUri: string, filePath: string) => db.prepare('DELETE FROM link_endpoints WHERE repo_uri = ? AND file_path = ?').run(repoUri, filePath);

const rowToEp = (r: Record<string, unknown>): StoredEndpoint => ({
  id: Number(r.id), repoUri: String(r.repo_uri), filePath: String(r.file_path), line: Number(r.line ?? 0), entryKey: (r.entry_key as string | null) ?? null,
  kind: r.kind as StoredEndpoint['kind'], role: r.role as StoredEndpoint['role'], key: String(r.key), snippet: String(r.snippet ?? ''), meta: r.meta ? JSON.parse(String(r.meta)) : undefined,
});

export interface ResolveStats { endpoints: number; candidates: number; links: number; ms: number }

/** Match every unresolved endpoint (any repo) against endpoints of other repos sharing a bucket. */
export function resolveLinks(db: DB, opts: { all?: boolean } = {}): ResolveStats {
  const t0 = Date.now();
  if (opts.all || String(get(db, "SELECT value FROM meta WHERE key = 'links_match_version'")?.value ?? '') !== String(MATCH_VERSION)) {
    db.exec('DELETE FROM links; UPDATE link_endpoints SET resolved = 0;');
    db.prepare("INSERT INTO meta(key, value) VALUES ('links_match_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(MATCH_VERSION));
  }
  const pending = all(db, 'SELECT * FROM link_endpoints WHERE resolved = 0').map(rowToEp);
  const stats: ResolveStats = { endpoints: pending.length, candidates: 0, links: 0, ms: 0 };
  if (!pending.length) return stats;
  const byBucket = db.prepare(`SELECT e.* FROM link_buckets b JOIN link_endpoints e ON e.id = b.endpoint_id
    WHERE b.bucket IN (SELECT bucket FROM link_buckets WHERE endpoint_id = ?) AND e.repo_uri != ? AND e.id != ?`);
  const ins = db.prepare('INSERT OR IGNORE INTO links(kind, from_endpoint, to_endpoint, from_repo, to_repo, confidence, reason, detail, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
  const done = db.prepare('UPDATE link_endpoints SET resolved = 1 WHERE id = ?');
  const now = nowIso();
  // A consumer its own repo serves (its own route, its own table definition) resolves locally, not across repos.
  const sameRepo = db.prepare(`SELECT e.key, e.role FROM link_buckets b JOIN link_endpoints e ON e.id = b.endpoint_id
    WHERE b.bucket IN (SELECT bucket FROM link_buckets WHERE endpoint_id = ?) AND e.repo_uri = ? AND e.kind = ? AND e.role = 'provides'`);
  const local = new Map<number, boolean>();
  const servedLocally = (c: StoredEndpoint): boolean => {
    if (c.role === 'provides' || (c.kind !== 'http' && c.kind !== 'data')) return false;
    let v = local.get(c.id);
    if (v === undefined) {
      const rows = sameRepo.all(c.id, c.repoUri, c.kind) as Array<{ key: string }>;
      v = c.kind === 'data' ? rows.some((r) => r.key === c.key) : rows.some((r) => (matchHttp(r.key, c.key)?.confidence ?? 0) >= 0.6);
      local.set(c.id, v);
    }
    return v;
  };
  db.exec('BEGIN');
  try {
    for (const e of pending) {
      const seen = new Set<number>();
      for (const r of byBucket.all(e.id, e.repoUri, e.id) as Array<Record<string, unknown>>) {
        const c = rowToEp(r);
        if (seen.has(c.id) || c.kind !== e.kind) continue;
        seen.add(c.id);
        stats.candidates++;
        const pair = orient(e, c);
        if (!pair || servedLocally(pair[1]) || (pair[0].role === 'uses' && servedLocally(pair[0]))) continue;
        const m: LinkMatch | null = matchPair(pair[0], pair[1]);
        if (!m) continue;
        const r2 = ins.run(m.kind, pair[0].id, pair[1].id, pair[0].repoUri, pair[1].repoUri, Math.round(m.confidence * 100) / 100, m.reason, m.detail ? JSON.stringify(m.detail) : null, now);
        stats.links += Number(r2.changes);
      }
      done.run(e.id);
    }
    db.exec('COMMIT');
  } catch (err) { db.exec('ROLLBACK'); throw err; }
  stats.ms = Date.now() - t0;
  return stats;
}
