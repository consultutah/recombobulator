// Local web UI + JSON API (127.0.0.1 only). Same modules as the CLI and MCP; no extra state.
import { listLinks, repoGraph } from '../links/query.ts';
import http from 'node:http';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { APP_NAME, DB_PATH } from '../config.ts';
import { all, get, openDb, type DB } from '../db/db.ts';
import { screenDetail, termDetail } from '../mcp/server.ts';
import { planBuild } from '../plan.ts';
import { search } from '../search/search.ts';
import { getSource } from '../source.ts';

const require = createRequire(import.meta.url);
const CYTOSCAPE = require.resolve('cytoscape/dist/cytoscape.min.js');
const INDEX = new URL('./public/index.html', import.meta.url);

/** Table name -> base query and the columns users may filter/sort on. */
const TABLES: Record<string, { from: string; cols: string[]; search: string[]; repoCol?: string; kindCol?: string }> = {
  entries: { from: 'SELECT indexed_at, repo_uri, file_path, class_name, symbol_name, kind, language, start_line, purpose, purpose_source, purpose_model, key FROM entries', cols: ['indexed_at', 'repo_uri', 'file_path', 'class_name', 'symbol_name', 'kind', 'language', 'start_line', 'purpose', 'purpose_source', 'purpose_model'], search: ['file_path', 'class_name', 'symbol_name', 'purpose'], repoCol: 'repo_uri', kindCol: 'kind' },
  screens: { from: 'SELECT s.repo_uri, s.file_path, s.name, s.screen_kind, s.platform, s.framework, s.route, (SELECT count(*) FROM fields f WHERE f.screen_id = s.id) fields, s.indexed_at, s.key FROM screens s', cols: ['repo_uri', 'file_path', 'name', 'screen_kind', 'platform', 'framework', 'route', 'fields', 'indexed_at'], search: ['name', 'file_path', 'route'], repoCol: 'repo_uri', kindCol: 'platform' },
  fields: { from: "SELECT s.repo_uri, s.name screen, f.name field, f.label, f.control, f.binding, f.line, (SELECT group_concat(c.effect || ' when ' || c.expression, '; ') FROM field_conditions c WHERE c.field_id = f.id) rules, s.key screen_key FROM fields f JOIN screens s ON s.id = f.screen_id", cols: ['repo_uri', 'screen', 'field', 'label', 'control', 'binding', 'line', 'rules'], search: ['screen', 'field', 'label', 'rules'], repoCol: 'repo_uri', kindCol: 'control' },
  terms: { from: 'SELECT term, display, kinds, n_senses, n_contexts, variation_score, has_variation, summary FROM terms', cols: ['term', 'display', 'kinds', 'n_senses', 'n_contexts', 'variation_score', 'has_variation', 'summary'], search: ['term', 'display', 'summary'] },
  term_senses: { from: 'SELECT term, context, role, spellings, attributes, meaning FROM term_senses', cols: ['term', 'context', 'role', 'spellings', 'attributes', 'meaning'], search: ['term', 'context', 'attributes'], kindCol: 'role' },
  repos: { from: 'SELECT uri, default_branch, primary_language, indexed_sha, indexed_at, description FROM repos', cols: ['uri', 'default_branch', 'primary_language', 'indexed_sha', 'indexed_at', 'description'], search: ['uri', 'description'] },
  runs: { from: 'SELECT id, command, started_at, finished_at, status, stats FROM runs', cols: ['id', 'command', 'started_at', 'finished_at', 'status', 'stats'], search: ['command', 'status'] },
};

function table(db: DB, name: string, p: URLSearchParams) {
  const t = TABLES[name];
  if (!t) throw new Error(`unknown table ${name}`);
  const where: string[] = [];
  const params: Array<string | number> = [];
  const q = p.get('q');
  if (q) { where.push('(' + t.search.map((c) => `${c} LIKE ?`).join(' OR ') + ')'); params.push(...t.search.map(() => `%${q}%`)); }
  if (t.repoCol && p.get('repo')) { where.push(`${t.repoCol} = ?`); params.push(p.get('repo')!); }
  if (t.kindCol && p.get('kind')) { where.push(`${t.kindCol} = ?`); params.push(p.get('kind')!); }
  if (name === 'terms' && p.get('variations') === '1') where.push('has_variation = 1');
  const sort = t.cols.includes(p.get('sort') ?? '') ? p.get('sort')! : t.cols[0]!;
  const dir = p.get('dir') === 'desc' ? 'DESC' : 'ASC';
  const limit = Math.min(Number(p.get('limit') ?? 100), 1000);
  const offset = Number(p.get('offset') ?? 0);
  const base = `SELECT * FROM (${t.from}) ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`;
  const total = Number(get(db, `SELECT count(*) n FROM (${base})`, ...params)?.n ?? 0);
  return { total, rows: all(db, `${base} ORDER BY ${sort} ${dir} LIMIT ? OFFSET ?`, ...params, limit, offset), cols: t.cols, kinds: t.kindCol ? all(db, `SELECT DISTINCT ${t.kindCol} k FROM (${t.from}) ORDER BY 1`).map((r) => r.k) : [] };
}

