// MCP server: the primary agent interface. Every tool is a thin adapter over the same modules the CLI and UI use.
import http from 'node:http';
import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { APP_NAME, APP_VERSION, DB_PATH } from '../config.ts';
import { all, get, openDb, type DB } from '../db/db.ts';
import { repoFromSpec } from '../git/source.ts';
import { indexRepo } from '../indexer.ts';
import { parseInclude } from '../parse/skip.ts';
import { loadConfig } from '../settings.ts';
import { planBuild } from '../plan.ts';
import { llmFrom } from '../llm/client.ts';
import { search } from '../search/search.ts';
import { readOnlyQuery } from '../search/sql.ts';
import { getSource } from '../source.ts';
import { impactOf, linkCounts, listLinks, repoGraph, trace } from '../links/query.ts';
import { LINK_KINDS } from '../links/model.ts';

const text = (v: unknown) => ({ content: [{ type: 'text' as const, text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (e: unknown) => ({ isError: true, content: [{ type: 'text' as const, text: (e as Error).message }] });
const safe = <A,>(fn: (a: A) => unknown) => async (a: A) => { try { return text(await fn(a)); } catch (e) { return fail(e); } };

export function screenDetail(db: DB, key: string) {
  const s = get(db, 'SELECT * FROM screens WHERE key = ?', key);
  if (!s) throw new Error(`no screen ${key}`);
  const fields = all(db, 'SELECT id, name, label, control, binding, dom_id, line FROM fields WHERE screen_id = ? ORDER BY line', Number(s.id)).map((f) => ({
    ...f,
    rules: all(db, 'SELECT effect, expression, depends_on, via FROM field_conditions WHERE field_id = ?', Number(f.id)).map((c) => ({ ...c, depends_on: JSON.parse(String(c.depends_on)) })),
  }));
  return { ...s, fields };
}

export function termDetail(db: DB, term: string) {
  const t = get(db, "SELECT * FROM terms WHERE term = ? OR lower(display) = lower(?) OR term = lower(?)", term, term, term);
  if (!t) {
    const like = all(db, "SELECT term, display, has_variation FROM terms WHERE term LIKE '%' || lower(?) || '%' LIMIT 20", term);
    throw new Error(`no term "${term}". Similar: ${like.map((l) => l.term).join(', ') || 'none'}`);
  }
  return {
    ...t,
    kinds: JSON.parse(String(t.kinds)),
    senses: all(db, 'SELECT context, role, spellings, attributes, evidence, meaning FROM term_senses WHERE term = ?', String(t.term)).map((s) => ({ ...s, spellings: JSON.parse(String(s.spellings)), attributes: JSON.parse(String(s.attributes)), evidence: JSON.parse(String(s.evidence)).slice(0, 10) })),
    relations: all(db, 'SELECT from_term, rel, to_term, context FROM term_relations WHERE from_term = ? OR to_term = ?', String(t.term), String(t.term)),
  };
}

export function buildServer(): McpServer {
  const db = openDb();
  const ro = openDb(DB_PATH, { readOnly: true });
  const server = new McpServer({ name: APP_NAME, version: APP_VERSION }, {
    instructions: `${APP_NAME} indexes every repo in a GitHub org: repos, files, classes, functions (each with a purpose), UI screens and their fields with show/hide/disable rules, and a domain ontology with meaning variations, and cross-repo links (packages, HTTP calls to routes, contracts, gRPC, shared tables, messages, config, copied code). Use cross_repo_links / impact_of before changing anything another repo may depend on, and trace to follow a screen to its server and data. Start with plan_build when the user wants to build something; use search_code + get_source to ground answers in real code; use ontology_lookup before naming domain concepts.`,
  });

  server.registerTool('list_repos', { title: 'List indexed repos', description: 'All indexed repositories with purpose, last indexed commit and counts.', inputSchema: {} },
    safe(() => all(db, "SELECT r.uri, r.default_branch, substr(r.indexed_sha,1,12) indexed_sha, r.indexed_at, e.purpose, (SELECT count(*) FROM entries x WHERE x.repo_uri = r.uri) entries, (SELECT count(*) FROM screens s WHERE s.repo_uri = r.uri) screens FROM repos r LEFT JOIN entries e ON e.repo_uri = r.uri AND e.kind = 'repo' ORDER BY r.uri")));

  server.registerTool('search_code', {
    title: 'Search code by meaning or keyword',
    description: 'Hybrid (keyword + semantic) search over repos, files, classes, functions and methods. Returns keys usable with get_source.',
    inputSchema: { query: z.string(), mode: z.enum(['hybrid', 'keyword', 'semantic']).optional(), kind: z.enum(['repo', 'file', 'class', 'function', 'method']).optional(), repo: z.string().optional().describe('repo URI or name'), limit: z.number().int().min(1).max(50).optional() },
  }, safe((a) => search(db, a.query, { mode: a.mode, kind: a.kind, repo: a.repo, limit: a.limit ?? 10 })));

  server.registerTool('get_source', {
    title: 'Get source code',
    description: 'Full source for an entry key (from search results), or a file / line range in a repo, at the indexed commit.',
    inputSchema: { key: z.string().optional(), repo: z.string().optional(), path: z.string().optional(), start_line: z.number().int().optional(), end_line: z.number().int().optional(), max_lines: z.number().int().max(2000).optional() },
  }, safe((a) => getSource(db, { key: a.key, repo: a.repo, path: a.path, startLine: a.start_line, endLine: a.end_line, maxLines: a.max_lines })));

  server.registerTool('file_outline', {
    title: 'Outline a file', description: 'Every class/function/method row for a file with signatures and purposes.',
    inputSchema: { repo: z.string(), path: z.string() },
  }, safe((a) => all(db, "SELECT kind, class_name, symbol_name, signature, start_line, end_line, purpose, purpose_source, key FROM entries WHERE (repo_uri = ? OR repo_uri LIKE '%/' || ?) AND file_path = ? ORDER BY start_line", a.repo, a.repo, a.path)));

  server.registerTool('list_screens', {
    title: 'List UI screens', description: 'Screens (web pages, React/React Native components, SwiftUI views, HTML/Vue templates) with field counts.',
    inputSchema: { repo: z.string().optional(), query: z.string().optional().describe('substring of screen name, route or file'), platform: z.enum(['web', 'mobile', 'desktop', 'apple', 'extension']).optional(), limit: z.number().int().max(500).optional() },
  }, safe((a) => all(db, `SELECT s.key, s.repo_uri, s.file_path, s.name, s.screen_kind, s.platform, s.framework, s.route, count(f.id) fields FROM screens s LEFT JOIN fields f ON f.screen_id = s.id
      WHERE (? IS NULL OR s.repo_uri = ? OR s.repo_uri LIKE '%/' || ?) AND (? IS NULL OR s.platform = ?) AND (? IS NULL OR s.name LIKE '%' || ? || '%' OR s.route LIKE '%' || ? || '%' OR s.file_path LIKE '%' || ? || '%')
      GROUP BY s.id ORDER BY fields DESC LIMIT ?`, a.repo ?? null, a.repo ?? null, a.repo ?? null, a.platform ?? null, a.platform ?? null, a.query ?? null, a.query ?? null, a.query ?? null, a.query ?? null, a.limit ?? 50)));

  server.registerTool('get_screen', { title: 'Get a screen with fields and rules', description: 'All fields on a screen and what controls when each is shown, hidden, disabled, required or read-only.', inputSchema: { key: z.string() } },
    safe((a) => screenDetail(db, a.key)));

  server.registerTool('field_rules_for', {
    title: 'Which fields depend on a state/flag', description: 'Find every field whose visibility/enablement depends on a given state variable, flag or expression fragment (e.g. "isAdmin", "flags.newCheckout").',
    inputSchema: { name: z.string(), limit: z.number().int().max(500).optional() },
  }, safe((a) => all(db, `SELECT s.repo_uri, s.name screen, s.key screen_key, f.name field, f.control, c.effect, c.expression, c.via FROM field_conditions c JOIN fields f ON f.id = c.field_id JOIN screens s ON s.id = f.screen_id
      WHERE c.depends_on LIKE '%' || ? || '%' OR c.expression LIKE '%' || ? || '%' LIMIT ?`, a.name, a.name, a.limit ?? 100)));

  server.registerTool('ontology_lookup', { title: 'Look up a domain term', description: 'A domain term with its meaning in each part of the system (senses), attributes, relations, and whether the meaning varies.', inputSchema: { term: z.string() } },
    safe((a) => termDetail(db, a.term)));

  server.registerTool('list_term_variations', {
    title: 'Terms whose meaning varies', description: 'Domain terms used with different meanings in different repos/layers, most divergent first.',
    inputSchema: { limit: z.number().int().max(200).optional(), include_consistent: z.boolean().optional() },
  }, safe((a) => all(db, `SELECT term, display, n_senses, n_contexts, variation_score, has_variation, summary FROM terms ${a.include_consistent ? '' : 'WHERE has_variation = 1'} ORDER BY has_variation DESC, variation_score DESC, n_senses DESC LIMIT ?`, a.limit ?? 50)));

  server.registerTool('recent_changes', {
    title: 'What changed recently', description: 'Entries whose content changed (indexed_at) since a timestamp, newest first.',
    inputSchema: { since: z.string().describe('ISO-8601, e.g. 2026-12-01T00:00:00Z'), repo: z.string().optional(), limit: z.number().int().max(1000).optional() },
  }, safe((a) => all(db, "SELECT indexed_at, repo_uri, file_path, class_name, symbol_name, kind, purpose, key FROM entries WHERE indexed_at >= ? AND (? IS NULL OR repo_uri = ? OR repo_uri LIKE '%/' || ?) ORDER BY indexed_at DESC LIMIT ?", a.since, a.repo ?? null, a.repo ?? null, a.repo ?? null, a.limit ?? 100)));

  server.registerTool('cross_repo_links', {
    title: 'Links between repos',
    description: 'Edges between repos and between specific files/symbols in different repos: package dependencies and submodules, HTTP client calls matched to server routes, shared contracts (OpenAPI, protobuf/gRPC, GraphQL, JSON Schema), gRPC client/server, shared tables, message topics/queues, shared env vars and service names, and copied code. Each has evidence (file, line, snippet) on both sides and a confidence. view=graph gives repo-level edges; view=counts gives totals per kind.',
    inputSchema: { repo: z.string().optional().describe('URI, owner/name or name; links where this repo is either side'), kind: z.enum(LINK_KINDS).optional(), min_confidence: z.number().min(0).max(1).optional(), view: z.enum(['links', 'graph', 'counts']).optional(), limit: z.number().int().max(2000).optional() },
  }, safe((a) => a.view === 'graph' ? repoGraph(db, { kind: a.kind, minConfidence: a.min_confidence }) : a.view === 'counts' ? linkCounts(db) : listLinks(db, { repo: a.repo, kind: a.kind, minConfidence: a.min_confidence, limit: a.limit ?? 200 })));

  server.registerTool('impact_of', {
    title: 'What in other repos breaks if this changes',
    description: 'Given a repo and a target (function/class/route handler name, entry key, file path, route like "GET /api/orders/:id", table, topic/queue, env var, package or service name), list every place in other repos linked to it, with direction, evidence, confidence and, for tables, the column differences and whether the ontology term varies.',
    inputSchema: { repo: z.string(), target: z.string(), limit: z.number().int().max(1000).optional() },
  }, safe((a) => impactOf(db, { repo: a.repo, target: a.target, limit: a.limit })));

  server.registerTool('trace', {
    title: 'Trace a flow from a UI screen',
    description: 'Follow a screen (key, name, file or route) through the API calls in its file and the files it imports, to the matching server route and handler in another repo, then to the tables and messages that handler touches and the other repos on them.',
    inputSchema: { screen: z.string(), repo: z.string().optional(), max_hops: z.number().int().min(1).max(5).optional() },
  }, safe((a) => trace(db, { screen: a.screen, repo: a.repo, maxHops: a.max_hops })));

  server.registerTool('query_sql', {
    title: 'Read-only SQL', description: 'Run one SELECT/WITH against the index. Tables: repos, entries, files, screens, fields, field_conditions, terms, term_senses, term_relations, link_endpoints, link_buckets, links, runs. See resource rcb://schema.',
    inputSchema: { sql: z.string(), limit: z.number().int().max(5000).optional() },
  }, safe((a) => readOnlyQuery(ro, a.sql, a.limit ?? 200)));

  server.registerTool('plan_build', {
    title: 'Plan a new build from the existing system',
    description: 'Describe what you want to build. Returns a grounded context pack: the most relevant existing code (with source), screens and field rules to mirror, and domain terms with meaning variations to resolve. Build from it using your own knowledge for the gaps. Set draft=true to also get a plan drafted by the configured local LLM.',
    inputSchema: { goal: z.string(), limit: z.number().int().min(3).max(30).optional(), draft: z.boolean().optional(), provider: z.string().optional().describe('vendor:model, e.g. anthropic:claude-haiku-4-5, openai:gpt-5-mini, xai:grok-4-fast-non-reasoning, openrouter:<slug>, ollama:qwen2.5-coder:3b. Defaults to RCB_PROVIDER or the config file.') },
  }, safe(async (a) => (await planBuild(db, a.goal, { limit: a.limit ?? 12, llm: a.draft ? llmFrom(a.provider, { db, fallback: 'ollama:qwen2.5-coder:3b' }) : null })).markdown));

  server.registerTool('update_index', {
    title: 'Incrementally update the index', description: 'Fetch and re-index only files changed since the last indexed commit. Omit repo to update every indexed repo.',
    inputSchema: { repo: z.string().optional() },
  }, safe(async (a) => {
    const rows = all(db, "SELECT * FROM repos WHERE ? IS NULL OR uri = ? OR uri LIKE '%/' || ?", a.repo ?? null, a.repo ?? null, a.repo ?? null);
    const out = [];
    for (const r of rows) {
      const info = { ...repoFromSpec(String(r.uri).startsWith('file://') ? String(r.uri) : String(r.uri)), uri: String(r.uri), owner: String(r.owner), name: String(r.name), cloneUrl: String(r.clone_url), defaultBranch: (r.default_branch as string) ?? null };
      const s = await indexRepo(db, info, { include: parseInclude(loadConfig().include) });
      out.push({ repo: s.repo, mode: s.mode, from: s.from, to: s.to, filesParsed: s.filesParsed, filesDeleted: s.filesDeleted, entriesChanged: s.entriesChanged + s.entriesAdded, ms: s.ms, changedFiles: s.changedFiles.slice(0, 50) });
    }
    return out;
  }));

  server.registerResource('schema', 'rcb://schema', { title: 'SQLite schema', mimeType: 'text/plain' }, async (uri) => ({ contents: [{ uri: uri.href, text: fs.readFileSync(new URL('../db/schema.sql', import.meta.url), 'utf8') }] }));

  server.registerPrompt('build_from_existing', {
    title: 'Build something new from the existing system', description: 'Plan and build a new app/service grounded in the indexed codebase.',
    argsSchema: { goal: z.string() },
  }, (a) => ({ messages: [{ role: 'user', content: { type: 'text', text: `I want to build: ${a.goal}\n\n1. Call plan_build with this goal.\n2. For each reused symbol, call get_source to read it fully.\n3. For every ⚠ term, call ontology_lookup and decide which meaning the new build uses.\n4. Propose the architecture and file layout, reusing existing code where it fits and using your own knowledge for gaps (say which is which).\n5. Then implement it.` } }] }));

  return server;
}

export async function startMcp(opts: { httpPort?: number } = {}): Promise<void> {
  if (!opts.httpPort) {
    await buildServer().connect(new StdioServerTransport());
    return;
  }
  // Stateless Streamable HTTP: a fresh server+transport per request.
  http.createServer(async (req, res) => {
    if (req.url !== '/mcp') { res.writeHead(404).end(); return; }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => { void transport.close(); void server.close(); });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }).listen(opts.httpPort, '127.0.0.1', () => process.stderr.write(`${APP_NAME} MCP (streamable HTTP) on http://127.0.0.1:${opts.httpPort}/mcp\n`));
}
