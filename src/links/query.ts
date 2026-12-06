// Read side of cross-repo links, shared by the CLI, MCP tools, web UI and plan_build.
import { all, type DB, get } from '../db/db.ts';
import { getSource } from '../source.ts';
import { normPath } from './extract-http.ts';
import { tableTerm } from './extract-data.ts';

export interface LinkRow {
  id: number; kind: string; confidence: number; reason: string; detail: Record<string, unknown> | null;
  from: Evidence; to: Evidence;
}
export interface Evidence { repo: string; file: string; line: number; key: string; role: string; snippet: string; symbol: string | null; via: string | null }

const LINK_SELECT = `SELECT l.id, l.kind, l.confidence, l.reason, l.detail,
  f.repo_uri f_repo, f.file_path f_file, f.line f_line, f.key f_key, f.role f_role, f.snippet f_snip, f.entry_key f_sym, json_extract(f.meta, '$.via') f_via,
  t.repo_uri t_repo, t.file_path t_file, t.line t_line, t.key t_key, t.role t_role, t.snippet t_snip, t.entry_key t_sym, json_extract(t.meta, '$.via') t_via
  FROM links l JOIN link_endpoints f ON f.id = l.from_endpoint JOIN link_endpoints t ON t.id = l.to_endpoint`;
const ev = (r: Record<string, unknown>, p: 'f' | 't'): Evidence => ({ repo: String(r[`${p}_repo`]), file: String(r[`${p}_file`]), line: Number(r[`${p}_line`] ?? 0), key: String(r[`${p}_key`]), role: String(r[`${p}_role`]), snippet: String(r[`${p}_snip`] ?? ''), symbol: (r[`${p}_sym`] as string | null) ?? null, via: (r[`${p}_via`] as string | null) ?? null });
const toRow = (r: Record<string, unknown>): LinkRow => ({ id: Number(r.id), kind: String(r.kind), confidence: Number(r.confidence), reason: String(r.reason), detail: r.detail ? JSON.parse(String(r.detail)) : null, from: ev(r, 'f'), to: ev(r, 't') });

