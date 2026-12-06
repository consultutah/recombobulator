import { parseArgs } from 'node:util';
import { APP_NAME, DB_PATH, DEFAULT_UI_PORT } from './config.ts';
import { all, finishRun, get, openDb, startRun } from './db/db.ts';
import { listOwnerRepos, repoFromSpec, type RepoInfo } from './git/source.ts';
import { indexRepo, type RepoIndexStats } from './indexer.ts';
import { embedderFrom, formatUsage, llmFrom, type Llm } from './llm/client.ts';
import { loadConfig, loadEnvLocal } from './settings.ts';
import { parseInclude, SKIP_REASONS } from './parse/skip.ts';
import { keyStatus, VENDORS } from './llm/vendors.ts';
import { summarize } from './purpose/summarize.ts';

const HELP = `${APP_NAME} — index a GitHub org into SQLite and serve it visually, as tables, and over MCP.

  rcb index <org-or-user> [--repos a,b] [--limit N] [--include-forks] [--full] [--rev REV] [--include vendored,generated,minified,lockfile|all]
  rcb index --repo <owner/name | https://github.com/o/n | /local/path> [--rev REV] [--full]
  rcb update [--repo URI]                 incremental: only files changed since each repo's last indexed commit
  rcb summarize [--provider vendor:model] [--limit 300] [--repo URI] [--kinds function,method] [--concurrency 4]
  rcb embed [--provider ollama:embeddinggemma | openai:text-embedding-3-small] [--limit 5000]
  rcb ontology [--provider vendor:model]
  rcb search "<query>" [--mode hybrid|keyword|semantic] [--kind function] [--limit 10]
  rcb plan "<what you want to build>" [--provider ...]
  rcb status
  rcb links [--repo R] [--kind http] [--min 0.6] [--limit N] [--graph | --counts] [--json]   cross-repo links with evidence
  rcb links --rebuild [--repo R]          re-extract link endpoints (all files) and re-resolve links
  rcb links --resolve                     recompute all links from stored endpoints (no re-parse)
  rcb impact <repo> "<target>"            what in other repos depends on a symbol, route, table, topic, env var or package
  rcb trace "<screen>" [--repo R]         screen → API calls → server route/handler → tables/messages → other repos
  rcb sql "<SELECT ...>"
  rcb ui [--port ${DEFAULT_UI_PORT}]
  rcb mcp [--http PORT]                   stdio by default
  rcb providers                           list vendors and whether each API key is set (values never shown)
  rcb llm-test --provider vendor:model    one live call + token/cost line (the one-command key check)

Providers (vendor:model): anthropic:claude-haiku-4-5  openai:gpt-5-mini  xai:grok-4-fast-non-reasoning
  openrouter:<any/slug>  compat:<model> (RCB_COMPAT_BASE_URL)  ollama:qwen2.5-coder:3b  cli:<command>  none
  Default: --provider > RCB_PROVIDER > recombobulator.config.json. Keys: env or .env.local. DB: ${DB_PATH}`;