function graph(db: DB, p: URLSearchParams) {
  const view = p.get('view') ?? 'code';
  const nodes: Array<{ data: Record<string, unknown> }> = [];
  const edges: Array<{ data: Record<string, unknown> }> = [];
  const short = (u: string) => u.split('/').pop()!;
  if (view === 'ontology') {
    const terms = all(db, 'SELECT term, display, has_variation, n_senses, summary FROM terms');
    const keep = new Set(terms.map((t) => String(t.term)));
    for (const t of terms) nodes.push({ data: { id: `t:${t.term}`, label: t.display, type: t.has_variation ? 'variation' : 'term', size: 20 + Number(t.n_senses) * 6, info: t.summary } });
    for (const s of all(db, "SELECT term, context, role, attributes FROM term_senses WHERE term IN (SELECT term FROM terms WHERE has_variation = 1 OR n_senses > 1)")) {
      const id = `s:${s.term}:${s.context}`;
      nodes.push({ data: { id, label: `${s.context}`, type: 'sense', size: 12, info: `${s.role}: ${JSON.parse(String(s.attributes)).slice(0, 12).join(', ')}` } });
      edges.push({ data: { id: `e:${id}`, source: `t:${s.term}`, target: id, label: s.role } });
    }
    for (const r of all(db, "SELECT DISTINCT from_term, rel, to_term FROM term_relations WHERE rel != 'shown_on'")) {
      if (keep.has(String(r.from_term)) && keep.has(String(r.to_term))) edges.push({ data: { id: `r:${r.from_term}:${r.rel}:${r.to_term}`, source: `t:${r.from_term}`, target: `t:${r.to_term}`, label: r.rel, rel: true } });
    }
    return { nodes, edges };
  }
  const repo = p.get('repo');
  const repos = all(db, "SELECT r.uri, e.purpose FROM repos r LEFT JOIN entries e ON e.repo_uri = r.uri AND e.kind = 'repo'").filter((r) => !repo || r.uri === repo);
  for (const r of repos) {
    nodes.push({ data: { id: `r:${r.uri}`, label: short(String(r.uri)), type: 'repo', size: 46, info: r.purpose } });
    // Folder level keeps big repos readable: repo -> top folders -> files -> classes / screens.
    const files = all(db, "SELECT file_path, purpose, (SELECT count(*) FROM entries c WHERE c.repo_uri = e.repo_uri AND c.file_path = e.file_path AND c.kind = 'class') nclass FROM entries e WHERE repo_uri = ? AND kind = 'file' AND language NOT IN ('json','markdown','yaml','toml','plist','xml','css','scss')", String(r.uri));
    const dirs = new Set<string>();
    for (const f of files) {
      const parts = String(f.file_path).split('/');
      const dir = parts.length > 1 ? parts.slice(0, Math.min(2, parts.length - 1)).join('/') : '.';
      const dirId = `d:${r.uri}:${dir}`;
      if (!dirs.has(dir)) { dirs.add(dir); nodes.push({ data: { id: dirId, label: dir, type: 'dir', size: 22 } }); edges.push({ data: { id: `e:${dirId}`, source: `r:${r.uri}`, target: dirId } }); }
      if (!repo) continue;
      const fid = `f:${r.uri}:${f.file_path}`;
      nodes.push({ data: { id: fid, label: parts.at(-1), type: 'file', size: 10 + Math.min(20, Number(f.nclass) * 3), info: f.purpose } });
      edges.push({ data: { id: `e:${fid}`, source: dirId, target: fid } });
    }
    if (repo) {
      for (const c of all(db, "SELECT key, file_path, class_name, purpose FROM entries WHERE repo_uri = ? AND kind = 'class' AND flavor != 'extension'", String(r.uri))) {
        nodes.push({ data: { id: `c:${c.key}`, label: c.class_name, type: 'class', size: 14, info: c.purpose } });
        edges.push({ data: { id: `e:c:${c.key}`, source: `f:${r.uri}:${c.file_path}`, target: `c:${c.key}` } });
      }
      for (const s of all(db, 'SELECT s.key, s.file_path, s.name, s.framework, count(f.id) n FROM screens s LEFT JOIN fields f ON f.screen_id = s.id WHERE s.repo_uri = ? GROUP BY s.id', String(r.uri))) {
        nodes.push({ data: { id: `s:${s.key}`, label: `▣ ${s.name}`, type: 'screen', size: 16 + Math.min(24, Number(s.n) * 2), info: `${s.framework} screen, ${s.n} fields`, screen: s.key } });
        edges.push({ data: { id: `e:s:${s.key}`, source: `f:${r.uri}:${s.file_path}`, target: `s:${s.key}` } });
      }
    }
  }
  return { nodes: nodes.filter((n, i, a) => a.findIndex((m) => m.data.id === n.data.id) === i), edges: edges.filter((e) => nodes.some((n) => n.data.id === e.data.target)) };
}

