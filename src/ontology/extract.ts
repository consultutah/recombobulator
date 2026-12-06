// Ontology = domain terms derived from class/struct/interface/table names and screens, grouped into
// "senses" (term x context). A context is repo + layer (data | service | ui | core). When the same term's
// attribute sets barely overlap across contexts, the term means different things in different places:
// that is a variation. Rebuilt wholesale on every run (derived data, so idempotent by construction).
import { all, type DB, nowIso, tx } from '../db/db.ts';
import type { Llm } from '../llm/client.ts';
import { parseJsonObject } from '../llm/json.ts';
import { words } from '../parse/util.ts';

const ROLE_SUFFIX: Array<[RegExp, Role]> = [
  [/(ViewModel|ViewController)$/, 'ui'],
  [/(View|Screen|Page|Form|Row|Card|Cell|Sheet|Modal|Dialog|Panel|Editor|Picker|Section|Tile|Banner|Detail|Details|List|Grid|Table|Button|Badge)$/, 'ui'],
  [/(Service|Manager|Store|Repository|Repo|Client|Controller|Provider|Handler|Scheduler|Engine|Api|API|Router|Gateway|Worker|Job|Importer|Exporter|Builder|Factory|Parser|Generator)$/, 'service'],
  [/(Model|Entity|DTO|Dto|Schema|Record|Row|Data|Info|Props|Type|State|Payload|Request|Response|Input|Output|Config|Settings|Options)$/, 'entity'],
];
type Role = 'entity' | 'service' | 'ui' | 'other';
const GENERIC = new Set(['app', 'content', 'main', 'root', 'base', 'helper', 'helpers', 'util', 'utils', 'constant', 'constants', 'theme', 'error', 'errors', 'test', 'tests', 'mock', 'index', 'default', 'props', 'state', 'context', 'config', 'settings', 'options', 'type', 'types', 'view', 'screen', 'page', 'component', 'layout', 'style', 'styles', 'preview', 'previews', 'key', 'keys', 'event', 'action', 'result', 'response', 'request', 'data', 'info', 'item', 'items', 'value', 'field', 'list', 'section', 'row', 'cell', 'card', 'button', 'label', 'icon', 'image', 'color', 'font', 'size', 'mode', 'kind', 'status', 'step', 'tab', 'route', 'router', 'api', 'client', 'server', 'store', 'model', 'service', 'manager', 'provider', 'controller', 'handler']);

export function normalizeTerm(name: string): { term: string; role: Role } | null {
  let n = name.replace(/^[IT](?=[A-Z][a-z])/, ''); // IUser, TOrder
  let role: Role = 'other';
  for (let i = 0; i < 2; i++) {
    for (const [re, r] of ROLE_SUFFIX) {
      if (re.test(n) && n.replace(re, '').length >= 3) { if (role === 'other') role = r; n = n.replace(re, ''); break; }
    }
  }
  const w = words(n).split(' ').filter(Boolean);
  if (!w.length) return null;
  const last = w[w.length - 1]!;
  w[w.length - 1] = last.length > 3 && /[^s]s$/.test(last) ? (last.endsWith('ies') ? last.slice(0, -3) + 'y' : last.slice(0, -1)) : last;
  const term = w.join(' ');
  if (term.length < 3 || GENERIC.has(term) || /^\d/.test(term)) return null;
  return { term, role };
}