/** Accepts a full URI, `owner/name`, or `name`. */
export function resolveRepo(db: DB, spec: string): string {
  const r = get(db, "SELECT uri FROM repos WHERE uri = ? OR uri LIKE '%/' || ? ORDER BY length(uri) LIMIT 1", spec, spec.replace(/^https:\/\/github\.com\//, ''));
  if (!r) throw new Error(`no indexed repo matches "${spec}"`);
  return String(r.uri);
}

export function listLinks(db: DB, q: { repo?: string; from?: string; to?: string; kind?: string; minConfidence?: number; q?: string; limit?: number } = {}): LinkRow[] {
  const repo = q.repo ? resolveRepo(db, q.repo) : null;
  const from = q.from ? resolveRepo(db, q.from) : null;
  const to = q.to ? resolveRepo(db, q.to) : null;
  const text = q.q ? `%${q.q}%` : null;
  return all(db, `${LINK_SELECT} WHERE (? IS NULL OR l.from_repo = ? OR l.to_repo = ?) AND (? IS NULL OR l.from_repo = ?) AND (? IS NULL OR l.to_repo = ?)
    AND (? IS NULL OR l.kind = ?) AND l.confidence >= ?
    AND (? IS NULL OR f.key LIKE ? OR t.key LIKE ? OR f.file_path LIKE ? OR t.file_path LIKE ? OR f.snippet LIKE ? OR t.snippet LIKE ?)
    ORDER BY l.kind, l.confidence DESC, f.repo_uri, t.repo_uri LIMIT ?`,
    repo, repo, repo, from, from, to, to, q.kind ?? null, q.kind ?? null, q.minConfidence ?? 0, text, text, text, text, text, text, text, q.limit ?? 500).map(toRow);
}

export interface RepoEdge { from: string; to: string; kind: string; links: number; maxConfidence: number; keys: string[] }
/** Repo-level graph: one edge per (from repo, to repo, kind). */
export function repoGraph(db: DB, q: { kind?: string; minConfidence?: number } = {}) {
  const edges = all(db, `SELECT l.from_repo, l.to_repo, l.kind, count(*) n, max(l.confidence) mc, group_concat(DISTINCT f.key) keys FROM links l JOIN link_endpoints f ON f.id = l.from_endpoint
    WHERE (? IS NULL OR l.kind = ?) AND l.confidence >= ? GROUP BY 1, 2, 3 ORDER BY n DESC`, q.kind ?? null, q.kind ?? null, q.minConfidence ?? 0)
    .map((r) => ({ from: String(r.from_repo), to: String(r.to_repo), kind: String(r.kind), links: Number(r.n), maxConfidence: Number(r.mc), keys: String(r.keys ?? '').split(',').slice(0, 12) }) as RepoEdge);
  const repos = all(db, "SELECT r.uri, r.name, (SELECT count(*) FROM link_endpoints e WHERE e.repo_uri = r.uri AND e.file_path != '') endpoints FROM repos r ORDER BY r.uri").map((r) => ({ uri: String(r.uri), name: String(r.name), endpoints: Number(r.endpoints) }));
  const kinds = all(db, 'SELECT kind, count(*) n FROM links GROUP BY 1 ORDER BY 2 DESC').map((r) => ({ kind: String(r.kind), links: Number(r.n) }));
  return { repos, edges, kinds };
}

export function linkCounts(db: DB) {
  return {
    endpoints: all(db, 'SELECT kind, role, count(*) n FROM link_endpoints GROUP BY 1, 2 ORDER BY 1, 2'),
    links: all(db, 'SELECT kind, count(*) n, round(avg(confidence), 2) avg_conf, count(DISTINCT from_repo || to_repo) repo_pairs FROM links GROUP BY 1 ORDER BY 2 DESC'),
  };
}

/**
 * What in other repos is affected if `target` in `repo` changes. Target can be a symbol name (function, class, route handler),
 * an entry key, a file path, a route ("GET /api/orders/:id"), a table, a topic, an env var, a package or a service name.
 */
export function impactOf(db: DB, q: { repo: string; target: string; limit?: number }) {
  const repo = resolveRepo(db, q.repo);
  const t = q.target.trim();
  const keys = new Set<string>([t]);
  const route = t.match(/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS|ANY)\s+(\S+)$/i);
  if (route) { const p = normPath(route[2]!); if (p) { keys.add(`${route[1]!.toUpperCase()} ${p}`); keys.add(`openapi:${route[1]!.toUpperCase()} ${p}`); } }
  const term = tableTerm(t);
  if (term) keys.add(`table:${term}`);
  for (const p of ['topic:', 'env:', 'svc:', 'npm:', 'gem:', 'pypi:', 'nuget:', 'grpc:', 'graphql:', 'repo:']) keys.add(p + t);
  keys.add(`svc:${t.toLowerCase().replace(/[^a-z0-9]/g, '')}`);
  const eps = all(db, `SELECT DISTINCT e.id, e.kind, e.key, e.file_path, e.line, e.entry_key FROM link_endpoints e LEFT JOIN entries x ON x.key = e.entry_key
    WHERE e.repo_uri = ? AND (e.key IN (SELECT value FROM json_each(?)) OR e.entry_key = ? OR e.file_path = ? OR x.symbol_name = ? OR x.class_name = ? OR json_extract(e.meta, '$.handler') = ? OR json_extract(e.meta, '$.symbol') = ?)`,
    repo, JSON.stringify([...keys]), t, t, t, t, t, t);
  if (!eps.length) return { repo, target: t, matched_endpoints: [], affected: [], note: 'Nothing in this repo matching the target is referenced by another repo (no endpoints matched).' };
  const ids = JSON.stringify(eps.map((e) => Number(e.id)));
  const rows = all(db, `${LINK_SELECT} WHERE l.from_endpoint IN (SELECT value FROM json_each(?)) OR l.to_endpoint IN (SELECT value FROM json_each(?)) ORDER BY l.confidence DESC LIMIT ?`, ids, ids, q.limit ?? 200).map(toRow);
  const affected = rows.map((r) => {
    const mine = r.from.repo === repo ? r.from : r.to;
    const other = r.from.repo === repo ? r.to : r.from;
    const variation = r.kind === 'data' && r.detail?.term ? get(db, 'SELECT has_variation, variation_score FROM terms WHERE term = ?', String(r.detail.term)) : null;
    return { kind: r.kind, confidence: r.confidence, reason: r.reason, direction: r.from.repo === repo ? 'they depend on this' : 'this depends on them', here: `${mine.file}:${mine.line}`, key: mine.key, repo: other.repo, file: other.file, line: other.line, symbol: other.symbol, snippet: other.snippet, ...(r.detail ? { detail: r.detail } : {}), ...(variation ? { term_has_variation: Boolean(variation.has_variation) } : {}) };
  });
  const byRepo = Object.entries(affected.reduce<Record<string, number>>((m, a) => ({ ...m, [a.repo]: (m[a.repo] ?? 0) + 1 }), {})).map(([r, n]) => ({ repo: r, links: n }));
  return { repo, target: t, matched_endpoints: eps.map((e) => ({ kind: e.kind, key: e.key, at: `${e.file_path}:${e.line}` })), repos_affected: byRepo, affected };
}

export interface TraceStep { depth: number; kind: string; repo: string; at: string; what: string; confidence?: number }

/**
 * Follow a flow from a UI screen: its file and the files it imports → client calls (HTTP/gRPC/GraphQL/messages) →
 * the matching server route/handler in another repo → tables and messages touched by that handler's file → other repos on those.
 */
export function trace(db: DB, q: { screen: string; repo?: string; maxHops?: number }) {
  const repo = q.repo ? resolveRepo(db, q.repo) : null;
  const s = get(db, `SELECT key, repo_uri, file_path, name, route FROM screens WHERE (key = ? OR name = ? OR file_path = ? OR route = ?) AND (? IS NULL OR repo_uri = ?) ORDER BY length(file_path) LIMIT 1`, q.screen, q.screen, q.screen, q.screen, repo, repo);
  if (!s) throw new Error(`no screen matches "${q.screen}"`);
  const steps: TraceStep[] = [{ depth: 0, kind: 'screen', repo: String(s.repo_uri), at: String(s.file_path), what: `${s.name}${s.route ? ` (${s.route})` : ''}` }];
  const files = [String(s.file_path), ...importedFiles(db, String(s.repo_uri), String(s.file_path))];
  const seenLinks = new Set<number>();
  const out = (repoUri: string, fileList: string[], depth: number, kinds: string[]) => {
    if (depth > (q.maxHops ?? 3)) return;
    const rows = all(db, `${LINK_SELECT} WHERE t.repo_uri = ? AND t.file_path IN (SELECT value FROM json_each(?)) AND l.kind IN (SELECT value FROM json_each(?)) ORDER BY l.confidence DESC`, repoUri, JSON.stringify(fileList), JSON.stringify(kinds)).map(toRow);
    for (const r of rows) {
      if (seenLinks.has(r.id)) continue;
      seenLinks.add(r.id);
      steps.push({ depth, kind: r.kind, repo: r.from.repo, at: `${r.from.file}:${r.from.line}`, what: `${r.to.key} called at ${r.to.file}:${r.to.line} → ${r.from.snippet}`, confidence: r.confidence });
      const handler = r.kind === 'http' || r.kind === 'contract' ? handlerFile(db, r) : { repo: r.from.repo, file: r.from.file, symbol: null };
      if (handler.file !== r.from.file) steps.push({ depth: depth + 1, kind: 'handler', repo: handler.repo, at: handler.file, what: `handler ${handler.symbol ?? ''}`.trim() });
      for (const e of all(db, `SELECT kind, key, file_path, line, role FROM link_endpoints WHERE repo_uri = ? AND file_path = ? AND kind IN ('data', 'message', 'rpc') AND role != 'consumes'`, handler.repo, handler.file) as Array<{ kind: string; key: string; file_path: string; line: number; role: string }>) {
        steps.push({ depth: depth + 1, kind: String(e.kind), repo: handler.repo, at: `${e.file_path}:${e.line}`, what: `${e.role === 'provides' ? 'produces/defines' : 'uses'} ${e.key}` });
        for (const o of all(db, `${LINK_SELECT} WHERE (f.repo_uri = ? AND f.file_path = ? AND f.key = ?) OR (t.repo_uri = ? AND t.file_path = ? AND t.key = ?)`, handler.repo, handler.file, e.key, handler.repo, handler.file, e.key).map(toRow)) {
          if (seenLinks.has(o.id)) continue;
          seenLinks.add(o.id);
          const other = o.from.repo === handler.repo ? o.to : o.from;
          steps.push({ depth: depth + 2, kind: o.kind, repo: other.repo, at: `${other.file}:${other.line}`, what: `${o.reason}: ${other.snippet}`, confidence: o.confidence });
        }
      }
    }
  };
  out(String(s.repo_uri), files, 1, ['http', 'contract', 'rpc', 'message']);
  return { screen: s.key, files_scanned: files, steps, text: steps.map((x) => `${'  '.repeat(x.depth)}${x.kind.padEnd(8)} ${short(x.repo)} ${x.at}  ${x.what}${x.confidence != null ? ` [${x.confidence}]` : ''}`).join('\n') };
}

const short = (u: string) => u.replace(/^https:\/\/github\.com\//, '').replace(/^file:\/\/.*\/([^/]+\/[^/]+)$/, '$1');

/** Route registrations name a handler (`app.get('/x', listOrders)`); find where it is defined in the provider repo. */
function handlerFile(db: DB, r: LinkRow): { repo: string; file: string; symbol: string | null } {
  const meta = get(db, "SELECT json_extract(meta, '$.handler') h FROM link_endpoints WHERE repo_uri = ? AND file_path = ? AND key = ? AND role = ? LIMIT 1", r.from.repo, r.from.file, r.from.key, r.from.role);
  const h = (meta?.h as string | null)?.split(/[#.]/).pop() ?? null;
  if (h) {
    const e = get(db, "SELECT file_path FROM entries WHERE repo_uri = ? AND symbol_name = ? AND kind IN ('function','method') ORDER BY file_path = ? DESC LIMIT 1", r.from.repo, h, r.from.file);
    if (e) return { repo: r.from.repo, file: String(e.file_path), symbol: h };
  }
  return { repo: r.from.repo, file: r.from.file, symbol: h };
}

/** Relative imports of a JS/TS/Python/Ruby file, resolved against the repo's indexed files (one hop). */
function importedFiles(db: DB, repoUri: string, file: string): string[] {
  let text = '';
  try { text = getSource(db, { repo: repoUri, path: file, maxLines: 5000 }).text; } catch { return []; }
  const dir = file.split('/').slice(0, -1);
  const specs = [...text.matchAll(/(?:from\s+|import\s*\(?\s*|require\(\s*)["'](\.{1,2}\/[^"']+)["']/g)].map((m) => m[1]!);
  const known = new Set(all(db, 'SELECT path FROM files WHERE repo_uri = ?', repoUri).map((r) => String(r.path)));
  const out: string[] = [];
  for (const sp of specs) {
    const parts = [...dir];
    for (const seg of sp.split('/')) { if (seg === '..') parts.pop(); else if (seg !== '.') parts.push(seg); }
    const base = parts.join('/');
    const hit = ['', '.ts', '.tsx', '.js', '.jsx', '.vue', '.svelte', '/index.ts', '/index.js'].map((x) => base + x).find((p) => known.has(p));
    if (hit) out.push(hit);
  }
  return [...new Set(out)];
}