export async function startUi(port: number): Promise<http.Server> {
  const db = openDb(DB_PATH, { readOnly: true });
  const rw = openDb();
  const send = (res: http.ServerResponse, code: number, body: unknown, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : (body as string | Buffer));
  };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.searchParams;
    try {
      if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, fs.readFileSync(INDEX), 'text/html; charset=utf-8');
      if (url.pathname === '/vendor/cytoscape.min.js') return send(res, 200, fs.readFileSync(CYTOSCAPE), 'text/javascript');
      if (url.pathname === '/api/stats') return send(res, 200, {
        app: APP_NAME,
        counts: Object.fromEntries(['repos', 'files', 'entries', 'screens', 'fields', 'field_conditions', 'terms', 'term_relations', 'embeddings', 'links'].map((t) => [t, Number(get(db, `SELECT count(*) n FROM ${t}`)?.n)])),
        variations: Number(get(db, 'SELECT count(*) n FROM terms WHERE has_variation = 1')?.n),
        repos: all(db, 'SELECT uri FROM repos ORDER BY uri').map((r) => r.uri),
        lastRun: get(db, 'SELECT command, finished_at, status FROM runs ORDER BY id DESC LIMIT 1') ?? null,
      });
      const tm = url.pathname.match(/^\/api\/table\/(\w+)$/);
      if (tm) return send(res, 200, table(db, tm[1]!, p));
      if (url.pathname === '/api/linkgraph') return send(res, 200, repoGraph(db, { kind: p.get('kind') || undefined, minConfidence: Number(p.get('min') ?? 0) }));
      if (url.pathname === '/api/links') return send(res, 200, listLinks(db, { repo: p.get('repo') || undefined, from: p.get('from') || undefined, to: p.get('to') || undefined, kind: p.get('kind') || undefined, minConfidence: Number(p.get('min') ?? 0), q: p.get('q') || undefined, limit: Math.min(Number(p.get('limit') ?? 500), 2000) }));
      if (url.pathname === '/api/graph') return send(res, 200, graph(db, p));
      if (url.pathname === '/api/screen') return send(res, 200, screenDetail(db, p.get('key') ?? ''));
      if (url.pathname === '/api/term') return send(res, 200, termDetail(db, p.get('term') ?? ''));
      if (url.pathname === '/api/search') return send(res, 200, await search(rw, p.get('q') ?? '', { mode: (p.get('mode') as 'hybrid') ?? 'hybrid', limit: 25 }));
      if (url.pathname === '/api/source') return send(res, 200, getSource(rw, { key: p.get('key') ?? '', maxLines: 300 }));
      if (url.pathname === '/api/plan') return send(res, 200, { markdown: (await planBuild(rw, p.get('goal') ?? '', { limit: 10 })).markdown });
      send(res, 404, { error: 'not found' });
    } catch (e) {
      send(res, 400, { error: (e as Error).message });
    }
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', r));
  process.stderr.write(`${APP_NAME} UI on http://127.0.0.1:${port}\n`);
  return server;
}