const LAYER_RULES: Array<[RegExp, string]> = [
  [/(^|\/)(ui|views?|pages|screens|components|Features|frontend|web|client|app\/\(|public)(\/|$)/i, 'ui'],
  [/(^|\/)(models?|schema|schemas|db|database|migrations?|entities|types|domain|prisma|sql)(\/|$)|\.sql$/i, 'data'],
  [/(^|\/)(server|api|services?|routes|controllers|backend|functions|lambda|lib|System|State|Networking)(\/|$)/i, 'service'],
];
export const layerOf = (path: string): string => LAYER_RULES.find(([re]) => re.test(path))?.[1] ?? 'core';
/** Top-level folder separates sub-systems in a monorepo (server/, mobile/, web/). Root files share '.'. */
export const areaOf = (path: string): string => (path.includes('/') ? path.split('/')[0]! : '.');
export const contextOf = (repo: string, path: string, layer = layerOf(path)): string => `${repo}/${areaOf(path)}:${layer}`;
const normAttr = (a: string) => a.replace(/[_\-\s]/g, '').toLowerCase();

interface Sense { term: string; context: string; role: Role; spellings: Set<string>; attributes: Set<string>; evidence: Set<string>; refs: Set<string>; bases: Set<string> }

export interface OntologyStats { terms: number; senses: number; relations: number; variations: number; llmMeanings: number; ms: number }

export async function buildOntology(db: DB, opts: { llm?: Llm | null; log?: (m: string) => void; maxLlmTerms?: number } = {}): Promise<OntologyStats> {
  const t0 = Date.now();
  const senses = new Map<string, Sense>();
  const repoName = (uri: string) => uri.split('/').pop()!;
  const sense = (term: string, context: string, role: Role) => {
    const k = `${term}\u0000${context}`;
    let s = senses.get(k);
    if (!s) senses.set(k, (s = { term, context, role, spellings: new Set(), attributes: new Set(), evidence: new Set(), refs: new Set(), bases: new Set() }));
    if (s.role === 'other' || (role === 'entity' && s.role !== 'entity')) s.role = role;
    return s;
  };

  for (const r of all(db, "SELECT key, repo_uri, file_path, class_name, flavor, members, refs FROM entries WHERE kind = 'class'")) {
    const name = String(r.class_name);
    const flavor = String(r.flavor ?? '');
    if (flavor === 'extension') continue;
    const tableName = flavor === 'table' ? name.replace(/_(\w)/g, (_m, c: string) => c.toUpperCase()).replace(/^\w/, (c) => c.toUpperCase()) : name;
    const nt = normalizeTerm(tableName);
    if (!nt) continue;
    const members = JSON.parse(String(r.members ?? '[]')) as string[];
    const role: Role = flavor === 'table' || ((['struct', 'interface', 'type', 'record', 'class', 'enum'].includes(flavor)) && nt.role === 'other' && members.length > 0) ? 'entity' : nt.role;
    const s = sense(nt.term, contextOf(repoName(String(r.repo_uri)), String(r.file_path), flavor === 'table' ? 'data' : undefined), role);
    s.spellings.add(name);
    s.evidence.add(String(r.key));
    for (const m of members) if (m.length > 1 && !/^(id|body|_|self)$/.test(m)) s.attributes.add(normAttr(m));
    for (const ref of JSON.parse(String(r.refs ?? '[]')) as string[]) s.refs.add(ref);
  }
  for (const r of all(db, 'SELECT s.key, s.repo_uri, s.file_path, s.name, group_concat(f.name, char(31)) fields FROM screens s LEFT JOIN fields f ON f.screen_id = s.id GROUP BY s.id')) {
    const nt = normalizeTerm(String(r.name));
    if (!nt) continue;
    const s = sense(nt.term, contextOf(repoName(String(r.repo_uri)), String(r.file_path), 'ui'), 'ui');
    s.spellings.add(String(r.name));
    s.evidence.add(String(r.key));
    for (const f of String(r.fields ?? '').split('\u001f')) if (f && /^[\w.]+$/.test(f)) s.attributes.add(normAttr(f.split('.').pop()!));
  }

  // Group senses by term; keep terms that are domain-ish (an entity somewhere, or seen in 2+ places).
  const byTerm = new Map<string, Sense[]>();
  for (const s of senses.values()) byTerm.set(s.term, [...(byTerm.get(s.term) ?? []), s]);
  const kept = [...byTerm.entries()].filter(([, ss]) => ss.some((s) => s.role === 'entity') || ss.length > 1);
  const termOfClass = new Map<string, string>();
  for (const [term, ss] of kept) for (const s of ss) for (const sp of s.spellings) termOfClass.set(sp, term);

  const jaccard = (a: Set<string>, b: Set<string>) => { const inter = [...a].filter((x) => b.has(x)).length; const uni = new Set([...a, ...b]).size; return uni ? inter / uni : 1; };
  const rows = kept.map(([term, ss]) => {
    // UI senses hold view state, not domain attributes; comparing them to entities is always 'different'.
    const withAttrs = ss.filter((s) => s.attributes.size >= 2 && s.role !== 'ui');
    const pairs: number[] = [];
    for (let i = 0; i < withAttrs.length; i++) for (let j = i + 1; j < withAttrs.length; j++) pairs.push(jaccard(withAttrs[i]!.attributes, withAttrs[j]!.attributes));
    const score = pairs.length ? 1 - pairs.reduce((a, b) => a + b, 0) / pairs.length : 0;
    const contexts = new Set(ss.map((s) => s.context));
    const display = [...ss.flatMap((s) => [...s.spellings])].sort((a, b) => a.length - b.length)[0] ?? term;
    return { term, ss, score, hasVariation: withAttrs.length >= 2 && score >= 0.6, contexts, display };
  });

  const deterministicSummary = (r: (typeof rows)[number]) => {
    if (!r.hasVariation) return `${r.display}: ${r.ss.length} place(s); consistent attributes.`;
    const all3 = r.ss.filter((s) => s.attributes.size >= 2 && s.role !== 'ui');
    const shared = [...all3[0]!.attributes].filter((a) => all3.every((s) => s.attributes.has(a)));
    return `"${r.term}" means different things: ` + all3.map((s) => `in ${s.context} (${s.role}) it carries ${[...s.attributes].filter((a) => !shared.includes(a)).slice(0, 6).join(', ') || '—'}`).join('; ') + (shared.length ? `. Shared: ${shared.slice(0, 6).join(', ')}.` : '. No shared attributes.');
  };

  const meanings = new Map<string, { summary: string; perContext: Record<string, string> }>();
  if (opts.llm) {
    const targets = rows.filter((r) => r.hasVariation).sort((a, b) => b.score * b.ss.length - a.score * a.ss.length).slice(0, opts.maxLlmTerms ?? 25);
    for (const r of targets) {
      const prompt = `A domain term appears in several parts of a software system with different attribute sets.\nTerm: "${r.term}"\n${r.ss.map((s) => `- context "${s.context}" (${s.role}), names ${[...s.spellings].join('/')}: attributes ${[...s.attributes].slice(0, 25).join(', ')}`).join('\n')}\nReturn only JSON: {"summary": "<one or two sentences on how the meaning differs and the risk of conflating them>", "contexts": {"<context>": "<one-sentence meaning in that context>"}}`;
      try {
        const out = parseJsonObject(await opts.llm.complete(prompt, { json: true, kind: 'ontology' }));
        if (out && typeof out.summary === 'string') meanings.set(r.term, { summary: out.summary, perContext: (out.contexts as Record<string, string>) ?? {} });
        opts.log?.(`  meaning: ${r.term}`);
      } catch (e) { opts.log?.(`  ! ${r.term}: ${(e as Error).message}`); }
    }
  }

  let relations = 0;
  tx(db, () => {
    db.exec('DELETE FROM term_relations; DELETE FROM term_senses; DELETE FROM terms;');
    const insT = db.prepare('INSERT INTO terms(term, display, kinds, n_contexts, n_senses, variation_score, has_variation, summary, summary_source) VALUES (?,?,?,?,?,?,?,?,?)');
    const insS = db.prepare('INSERT INTO term_senses(term, context, role, spellings, attributes, evidence, meaning, meaning_source) VALUES (?,?,?,?,?,?,?,?)');
    const insR = db.prepare('INSERT OR IGNORE INTO term_relations(from_term, rel, to_term, context, evidence) VALUES (?,?,?,?,?)');
    for (const r of rows) {
      const m = meanings.get(r.term);
      insT.run(r.term, r.display, JSON.stringify([...new Set(r.ss.map((s) => s.role))]), r.contexts.size, r.ss.length, Math.round(r.score * 1000) / 1000, Number(r.hasVariation), m?.summary ?? deterministicSummary(r), m ? opts.llm!.model : 'heuristic');
      for (const s of r.ss) {
        const meaning = m?.perContext[s.context] ?? null;
        insS.run(r.term, s.context, s.role, JSON.stringify([...s.spellings]), JSON.stringify([...s.attributes].sort()), JSON.stringify([...s.evidence].slice(0, 50)), meaning, meaning ? opts.llm!.model : null);
        for (const ref of s.refs) {
          const to = termOfClass.get(ref);
          if (to && to !== r.term) relations += Number(insR.run(r.term, 'has', to, s.context, ref).changes);
        }
        if (s.role === 'ui' && r.ss.some((o) => o.role === 'entity')) relations += Number(insR.run(r.term, 'shown_on', r.term, s.context, [...s.spellings][0] ?? null).changes);
      }
    }
    db.prepare("INSERT INTO meta(key, value) VALUES ('last_ontology', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(nowIso());
  });
  return { terms: rows.length, senses: rows.reduce((a, r) => a + r.ss.length, 0), relations, variations: rows.filter((r) => r.hasVariation).length, llmMeanings: meanings.size, ms: Date.now() - t0 };
}
