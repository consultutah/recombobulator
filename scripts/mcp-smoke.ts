// Drives the MCP server exactly as an editor would: spawn over stdio, list tools, call real tools.
// Usage: node scripts/mcp-smoke.ts ["search query"]
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/rcb.ts', import.meta.url));
const client = new Client({ name: 'mcp-smoke', version: '0' });
await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--liftoff-only', bin, 'mcp'], env: { ...(process.env as Record<string, string>) } }));
const firstText = (r: unknown) => ((r as { content: Array<{ text: string }> }).content[0]?.text ?? '');
let failed = 0;
const check = (name: string, ok: boolean, detail: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); if (!ok) failed++; };

const tools = await client.listTools();
check('tools/list', tools.tools.length >= 12, tools.tools.map((t) => t.name).join(', '));

const q = process.argv[2] ?? 'user'; // generic: any indexed repo has something matching
const hits = JSON.parse(firstText(await client.callTool({ name: 'search_code', arguments: { query: q, limit: 5 } }))) as Array<{ key: string; kind: string; file_path: string; purpose: string; matched: string[] }>;
check('search_code', hits.length > 0, hits.map((h) => `${h.kind} ${h.file_path} [${h.matched}]`).join(' | '));

const sym = hits.find((h) => h.kind !== 'repo' && h.kind !== 'file') ?? hits[0]!;
const src = JSON.parse(firstText(await client.callTool({ name: 'get_source', arguments: { key: sym.key, max_lines: 15 } }))) as { text: string; commit: string };
check('get_source', src.text.length > 0, `${src.text.split('\n').length} lines @ ${src.commit.slice(0, 7)}`);

const screens = JSON.parse(firstText(await client.callTool({ name: 'list_screens', arguments: { limit: 3 } }))) as Array<{ key: string; name: string; fields: number }>;
const screen = JSON.parse(firstText(await client.callTool({ name: 'get_screen', arguments: { key: screens[0]!.key } }))) as { name: string; fields: Array<{ name: string; rules: unknown[] }> };
check('get_screen', screen.fields.length > 0, `${screen.name}: ${screen.fields.length} fields, ${screen.fields.reduce((a, f) => a + f.rules.length, 0)} rules`);

// With a single small repo there may be no varying term; fall back to any term with 2+ senses.
const vars = JSON.parse(firstText(await client.callTool({ name: 'list_term_variations', arguments: { limit: 5, include_consistent: true } }))) as Array<{ term: string; summary: string }>;
check('list_term_variations', vars.length > 0, vars.map((v) => v.term).join(', '));
const term = JSON.parse(firstText(await client.callTool({ name: 'ontology_lookup', arguments: { term: vars[0]!.term } }))) as { senses: unknown[] };
check('ontology_lookup', term.senses.length >= 2, `${vars[0]!.term}: ${term.senses.length} senses`);

const sql = JSON.parse(firstText(await client.callTool({ name: 'query_sql', arguments: { sql: 'select kind, count(*) n from entries group by kind' } })));
check('query_sql', Array.isArray(sql) && sql.length > 0, JSON.stringify(sql));
const bad = await client.callTool({ name: 'query_sql', arguments: { sql: 'delete from entries' } });
check('query_sql rejects writes', Boolean((bad as { isError?: boolean }).isError), firstText(bad));

const plan = firstText(await client.callTool({ name: 'plan_build', arguments: { goal: 'customer portal to view and pay invoices', limit: 5 } }));
check('plan_build', plan.includes('# Context pack') && plan.includes('```'), `${plan.length} chars, ${plan.split('\n').length} lines`);

// Cross-repo links. verify.sh indexes the acme link fixture alongside the main repo, so every kind should be present.
const counts = JSON.parse(firstText(await client.callTool({ name: 'cross_repo_links', arguments: { view: 'counts' } }))) as { links: Array<{ kind: string; n: number }> };
check('cross_repo_links (counts)', Array.isArray(counts.links), counts.links.map((k) => `${k.kind} ${k.n}`).join(', ') || 'no links in this DB');
const graph = JSON.parse(firstText(await client.callTool({ name: 'cross_repo_links', arguments: { view: 'graph', min_confidence: 0.5 } }))) as { edges: Array<{ from: string; to: string; kind: string; links: number }> };
const links = JSON.parse(firstText(await client.callTool({ name: 'cross_repo_links', arguments: { kind: 'http', limit: 5 } }))) as Array<{ from: { repo: string; file: string; line: number; key: string }; to: { repo: string; file: string; line: number; snippet: string } }>;
if (counts.links.length) {
  check('cross_repo_links (graph+evidence)', graph.edges.length > 0 && links.every((l) => l.to.file && l.to.line > 0), `${graph.edges.length} repo edges; e.g. ${links[0] ? `${links[0].from.key} -> ${links[0].to.file}:${links[0].to.line} ${links[0].to.snippet}` : '-'}`);
  const l = links[0]!;
  const impact = JSON.parse(firstText(await client.callTool({ name: 'impact_of', arguments: { repo: l.from.repo, target: l.from.key.replace(/^http:/, '') } }))) as { affected: unknown[]; repos_affected: Record<string, number> };
  check('impact_of', impact.affected.length > 0, `${l.from.key}: ${JSON.stringify(impact.repos_affected)}`);
  const tr = JSON.parse(firstText(await client.callTool({ name: 'trace', arguments: { screen: 'Checkout' } }))) as { steps?: unknown[]; text?: string; error?: string };
  check('trace', (tr.steps?.length ?? 0) > 1, (tr.text ?? tr.error ?? '').split('\n').slice(0, 4).join(' / '));
}

const prompts = await client.listPrompts();
check('prompts/list', prompts.prompts.some((p) => p.name === 'build_from_existing'), prompts.prompts.map((p) => p.name).join(', '));
await client.close();
process.exit(failed ? 1 : 0);
