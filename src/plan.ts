// "I want to build X": assemble a grounded context pack from the index (reusable code with source,
// matching screens + their field rules, domain terms + meaning variations) for the calling agent to build
// from with its own knowledge. Optionally asks the configured LLM to draft a plan from the pack.
import { all, type DB } from './db/db.ts';
import type { Llm } from './llm/client.ts';
import { search, type SearchHit } from './search/search.ts';
import { getSource } from './source.ts';
import { normalizeTerm } from './ontology/extract.ts';

export interface ContextPack {
  goal: string;
  repos: Array<{ uri: string; purpose: string }>;
  code: Array<SearchHit & { source?: string }>;
  files: SearchHit[];
  screens: Array<{ key: string; repo: string; file: string; name: string; platform: string; framework: string; route: string | null; fields: Array<{ name: string; control: string; label: string | null; rules: string[] }> }>;
  /** code in OTHER repos linked to the matched files (APIs they call or serve, shared tables, topics, contracts, packages) */
  linked: Array<{ kind: string; confidence: number; reason: string; here: string; repo: string; file: string; line: number; key: string; source?: string }>;
  terms: Array<{ term: string; display: string; has_variation: boolean; summary: string; senses: Array<{ context: string; role: string; attributes: string[] }> }>;
  draftPlan: string | null;
  markdown: string;
}

const repoName = (u: string) => u.split("/").pop();
const tokens = (s: string) => [...new Set(s.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]{3,}/g) ?? [])];