export async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string' }, repos: { type: 'string' }, rev: { type: 'string' }, full: { type: 'boolean' }, limit: { type: 'string' },
      'include-forks': { type: 'boolean' }, provider: { type: 'string' }, concurrency: { type: 'string' }, include: { type: 'string' }, kinds: { type: 'string' }, model: { type: 'string' },
      mode: { type: 'string' }, kind: { type: 'string' }, port: { type: 'string' }, http: { type: 'string' }, json: { type: 'boolean' }, min: { type: 'string' }, graph: { type: 'boolean' }, counts: { type: 'boolean' }, rebuild: { type: 'boolean' }, resolve: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
  loadEnvLocal();
  const [cmd, ...rest] = positionals;
  if (!cmd || o.help) return void console.log(HELP);
  const limit = o.limit ? Number(o.limit) : undefined;

  switch (cmd) {
    case 'index':
    case 'update': {
      const db = openDb();
      let repos: RepoInfo[];
      if (o.repo) repos = [repoFromSpec(o.repo)];
      else if (cmd === 'update') repos = all(db, 'SELECT * FROM repos ORDER BY uri').map((r) => ({ uri: String(r.uri), owner: String(r.owner), name: String(r.name), cloneUrl: String(r.clone_url), defaultBranch: (r.default_branch as string) ?? null, description: (r.description as string) ?? null, isPrivate: r.is_private === null ? null : Boolean(r.is_private), primaryLanguage: (r.primary_language as string) ?? null }));
      else {
        if (!rest[0]) throw new Error('index needs an org/user or --repo');
        repos = await listOwnerRepos(rest[0], { includeForks: o['include-forks'] });
        if (o.repos) { const want = new Set(o.repos.split(',')); repos = repos.filter((r) => want.has(r.name)); }
        if (limit) repos = repos.slice(0, limit);
      }
      const include = parseInclude(o.include ?? loadConfig().include);
      const run = startRun(db, `${cmd} ${argv.join(' ')}`);
      const results: Array<RepoIndexStats | { repo: string; error: string }> = [];
      for (const r of repos) {
        process.stderr.write(`${cmd === 'update' ? '↻' : '→'} ${r.uri}\n`);
        try {
          const s = await indexRepo(db, r, { rev: o.rev, full: o.full, include, log: (m) => process.stderr.write(m + '\n') });
          results.push(s);
          process.stderr.write(`  ${s.mode} ${s.from?.slice(0, 7) ?? '∅'}→${s.to.slice(0, 7)}  parsed ${s.filesParsed} unchanged ${s.filesUnchanged} deleted ${s.filesDeleted} failed ${s.filesFailed} | entries +${s.entriesAdded} ~${s.entriesChanged} =${s.entriesUnchanged} -${s.entriesRemoved} | screens ${s.screens} fields ${s.fields} | links: ${s.endpoints} endpoints${s.relinked ? ' (relinked)' : ''}, +${s.linksAdded} links in ${s.linksMs} ms | ${s.ms} ms\n`);
          const sk = SKIP_REASONS.filter((k) => s.skipped[k]).map((k) => `${k} ${s.skipped[k]}`);
          if (sk.length || s.blobsFetched) process.stderr.write(`  skipped: ${sk.join(', ') || 'none'}${s.blobsFetched ? ` | fetched ${s.blobsFetched} large blob(s)` : ''} | largest file ${(s.largestFileBytes / 1024).toFixed(0)} KB  (see: rcb sql "SELECT reason, path FROM skipped_files")\n`);
          if (s.mode === 'incremental' && s.changedFiles.length) process.stderr.write(`  changed: ${s.changedFiles.slice(0, 20).join(', ')}${s.changedFiles.length > 20 ? ' …' : ''}\n`);
        } catch (e) {
          results.push({ repo: r.uri, error: (e as Error).message });
          process.stderr.write(`  ✗ ${(e as Error).message.slice(0, 300)}\n`);
        }
      }
      finishRun(db, run, results.some((r) => 'error' in r) ? 'failed' : 'ok', results.map((r) => ('error' in r ? r : { ...r, changedFiles: r.changedFiles.length })));
      if (o.json) console.log(JSON.stringify(results, null, 2));
      break;
    }
    case 'summarize': {
      const db = openDb();
      const run = startRun(db, `summarize ${argv.join(' ')}`);
      const llm = llmFrom(o.provider, { db, runId: run, fallback: 'ollama:qwen2.5-coder:3b', concurrency: o.concurrency ? Number(o.concurrency) : undefined, log: (m) => process.stderr.write(m + '\n') });
      if (!llm) throw new Error('summarize needs an LLM provider');
      const s = await summarize(db, llm, { limit: limit ?? 300, repo: o.repo, kinds: o.kinds?.split(',') });
      finishRun(db, run, 'ok', { ...s, llm: llm.usage() });
      process.stderr.write(formatUsage(llm.usage()) + '\n');
      console.log(JSON.stringify(s));
      break;
    }
    case 'embed': {
      const { embedPending } = await import('./search/embed.ts');
      const db = openDb();
      const run = startRun(db, `embed ${argv.join(' ')}`);
      const embedder = embedderFrom(o.provider ?? (o.model ? `ollama:${o.model}` : undefined), { db, runId: run, log: (m) => process.stderr.write(m + '\n') });
      const s = await embedPending(db, embedder, limit ?? 5000);
      finishRun(db, run, 'ok', { ...s, llm: embedder.usage() });
      process.stderr.write(formatUsage(embedder.usage()) + '\n');
      console.log(JSON.stringify(s));
      break;
    }
    case 'ontology': {
      const { buildOntology } = await import('./ontology/extract.ts');
      const db = openDb();
      const llm = withUsage(llmFrom(o.provider, { db }));
      console.log(JSON.stringify(await buildOntology(db, { llm, log: (m) => process.stderr.write(m + '\n') })));
      break;
    }
    case 'search': {
      const { search } = await import('./search/search.ts');
      const hits = await search(openDb(), rest.join(' '), { mode: (o.mode as 'hybrid') ?? 'hybrid', kind: o.kind, repo: o.repo, limit: limit ?? 10 });
      for (const h of hits) console.log(`${h.score.toFixed(3)}  ${h.kind.padEnd(8)} ${h.repo_uri.split('/').pop()}:${h.file_path ?? ''}${h.start_line ? `:${h.start_line}` : ''}  ${[h.class_name, h.symbol_name].filter(Boolean).join('.')}\n         ${h.purpose}`);
      break;
    }
    case 'plan': {
      const { planBuild } = await import('./plan.ts');
      const pack = await planBuild(openDb(), rest.join(' '), { llm: withUsage(llmFrom(o.provider, { db: openDb() })), limit: limit ?? 12 });
      console.log(pack.markdown);
      break;
    }
    case 'status': {
      const db = openDb();
      const counts = Object.fromEntries(['repos', 'files', 'entries', 'screens', 'fields', 'field_conditions', 'terms', 'term_senses', 'term_relations', 'embeddings'].map((t) => [t, Number(get(db, `SELECT count(*) n FROM ${t}`)?.n)]));
      const byKind = all(db, 'SELECT kind, count(*) n FROM entries GROUP BY kind');
      const bySource = all(db, 'SELECT purpose_source, purpose_model, count(*) n FROM entries GROUP BY 1, 2');
      const repos = all(db, 'SELECT name, substr(indexed_sha,1,7) sha, indexed_at FROM repos ORDER BY name');
      console.log(JSON.stringify({ db: DB_PATH, counts, byKind, bySource, variations: Number(get(db, 'SELECT count(*) n FROM terms WHERE has_variation = 1')?.n), repos }, null, 2));
      break;
    }
    case 'links': {
      const q = await import('./links/query.ts');
      const db = openDb();
      if (o.rebuild) {
        const where = o.repo ? q.resolveRepo(db, o.repo) : null;
        db.prepare('UPDATE repos SET links_version = NULL WHERE ? IS NULL OR uri = ?').run(where, where);
        console.log(`links_version cleared for ${where ?? 'all repos'}; re-extracting now (same as rcb update)`);
        return main(['update', ...(where ? ['--repo', where] : [])]);
      }
      if (o.resolve) { const { resolveLinks } = await import('./links/store.ts'); console.log(JSON.stringify(resolveLinks(db, { all: true }))); break; }
      if (o.counts) { const c = q.linkCounts(db); if (o.json) return void console.log(JSON.stringify(c, null, 2)); console.table(c.links); console.table(c.endpoints); break; }
      if (o.graph) { const g = q.repoGraph(db, { kind: o.kind, minConfidence: o.min ? Number(o.min) : 0 }); if (o.json) return void console.log(JSON.stringify(g, null, 2)); console.table(g.edges.map((e) => ({ from: shortRepo(e.from), to: shortRepo(e.to), kind: e.kind, links: e.links, max_conf: e.maxConfidence, keys: e.keys.slice(0, 4).join(' ') }))); break; }
      const rows = q.listLinks(db, { repo: o.repo, kind: o.kind, minConfidence: o.min ? Number(o.min) : 0, limit: limit ?? 200 });
      if (o.json) return void console.log(JSON.stringify(rows, null, 2));
      for (const r of rows) console.log(`${r.kind.padEnd(8)} ${r.confidence.toFixed(2)}  ${shortRepo(r.from.repo)}:${r.from.file}${r.from.line ? ':' + r.from.line : ''}  →  ${shortRepo(r.to.repo)}:${r.to.file}:${r.to.line}\n         ${r.from.key}  (${r.reason})\n         ${r.to.snippet}`);
      console.log(`${rows.length} link(s)`);
      break;
    }
    case 'impact': {
      const { impactOf } = await import('./links/query.ts');
      if (rest.length < 2) throw new Error('usage: rcb impact <repo> "<target>"');
      console.log(JSON.stringify(impactOf(openDb(), { repo: rest[0]!, target: rest.slice(1).join(' '), limit }), null, 2));
      break;
    }
    case 'trace': {
      const { trace } = await import('./links/query.ts');
      const t = trace(openDb(), { screen: rest.join(' '), repo: o.repo });
      console.log(o.json ? JSON.stringify(t, null, 2) : t.text);
      break;
    }
    case 'sql': {
      const { readOnlyQuery } = await import('./search/sql.ts');
      console.table(readOnlyQuery(openDb(DB_PATH, { readOnly: true }), rest.join(' '), limit ?? 200));
      break;
    }
    case 'ui': {
      const { startUi } = await import('./web/server.ts');
      await startUi(Number(o.port ?? DEFAULT_UI_PORT));
      break;
    }
    case 'mcp': {
      const { startMcp } = await import('./mcp/server.ts');
      await startMcp({ httpPort: o.http ? Number(o.http) : undefined });
      break;
    }
    case 'providers': {
      console.table(Object.values(VENDORS).map((v) => ({ provider: `${v.id}:<model>`, wire: v.wire, key: v.keyEnv ?? '-', key_status: keyStatus(v), default_model: v.defaultModel || '-', embeddings: v.embeddings ? v.defaultEmbedModel ?? 'yes' : 'no', what: v.label })));
      break;
    }
    case 'llm-test': {
      const db = openDb();
      const llm = llmFrom(o.provider, { db, cache: false, maxRetries: 2 });
      if (!llm) throw new Error('llm-test needs --provider vendor:model (or RCB_PROVIDER)');
      const t0 = Date.now();
      const out = await llm.complete('Reply with JSON {"ok": true, "model": "<your model name>"} and nothing else.', { json: true, kind: 'test', maxTokens: 200 });
      console.log(`reply (${Date.now() - t0} ms): ${out.trim().slice(0, 300)}`);
      console.log(formatUsage(llm.usage()));
      if (o.model !== undefined || rest[0] === 'embed') {
        const e = embedderFrom(o.model, { db });
        const [vec] = await e.embed(['recombobulator embedding check']);
        console.log(`embedding ${e.model}: dim ${vec?.length}`);
      }
      break;
    }
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}

/** Print a token/cost line to stderr when the process exits, for commands that make LLM calls incidentally. */
function withUsage(llm: Llm | null): Llm | null {
  if (llm) process.once('beforeExit', () => { if (llm.usage().calls || llm.usage().cached) process.stderr.write(formatUsage(llm.usage()) + '\n'); });
  return llm;
}

const shortRepo = (u: string) => u.replace(/^https:\/\/github\.com\//, '').replace(/^file:\/\/.*\/([^/]+\/[^/]+)$/, '$1');
