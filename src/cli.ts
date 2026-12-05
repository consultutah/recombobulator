import { parseArgs } from 'node:util';
import { APP_NAME, DB_PATH, DEFAULT_EMBED_MODEL, DEFAULT_UI_PORT } from './config.ts';
import { all, finishRun, get, openDb, startRun } from './db/db.ts';
import { listOwnerRepos, repoFromSpec, type RepoInfo } from './git/source.ts';
import { indexRepo, type RepoIndexStats } from './indexer.ts';
import { parseProvider } from './purpose/providers.ts';
import { summarize } from './purpose/summarize.ts';

const HELP = `${APP_NAME} — index a GitHub org into SQLite and serve it visually, as tables, and over MCP.

  rcb index <org-or-user> [--repos a,b] [--limit N] [--include-forks] [--full] [--rev REV]
  rcb index --repo <owner/name | https://github.com/o/n | /local/path> [--rev REV] [--full]
  rcb update [--repo URI]                 incremental: only files changed since each repo's last indexed commit
  rcb summarize --provider ollama:qwen2.5-coder:3b [--limit 300] [--repo URI] [--kinds function,method]
  rcb embed [--model ${DEFAULT_EMBED_MODEL}] [--limit 5000]
  rcb ontology [--provider ollama:<model>]
  rcb search "<query>" [--mode hybrid|keyword|semantic] [--kind function] [--limit 10]
  rcb plan "<what you want to build>" [--provider ...]
  rcb status
  rcb sql "<SELECT ...>"
  rcb ui [--port ${DEFAULT_UI_PORT}]
  rcb mcp [--http PORT]                   stdio by default

Providers: none | ollama:<model> | cli:<command>   (e.g. "cli:claude -p"). DB: ${DB_PATH}`;

export async function main(argv: string[]): Promise<void> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string' }, repos: { type: 'string' }, rev: { type: 'string' }, full: { type: 'boolean' }, limit: { type: 'string' },
      'include-forks': { type: 'boolean' }, provider: { type: 'string' }, kinds: { type: 'string' }, model: { type: 'string' },
      mode: { type: 'string' }, kind: { type: 'string' }, port: { type: 'string' }, http: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
    },
  });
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
      const run = startRun(db, `${cmd} ${argv.join(' ')}`);
      const results: Array<RepoIndexStats | { repo: string; error: string }> = [];
      for (const r of repos) {
        process.stderr.write(`${cmd === 'update' ? '↻' : '→'} ${r.uri}\n`);
        try {
          const s = await indexRepo(db, r, { rev: o.rev, full: o.full, log: (m) => process.stderr.write(m + '\n') });
          results.push(s);
          process.stderr.write(`  ${s.mode} ${s.from?.slice(0, 7) ?? '∅'}→${s.to.slice(0, 7)}  parsed ${s.filesParsed} unchanged ${s.filesUnchanged} deleted ${s.filesDeleted} failed ${s.filesFailed} | entries +${s.entriesAdded} ~${s.entriesChanged} =${s.entriesUnchanged} -${s.entriesRemoved} | screens ${s.screens} fields ${s.fields} | ${s.ms} ms\n`);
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
      const llm = parseProvider(o.provider ?? 'ollama:qwen2.5-coder:3b');
      if (!llm) throw new Error('summarize needs an LLM provider');
      const s = await summarize(openDb(), llm, { limit: limit ?? 300, repo: o.repo, kinds: o.kinds?.split(',') });
      console.log(JSON.stringify(s));
      break;
    }
    case 'embed': {
      const { embedPending } = await import('./search/embed.ts');
      console.log(JSON.stringify(await embedPending(openDb(), o.model ?? DEFAULT_EMBED_MODEL, limit ?? 5000)));
      break;
    }
    case 'ontology': {
      const { buildOntology } = await import('./ontology/extract.ts');
      console.log(JSON.stringify(await buildOntology(openDb(), { llm: parseProvider(o.provider), log: (m) => process.stderr.write(m + '\n') })));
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
      const pack = await planBuild(openDb(), rest.join(' '), { llm: parseProvider(o.provider), limit: limit ?? 12 });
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
    default:
      console.log(HELP);
      process.exitCode = 1;
  }
}
