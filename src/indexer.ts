// Index a repo at a commit. Full when there is no previous sha (or --full); otherwise only files in
// `git diff prev..tip`. Per-file blob shas make every step idempotent: a rerun after a crash skips
// files already done, and repos.indexed_sha only advances after the whole repo converged.
import crypto from 'node:crypto';
import { all, type DB, get, nowIso, tx } from './db/db.ts';
import { entryKey, type DomToggle, type FileFacts, type Platform } from './domain.ts';
import { blobSizes, clonePath, defaultBranch, diffNames, ensureClone, fetchBlobs, fetchBranch, lsTree, readBlobs, readmeAt, resolveRev, streamBlobs, type RepoInfo, type TreeFile } from './git/source.ts';
import { isParsed, languageOf, parseFile, type RepoContext } from './parse/index.ts';
import { type Includable, skipByContent, skipByPath, type SkipReason } from './parse/skip.ts';
import { filePurpose, repoPurpose, symbolPurpose } from './purpose/heuristic.ts';
import { extractEndpoints } from './links/extract.ts';
import { repoEndpoints } from './links/extract-manifests.ts';
import { type EndpointFact, LINKS_VERSION } from './links/model.ts';
import { deleteEndpoints, replaceEndpoints, resolveLinks } from './links/store.ts';

export interface RepoIndexStats {
  repo: string;
  mode: 'full' | 'incremental' | 'noop';
  from: string | null;
  to: string;
  candidates: number;
  filesParsed: number;
  filesUnchanged: number;
  filesDeleted: number;
  filesFailed: number;
  entriesAdded: number;
  entriesChanged: number;
  entriesUnchanged: number;
  entriesRemoved: number;
  screens: number;
  fields: number;
  /** files not indexed, by reason (size is never a reason) */
  skipped: Partial<Record<SkipReason, number>>;
  /** blobs left out of the partial clone that were fetched because they are source */
  blobsFetched: number;
  largestFileBytes: number;
  /** link endpoints written for changed files, and cross-repo links created when they were resolved */
  endpoints: number;
  linksAdded: number;
  linksMs: number;
  /** endpoints re-extracted for every file because the extractors changed (repos.links_version) */
  relinked: boolean;
  ms: number;
  changedFiles: string[];
}

const sha1 = (s: string) => crypto.createHash('sha1').update(s).digest('hex');