export async function planBuild(db: DB, goal: string, opts: { llm?: Llm | null; limit?: number; withSource?: number } = {}): Promise<ContextPack> {
  const limit = opts.limit ?? 12;
  const symbolHits = (await search(db, goal, { limit: limit * 2 })).filter((h) => ['class', 'function', 'method'].includes(h.kind)).slice(0, limit);
  const files = (await search(db, goal, { kind: 'file', limit: 8 }));
  const repos = all(db, "SELECT repo_uri uri, purpose FROM entries WHERE kind = 'repo'").map((r) => ({ uri: String(r.uri), purpose: String(r.purpose) }));

  const code = symbolHits.map((h, i) => {
    if (i >= (opts.withSource ?? 5)) return h;
    try { return { ...h, source: getSource(db, { key: h.key, maxLines: 80 }).text }; } catch { return h; }
  });

  // Screens: name/field overlap with the goal, plus screens living in files we matched.
  const goalToks = new Set(tokens(goal));
  const hitFiles = new Set([...symbolHits, ...files].map((h) => `${h.repo_uri}|${h.file_path}`));
  const screenRows = all(db, "SELECT s.id, s.key, s.repo_uri, s.file_path, s.name, s.platform, s.framework, s.route, group_concat(f.name || ' ' || coalesce(f.label,''), ' ') ftext FROM screens s LEFT JOIN fields f ON f.screen_id = s.id GROUP BY s.id");
  const scored = screenRows
    .map((s) => {
      const t = tokens(`${s.name} ${s.ftext ?? ''} ${s.route ?? ''}`);
      const score = t.filter((x) => goalToks.has(x)).length + (hitFiles.has(`${s.repo_uri}|${s.file_path}`) ? 2 : 0) + (tokens(String(s.name)).some((x) => goalToks.has(x)) ? 2 : 0);
      return { s, score };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, 6);
  const screens = scored.map(({ s }) => ({
    key: String(s.key), repo: String(s.repo_uri), file: String(s.file_path), name: String(s.name), platform: String(s.platform), framework: String(s.framework), route: (s.route as string) ?? null,
    fields: all(db, "SELECT f.name, f.control, f.label, group_concat(c.effect || ' when ' || c.expression, '; ') rules FROM fields f LEFT JOIN field_conditions c ON c.field_id = f.id WHERE f.screen_id = ? GROUP BY f.id ORDER BY f.line LIMIT 30", Number(s.id))
      .map((f) => ({ name: String(f.name), control: String(f.control), label: (f.label as string) ?? null, rules: f.rules ? String(f.rules).split('; ') : [] })),
  }));

  // Terms: goal words + names of matched classes, normalized the same way the ontology does it.
  const candidate = new Set<string>([...goalToks].map((t) => normalizeTerm(t.replace(/^./, (c) => c.toUpperCase()))?.term).filter((x): x is string => !!x));
  for (const h of symbolHits) if (h.class_name) { const n = normalizeTerm(h.class_name); if (n) candidate.add(n.term); }
  const terms = [...candidate].flatMap((t) => all(db, 'SELECT term, display, has_variation, summary FROM terms WHERE term = ?', t)).map((t) => ({
    term: String(t.term), display: String(t.display), has_variation: Boolean(t.has_variation), summary: String(t.summary),
    senses: all(db, 'SELECT context, role, attributes FROM term_senses WHERE term = ?', String(t.term)).map((s) => ({ context: String(s.context), role: String(s.role), attributes: JSON.parse(String(s.attributes)) as string[] })),
  })).sort((a, b) => Number(b.has_variation) - Number(a.has_variation)).slice(0, 12);

  // Cross-repo links touching the matched files: the other side's code is part of what the new build must respect.
  const touched = [...new Set([...hitFiles, ...screens.map((x) => `${x.repo}|${x.file}`)])].map((k) => k.split('|') as [string, string]);
  const linkRows = touched.length ? all(db, `SELECT l.kind, l.confidence, l.reason, f.repo_uri fr, f.file_path ff, f.line fl, f.key fk, t.repo_uri tr, t.file_path tf, t.line tl, t.key tk
    FROM links l JOIN link_endpoints f ON f.id = l.from_endpoint JOIN link_endpoints t ON t.id = l.to_endpoint
    WHERE l.kind != 'copy' AND (f.repo_uri || '|' || f.file_path IN (SELECT value FROM json_each(?)) OR t.repo_uri || '|' || t.file_path IN (SELECT value FROM json_each(?)))
    ORDER BY l.confidence DESC LIMIT 40`, JSON.stringify(touched.map((t) => t.join('|'))), JSON.stringify(touched.map((t) => t.join('|')))) : [];
  const touchedSet = new Set(touched.map((t) => t.join('|')));
  const seenOther = new Set<string>();
  const linked: ContextPack['linked'] = [];
  for (const r of linkRows) {
    const mineIsFrom = touchedSet.has(`${r.fr}|${r.ff}`);
    const other = mineIsFrom ? { repo: String(r.tr), file: String(r.tf), line: Number(r.tl), key: String(r.tk) } : { repo: String(r.fr), file: String(r.ff), line: Number(r.fl), key: String(r.fk) };
    const k = `${other.repo}|${other.file}|${other.line}`;
    if (seenOther.has(k) || !other.file) continue;
    seenOther.add(k);
    const entry = { kind: String(r.kind), confidence: Number(r.confidence), reason: String(r.reason), here: mineIsFrom ? `${repoName(String(r.fr))}/${r.ff}:${r.fl}` : `${repoName(String(r.tr))}/${r.tf}:${r.tl}`, ...other };
    if (linked.length < (opts.withSource ?? 5)) { try { Object.assign(entry, { source: getSource(db, { repo: other.repo, path: other.file, startLine: Math.max(1, other.line - 6), maxLines: 30 }).text }); } catch { /* source unavailable */ } }
    linked.push(entry);
    if (linked.length >= 12) break;
  }

  const pack: ContextPack = { goal, repos, code, files, screens, linked, terms, draftPlan: null, markdown: '' };
  pack.markdown = render(pack);
  if (opts.llm) {
    const prompt = `You are a senior engineer planning a new build. Use the CONTEXT PACK (real code from the user's existing system) as ground truth: reuse what exists, name the exact files/symbols you reuse, and resolve any term whose meaning varies between parts of the system before designing the data model. Fill gaps with your own knowledge and say so.\nWrite a concise plan with sections: Approach, Reuse (file/symbol -> how), New pieces, Data model (incl. term decisions), Screens & fields (with show/hide/disable rules), Build steps, Risks.\n\nGOAL: ${goal}\n\nCONTEXT PACK:\n${pack.markdown.slice(0, 14000)}`;
    try { pack.draftPlan = (await opts.llm.complete(prompt, { kind: 'plan', maxTokens: 4096 })).trim(); } catch (e) { pack.draftPlan = `(LLM draft failed: ${(e as Error).message})`; }
    pack.markdown += `\n## Draft plan (${opts.llm.model})\n\n${pack.draftPlan}\n`;
  }
  return pack;
}

function render(p: ContextPack): string {
  const out: string[] = [`# Context pack: ${p.goal}`, '', 'Grounding from the indexed system. Reuse what fits; fill gaps with your own knowledge and say where you did.', ''];
  out.push('## Systems in the index', ...p.repos.map((r) => `- **${repoName(r.uri)}** (${r.uri}): ${r.purpose}`), '');
  out.push('## Most relevant existing code', '| # | repo | file:line | symbol | purpose | key |', '|---|---|---|---|---|---|');
  p.code.forEach((h, i) => out.push(`| ${i + 1} | ${repoName(h.repo_uri)} | ${h.file_path}:${h.start_line ?? ''} | ${[h.class_name, h.symbol_name].filter(Boolean).join('.')} | ${(h.purpose ?? '').replace(/\|/g, '/')} | \`${h.key}\` |`));
  out.push('');
  for (const [i, h] of p.code.entries()) if (h.source) out.push(`### ${i + 1}. ${[h.class_name, h.symbol_name].filter(Boolean).join('.')} — ${repoName(h.repo_uri)}/${h.file_path}`, '```', h.source, '```', '');
  if (p.linked.length) {
    out.push('## Linked code in other repos', 'Other repos call, serve, share or depend on the code above. Keep these contracts working, or change both sides together.', '');
    for (const l of p.linked) {
      out.push(`- **${l.kind}** ${l.key}: ${l.here} ↔ ${repoName(l.repo)}/${l.file}:${l.line} (${l.reason}, confidence ${l.confidence})`);
      if (l.source) out.push('  ```', ...l.source.split('\n').map((x) => `  ${x}`), '  ```');
    }
    out.push('');
  }
  if (p.files.length) out.push('## Relevant files', ...p.files.map((f) => `- ${repoName(f.repo_uri)}/${f.file_path}: ${f.purpose}`), '');
  if (p.screens.length) {
    out.push('## Screens to mirror or extend');
    for (const s of p.screens) {
      out.push(`### ${s.name} (${s.framework}, ${s.platform}${s.route ? `, route ${s.route}` : ''}) — ${repoName(s.repo)}/${s.file}`);
      for (const f of s.fields) out.push(`- ${f.control} **${f.name}**${f.label && f.label !== f.name ? ` "${f.label}"` : ''}${f.rules.length ? ` — ${f.rules.join('; ')}` : ''}`);
      out.push('');
    }
  }
  if (p.terms.length) {
    out.push('## Domain terms', 'Terms marked ⚠ mean different things in different parts of the system. Pick one meaning for the new build and map the others explicitly.', '');
    for (const t of p.terms) {
      out.push(`- ${t.has_variation ? '⚠ ' : ''}**${t.display}**: ${t.summary}`);
      for (const s of t.senses) out.push(`  - ${s.context} (${s.role}): ${s.attributes.slice(0, 14).join(', ') || '—'}`);
    }
    out.push('');
  }
  return out.join('\n');
}