export async function indexRepo(db: DB, repo: RepoInfo, opts: { rev?: string; full?: boolean; include?: ReadonlySet<Includable>; log?: (m: string) => void } = {}): Promise<RepoIndexStats> {
  const t0 = Date.now();
  const log = opts.log ?? (() => {});
  db.prepare(`INSERT INTO repos(uri, owner, name, default_branch, description, primary_language, is_private, clone_url) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(uri) DO UPDATE SET description = coalesce(excluded.description, repos.description), primary_language = coalesce(excluded.primary_language, repos.primary_language),
    is_private = coalesce(excluded.is_private, repos.is_private), default_branch = coalesce(excluded.default_branch, repos.default_branch)`)
    .run(repo.uri, repo.owner, repo.name, repo.defaultBranch, repo.description, repo.primaryLanguage, repo.isPrivate === null ? null : Number(repo.isPrivate), repo.cloneUrl);

  const dir = ensureClone(repo);
  const branch = repo.defaultBranch ?? defaultBranch(dir);
  const tipOfBranch = fetchBranch(dir, branch);
  const tip = opts.rev ? resolveRev(dir, opts.rev) : tipOfBranch;
  const prev = (get(db, 'SELECT indexed_sha FROM repos WHERE uri = ?', repo.uri)?.indexed_sha as string | null) ?? null;

  const stats: RepoIndexStats = { repo: repo.uri, mode: 'full', from: prev, to: tip, candidates: 0, filesParsed: 0, filesUnchanged: 0, filesDeleted: 0, filesFailed: 0, entriesAdded: 0, entriesChanged: 0, entriesUnchanged: 0, entriesRemoved: 0, screens: 0, fields: 0, skipped: {}, blobsFetched: 0, largestFileBytes: 0, endpoints: 0, linksAdded: 0, linksMs: 0, relinked: false, ms: 0, changedFiles: [] };
  const include = opts.include ?? new Set<Includable>();
  const failedBefore = all(db, 'SELECT path FROM files WHERE repo_uri = ? AND parsed = -1', repo.uri).map((r) => String(r.path));
  const relink = Number(get(db, 'SELECT links_version FROM repos WHERE uri = ?', repo.uri)?.links_version ?? 0) !== LINKS_VERSION;
  stats.relinked = relink;
  if (prev === tip && !opts.full && !failedBefore.length && !relink) {
    stats.mode = 'noop';
    stats.ms = Date.now() - t0;
    return stats;
  }

  const tree = lsTree(dir, tip);
  const byPath = new Map(tree.map((f) => [f.path, f]));
  // path -> blob sha of what is indexed; failed parses (parsed = -1) are never "known", so they are retried every run.
  const known = new Map(all(db, 'SELECT path, blob_sha, parsed FROM files WHERE repo_uri = ?', repo.uri).map((r) => [String(r.path), Number(r.parsed) === -1 ? 'failed' : String(r.blob_sha)]));
  let candidates: string[];
  let deleted: string[];
  if (prev && !opts.full && !relink && commitExists(dir, prev)) {
    stats.mode = 'incremental';
    const changes = diffNames(dir, prev, tip);
    candidates = [...new Set([...changes.filter((c) => c.status !== 'D').map((c) => c.path), ...failedBefore])];
    deleted = changes.filter((c) => c.status === 'D').map((c) => c.path);
  } else {
    candidates = tree.map((f) => f.path);
    deleted = [...known.keys()].filter((p) => !byPath.has(p));
  }
  // Reconcile: anything we know about that's gone from the tree is deleted regardless of mode.
  for (const p of known.keys()) if (!byPath.has(p) && !deleted.includes(p)) deleted.push(p);

  const ctx: RepoContext = { platformHint: platformHint(dir, tree) };
  if (stats.mode === 'full') db.prepare('DELETE FROM skipped_files WHERE repo_uri = ?').run(repo.uri);
  const upSkip = db.prepare('INSERT INTO skipped_files(repo_uri, path, blob_sha, bytes, reason) VALUES (?,?,?,?,?) ON CONFLICT(repo_uri, path) DO UPDATE SET blob_sha = excluded.blob_sha, bytes = excluded.bytes, reason = excluded.reason');
  const unSkip = db.prepare('DELETE FROM skipped_files WHERE repo_uri = ? AND path = ?');
  const skip = (f: TreeFile, reason: SkipReason) => {
    stats.skipped[reason] = (stats.skipped[reason] ?? 0) + 1;
    upSkip.run(repo.uri, f.path, f.blobSha, Number.isFinite(f.size) ? f.size : null, reason);
    if (known.has(f.path)) deleted.push(f.path);
  };
  const todo: TreeFile[] = [];
  for (const p of candidates) {
    const f = byPath.get(p);
    if (!f) continue;
    if (!languageOf(p)) { if (known.has(p)) deleted.push(p); continue; } // not a source/text format we read
    const reason = skipByPath(p, include);
    if (reason) { skip(f, reason); continue; }
    stats.candidates++;
    if (known.get(p) === f.blobSha && !opts.full && !relink) { stats.filesUnchanged++; continue; }
    todo.push(f);
  }

  // Source files bigger than the clone's blob filter are fetched now, in batches: no size limit on indexing.
  const missing = [...new Set(todo.filter((f) => !Number.isFinite(f.size)).map((f) => f.blobSha))];
  if (missing.length) {
    log(`  fetching ${missing.length} large source blob(s) left out of the partial clone`);
    stats.blobsFetched = fetchBlobs(dir, missing);
    const sizes = blobSizes(dir, missing);
    for (const f of todo) if (!Number.isFinite(f.size)) f.size = sizes.get(f.blobSha) ?? Infinity;
  }

  const bySha = new Map<string, TreeFile[]>();
  for (const f of todo) bySha.set(f.blobSha, [...(bySha.get(f.blobSha) ?? []), f]);
  for await (const { sha, buf } of streamBlobs(dir, [...bySha.keys()])) {
    for (const f of bySha.get(sha) ?? []) {
      if (!buf) { stats.filesFailed++; log(`  ! ${f.path}: blob ${sha.slice(0, 7)} unavailable`); continue; }
      f.size = buf.length;
      const why = skipByContent(f.path, buf, include);
      if (why) { skip(f, why); continue; }
      unSkip.run(repo.uri, f.path);
      stats.largestFileBytes = Math.max(stats.largestFileBytes, buf.length);
      const lang = languageOf(f.path)!;
      const text = buf.toString('utf8');
      let facts: FileFacts;
      let eps: EndpointFact[] = [];
      try {
        facts = await parseFile(f.path, text, ctx);
        try { eps = extractEndpoints(f.path, text, lang, facts); } catch (e) { log(`  ! ${f.path}: link extraction: ${(e as Error).message.slice(0, 120)}`); }
      } catch (e) {
        stats.filesFailed++;
        log(`  ! ${f.path}: ${(e as Error).message.slice(0, 160)}`);
        db.prepare(`INSERT INTO files(repo_uri, path, blob_sha, language, bytes, parsed) VALUES (?,?,?,?,?,-1)
          ON CONFLICT(repo_uri, path) DO UPDATE SET blob_sha = excluded.blob_sha, parsed = -1`).run(repo.uri, f.path, f.blobSha, lang, f.size);
        continue;
      }
      tx(db, () => replaceFile(db, repo.uri, f, lang, facts, tip, stats, eps));
      stats.filesParsed++;
      stats.changedFiles.push(f.path);
    }
  }
  tx(db, () => {
    for (const p of new Set(deleted)) {
      const n = Number(db.prepare('DELETE FROM entries WHERE repo_uri = ? AND file_path = ?').run(repo.uri, p).changes);
      db.prepare('DELETE FROM screens WHERE repo_uri = ? AND file_path = ?').run(repo.uri, p);
      db.prepare('DELETE FROM files WHERE repo_uri = ? AND path = ?').run(repo.uri, p);
      deleteEndpoints(db, repo.uri, p);
      if (!byPath.has(p)) unSkip.run(repo.uri, p);
      if (n) stats.entriesRemoved += n;
      stats.filesDeleted++;
      stats.changedFiles.push(`-${p}`);
    }
    joinRepoWide(db, repo.uri);
    upsertRepoEntry(db, repo, dir, tip, tree);
    if (relink || !get(db, "SELECT 1 FROM link_endpoints WHERE repo_uri = ? AND file_path = ''", repo.uri)) stats.endpoints += replaceEndpoints(db, repo.uri, '', repoEndpoints(repo.owner, repo.name));
    db.prepare('UPDATE repos SET indexed_sha = ?, indexed_at = ?, default_branch = ?, links_version = ? WHERE uri = ?').run(tip, nowIso(), branch, LINKS_VERSION, repo.uri);
  });
  const r = resolveLinks(db);
  stats.linksAdded = r.links;
  stats.linksMs = r.ms;
  stats.ms = Date.now() - t0;
  return stats;
}

function commitExists(dir: string, sha: string): boolean {
  try { resolveRev(dir, sha); return true; } catch { return false; }
}

function platformHint(dir: string, tree: TreeFile[]): Platform {
  const pkg = tree.find((t) => t.path === 'package.json');
  const manifest = tree.find((t) => t.path === 'manifest.json' || t.path.endsWith('/manifest.json'));
  const blobs = readBlobs(dir, [pkg?.blobSha, manifest?.blobSha].filter((x): x is string => !!x));
  const pkgText = pkg ? blobs.get(pkg.blobSha)?.toString() ?? '' : '';
  if (/"(react-native|expo)"/.test(pkgText)) return 'mobile';
  if (/"electron"/.test(pkgText) || /"(@tauri-apps\/api)"/.test(pkgText)) return 'desktop';
  if (manifest && /manifest_version/.test(blobs.get(manifest.blobSha)?.toString() ?? '')) return 'extension';
  if (tree.some((t) => /\.xcodeproj\//.test(t.path))) return 'apple';
  return 'web';
}

interface DesiredEntry {
  key: string; kind: string; className: string | null; name: string | null; flavor: string | null; signature: string | null;
  startLine: number | null; endLine: number | null; doc: string | null; code: string | null; members: string[] | null; refs: string[] | null; hash: string;
  purpose: { text: string; source: string; model: string | null };
}

function replaceFile(db: DB, repoUri: string, f: TreeFile, lang: string, facts: FileFacts, tip: string, stats: RepoIndexStats, eps: EndpointFact[] = []): void {
  const now = nowIso();
  const desired: DesiredEntry[] = [];
  desired.push({ key: entryKey(repoUri, 'file', f.path, null, null), kind: 'file', className: null, name: null, flavor: lang, signature: null, startLine: 1, endLine: null, doc: facts.doc, code: null, members: null, refs: null, hash: f.blobSha, purpose: filePurpose(f.path, facts) });
  if (isParsed(lang)) {
    const seen = new Map<string, number>();
    for (const s of facts.symbols) {
      let key = entryKey(repoUri, s.kind, f.path, s.className, s.name);
      const n = (seen.get(key) ?? 0) + 1;
      seen.set(key, n);
      if (n > 1) key = `${key}#${n}`; // overloads / extensions of the same type in one file
      desired.push({ key, kind: s.kind, className: s.className, name: s.name, flavor: s.flavor, signature: s.signature, startLine: s.startLine, endLine: s.endLine, doc: s.doc, code: s.code, members: s.kind === 'class' ? s.members : null, refs: s.kind === 'class' ? [...new Set([...s.typeRefs, ...s.bases])] : null, hash: sha1(`${s.signature}\n${s.bodyHash ?? s.code}\n${s.members.join(',')}`), purpose: symbolPurpose(s) });
    }
  }
  const existing = new Map(all(db, 'SELECT key, content_hash FROM entries WHERE repo_uri = ? AND file_path = ?', repoUri, f.path).map((r) => [String(r.key), String(r.content_hash)]));
  const upsert = db.prepare(`INSERT INTO entries(key, indexed_at, repo_uri, file_path, class_name, symbol_name, kind, flavor, language, signature, start_line, end_line, doc, code, members, refs, content_hash, purpose, purpose_source, purpose_model, purpose_hash, commit_sha)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET
      indexed_at = CASE WHEN entries.content_hash = excluded.content_hash THEN entries.indexed_at ELSE excluded.indexed_at END,
      flavor = excluded.flavor, language = excluded.language, signature = excluded.signature, start_line = excluded.start_line, end_line = excluded.end_line,
      doc = excluded.doc, code = excluded.code, members = excluded.members, refs = excluded.refs, commit_sha = excluded.commit_sha,
      purpose        = CASE WHEN entries.content_hash = excluded.content_hash AND entries.purpose_source = 'llm' THEN entries.purpose        ELSE excluded.purpose END,
      purpose_model  = CASE WHEN entries.content_hash = excluded.content_hash AND entries.purpose_source = 'llm' THEN entries.purpose_model  ELSE excluded.purpose_model END,
      purpose_hash   = CASE WHEN entries.content_hash = excluded.content_hash AND entries.purpose_source = 'llm' THEN entries.purpose_hash   ELSE excluded.purpose_hash END,
      purpose_source = CASE WHEN entries.content_hash = excluded.content_hash AND entries.purpose_source = 'llm' THEN entries.purpose_source ELSE excluded.purpose_source END,
      content_hash = excluded.content_hash`);
  for (const d of desired) {
    const old = existing.get(d.key);
    if (old === undefined) stats.entriesAdded++;
    else if (old === d.hash) stats.entriesUnchanged++;
    else stats.entriesChanged++;
    existing.delete(d.key);
    upsert.run(d.key, now, repoUri, f.path, d.className, d.name, d.kind, d.flavor, lang, d.signature, d.startLine, d.endLine, d.doc, d.code, d.members ? JSON.stringify(d.members) : null, d.refs ? JSON.stringify(d.refs) : null, d.hash, d.purpose.text, d.purpose.source, d.purpose.model, d.hash, tip);
  }
  const del = db.prepare('DELETE FROM entries WHERE key = ?');
  for (const k of existing.keys()) { del.run(k); stats.entriesRemoved++; }
  // Link endpoints are owned by the file like its entries; evidence points at the innermost enclosing symbol.
  const spans = desired.filter((d) => d.kind !== 'file' && d.startLine && d.endLine).map((d) => ({ key: d.key, a: d.startLine!, b: d.endLine! }));
  const symbolAt = (line: number) => spans.filter((x) => line >= x.a && line <= x.b).sort((x, y) => (x.b - x.a) - (y.b - y.a))[0]?.key ?? null;
  stats.endpoints += replaceEndpoints(db, repoUri, f.path, eps, symbolAt);

  db.prepare('DELETE FROM screens WHERE repo_uri = ? AND file_path = ?').run(repoUri, f.path);
  const insScreen = db.prepare('INSERT INTO screens(key, repo_uri, file_path, name, screen_kind, platform, framework, route, start_line, indexed_at) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(key) DO NOTHING');
  const insField = db.prepare('INSERT INTO fields(screen_id, name, label, control, binding, dom_id, line) VALUES (?,?,?,?,?,?,?)');
  const insCond = db.prepare('INSERT INTO field_conditions(field_id, effect, expression, depends_on, via) VALUES (?,?,?,?,?)');
  for (const s of facts.screens) {
    const r = insScreen.run(`${repoUri}|${f.path}|${s.name}`, repoUri, f.path, s.name, s.screenKind, s.platform, s.framework, s.route, s.startLine, now);
    if (!r.changes) continue;
    stats.screens++;
    for (const fld of s.fields) {
      const fr = insField.run(Number(r.lastInsertRowid), fld.name, fld.label, fld.control, fld.binding, fld.domId, fld.line);
      stats.fields++;
      for (const c of fld.conditions) insCond.run(Number(fr.lastInsertRowid), c.effect, c.expression, JSON.stringify(c.dependsOn), c.via);
    }
  }
  db.prepare(`INSERT INTO files(repo_uri, path, blob_sha, language, bytes, parsed, dom_toggles, routes) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(repo_uri, path) DO UPDATE SET blob_sha = excluded.blob_sha, language = excluded.language, bytes = excluded.bytes, parsed = excluded.parsed, dom_toggles = excluded.dom_toggles, routes = excluded.routes`)
    .run(repoUri, f.path, f.blobSha, lang, Number.isFinite(f.size) ? f.size : null, Number(isParsed(lang)), facts.domToggles.length ? JSON.stringify(facts.domToggles) : null, facts.routes.length ? JSON.stringify(facts.routes) : null);
}

/** Cross-file facts, recomputed from stored per-file facts every run (idempotent). */
function joinRepoWide(db: DB, repoUri: string): void {
  // Script/code toggles (DOM scripts, code-behind setVisible/IsEnabled/..., Tk config) join to fields by id.
  // A toggle prefers fields in its own file or a sibling with the same stem (Form1.cs ↔ Form1.Designer.cs,
  // LoginController.java ↔ login.fxml); otherwise the same directory, otherwise one unambiguous file. Duplicate rules collapse.
  db.prepare("DELETE FROM field_conditions WHERE (via = 'dom-script' OR via LIKE 'code:%') AND field_id IN (SELECT f.id FROM fields f JOIN screens s ON s.id = f.screen_id WHERE s.repo_uri = ?)").run(repoUri);
  const toggles = all(db, 'SELECT path, dom_toggles FROM files WHERE repo_uri = ? AND dom_toggles IS NOT NULL', repoUri).flatMap((r) => (JSON.parse(String(r.dom_toggles)) as DomToggle[]).map((t) => ({ ...t, file: String(r.path) })));
  if (toggles.length) {
    const fieldsById = new Map<string, Array<{ id: number; file: string }>>();
    for (const r of all(db, 'SELECT f.id, f.dom_id, s.file_path FROM fields f JOIN screens s ON s.id = f.screen_id WHERE s.repo_uri = ? AND f.dom_id IS NOT NULL', repoUri)) {
      const list = fieldsById.get(String(r.dom_id)) ?? [];
      list.push({ id: Number(r.id), file: String(r.file_path) });
      fieldsById.set(String(r.dom_id), list);
    }
    const stem = (p: string) => p.split('/').pop()!.replace(/(\.Designer|\.g|\.xaml|Controller|Activity|Fragment|Window|Form|Page|View)?\.\w+$/i, '').replace(/^(activity|fragment|dialog)_/, '').replace(/[_-]/g, '').toLowerCase();
    const ins = db.prepare('INSERT INTO field_conditions(field_id, effect, expression, depends_on, via) VALUES (?,?,?,?,?)');
    const seen = new Set<string>();
    for (const t of toggles) {
      const cands = fieldsById.get(t.domId) ?? [];
      const near = cands.filter((c) => c.file === t.file || stem(c.file) === stem(t.file));
      // Fallbacks stay narrow: same directory, else one unambiguous file. An id like `widget` that appears in
      // many unrelated files is not evidence that this script toggles any of them.
      const dir = (p: string) => p.slice(0, p.lastIndexOf('/') + 1);
      const sameDir = cands.filter((c) => dir(c.file) === dir(t.file));
      const targets = near.length ? near : sameDir.length ? sameDir : new Set(cands.map((c) => c.file)).size === 1 ? cands : [];
      const via = t.condition.via?.startsWith('code:') ? t.condition.via : 'dom-script';
      for (const c of targets) {
        const k = `${c.id}\0${t.condition.effect}\0${t.condition.expression}\0${via}`;
        if (seen.has(k)) continue;
        seen.add(k);
        ins.run(c.id, t.condition.effect, t.condition.expression, JSON.stringify(t.condition.dependsOn), via);
      }
    }
  }
  const routes = all(db, 'SELECT routes FROM files WHERE repo_uri = ? AND routes IS NOT NULL', repoUri).flatMap((r) => JSON.parse(String(r.routes)) as Array<{ route: string; component: string }>);
  const setRoute = db.prepare('UPDATE screens SET route = ? WHERE repo_uri = ? AND name = ?');
  for (const r of routes) if (r.route) setRoute.run(r.route, repoUri, r.component.split('.').at(-1)!);
}

function upsertRepoEntry(db: DB, repo: RepoInfo, dir: string, tip: string, tree: TreeFile[]): void {
  const readme = (() => { try { return readmeAt(dir, tip, tree); } catch { return null; } })();
  const langs = all(db, 'SELECT language, count(*) n FROM files WHERE repo_uri = ? GROUP BY language ORDER BY n DESC', repo.uri).map((r) => String(r.language));
  const desc = repo.description ?? ((get(db, 'SELECT description FROM repos WHERE uri = ?', repo.uri)?.description as string | null) ?? null);
  const p = repoPurpose(desc, readme, langs);
  const code = readme ? readme.slice(0, 4000) : null;
  const hash = sha1(`${desc}\n${code}\n${langs.join(',')}`);
  db.prepare(`INSERT INTO entries(key, indexed_at, repo_uri, kind, flavor, signature, doc, code, content_hash, purpose, purpose_source, purpose_model, purpose_hash, commit_sha)
    VALUES (?,?,?,'repo',?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(key) DO UPDATE SET commit_sha = excluded.commit_sha, flavor = excluded.flavor, signature = excluded.signature, doc = excluded.doc, code = excluded.code,
      indexed_at = CASE WHEN entries.content_hash = excluded.content_hash THEN entries.indexed_at ELSE excluded.indexed_at END,
      purpose = CASE WHEN entries.purpose_source = 'llm' AND entries.content_hash = excluded.content_hash THEN entries.purpose ELSE excluded.purpose END,
      purpose_source = CASE WHEN entries.purpose_source = 'llm' AND entries.content_hash = excluded.content_hash THEN entries.purpose_source ELSE excluded.purpose_source END,
      purpose_model = CASE WHEN entries.purpose_source = 'llm' AND entries.content_hash = excluded.content_hash THEN entries.purpose_model ELSE excluded.purpose_model END,
      purpose_hash = CASE WHEN entries.purpose_source = 'llm' AND entries.content_hash = excluded.content_hash THEN entries.purpose_hash ELSE excluded.purpose_hash END,
      content_hash = excluded.content_hash`)
    .run(entryKey(repo.uri, 'repo', null, null, null), nowIso(), repo.uri, langs[0] ?? null, repo.name, desc, code, hash, p.text, p.source, p.model, hash, tip);
}

export { clonePath };
