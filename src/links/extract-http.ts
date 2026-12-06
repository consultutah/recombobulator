// `http` endpoints: server routes (from the parser's route symbols, Next.js API files, OpenAPI specs) provide,
// client calls consume. Paths are normalized so `:id`, `{id}`, `<int:id>`, `[id]` and `${id}` all become `{}`.
import { parseAllDocuments } from 'yaml';
import type { FileFacts } from '../domain.ts';
import { type EndpointFact, snippetOf } from './model.ts';

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];
const STATIC = /\.(png|jpe?g|gif|svg|ico|css|scss|js|mjs|map|woff2?|ttf|html?|md|txt|pdf|zip|mp4|webp)$/i;
const lineOf = (text: string, idx: number) => text.slice(0, idx).split('\n').length;

/** Normalize a server route or a client path. Returns null when nothing literal is left. */
export function normPath(p: string): string | null {
  let s = p.trim().replace(/^\^/, '').replace(/\$$/, '').replace(/\(\?P?<\w+>[^)]*\)|\([^)]*\)/g, '{}'); // Django/regex groups
  s = s.split(/[?#]/)[0]!
    .replace(/<(?:\w+:)?\w+>/g, '{}').replace(/\{[^}/]*\}/g, '{}').replace(/\[\[?\.{0,3}\w+\]?\]/g, '{}')
    .replace(/(^|\/):\w+\??/g, '$1{}').replace(/(^|\/)\*\w*/g, '$1{}');
  const parts = s.split('/').filter(Boolean).map((x) => (x.includes('{}') ? '{}' : x.toLowerCase()));
  if (!parts.some((x) => x !== '{}')) return parts.length ? null : '/';
  return '/' + parts.join('/');
}

const bucketOf = (path: string) => path.split('/').filter((x) => x && x !== '{}').pop() ?? '/';
const httpEp = (role: 'provides' | 'consumes', method: string, path: string, line: number, snippet: string, meta: Record<string, unknown>): EndpointFact =>
  ({ kind: 'http', role, key: `${method} ${path}`, line, snippet, buckets: [bucketOf(path)], meta: { method, ...meta } });

/** Evaluate a URL argument's source text to a path template: literals kept, expressions → {}. */
export function evalUrlExpr(src: string): { path: string; host: string | null } | null {
  const parts = splitTop(src.trim(), '+');
  let s = '';
  for (const p0 of parts) {
    const p = p0.trim();
    const lit = p.match(/^(?:[fFrRbu$@]{0,2})(["'`])([\s\S]*)\1$/);
    if (lit) s += lit[2]!.replace(/\$\{[^}]*\}|#\{[^}]*\}|\\\([^)]*\)|\{[^}]*\}/g, '{}');
    else if (/^[\w.$\[\]'"()?!]+$/.test(p)) s += '{}';
    else return null;
  }
  if (!s) return null;
  let host: string | null = null;
  const abs = s.match(/^(?:https?:)?\/\/([^/{}]+|\{\})(\/.*)?$/i);
  if (abs) { host = abs[1] === '{}' ? null : abs[1]!.split(':')[0]!.toLowerCase(); s = abs[2] ?? '/'; }
  s = s.replace(/^(\{\})+(?=\/)/, '');       // `${API_BASE}/users` → `/users` (base URL supplied at runtime)
  if (!s.startsWith('/')) { if (/^[\w-]+(\/|$)/.test(s) && !abs) s = '/' + s; else return null; }
  if (STATIC.test(s.split(/[?#]/)[0]!)) return null;
  return { path: s, host };
}

function splitTop(s: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0, q = '', cur = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (q) { cur += ch; if (ch === '\\') { cur += s[++i] ?? ''; continue; } if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (depth === 0 && ch === sep) { out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur);
  return out;
}

/** The first argument's source text starting at `i` (just after `(`), stopping at a top-level `,` or `)`. */
function firstArg(text: string, i: number): string {
  let depth = 0, q = '';
  for (let j = i; j < Math.min(text.length, i + 600); j++) {
    const ch = text[j]!;
    if (q) { if (ch === '\\') { j++; continue; } if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'" || ch === '`') { q = ch; continue; }
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) { if (depth === 0) return text.slice(i, j); depth--; }
    else if (ch === ',' && depth === 0) return text.slice(i, j);
  }
  return text.slice(i, i + 200);
}

interface ClientPattern { re: RegExp; method: (m: RegExpMatchArray, after: string) => string }
const verb = (v: string) => { const u = v.toUpperCase().replace(/ASYNC$|FOROBJECT$|FORENTITY$|ASJSON(ASYNC)?$|FROMJSON(ASYNC)?$/g, ''); return METHODS.includes(u) ? u : 'ANY'; };
const methodIn = (after: string) => after.slice(0, 400).match(/method\s*[:=]\s*['"`](\w+)['"`]|HttpMethod\.(\w+)|\.httpMethod\s*=\s*"(\w+)"/i)?.slice(1).find(Boolean)?.toUpperCase() ?? 'GET';
const CLIENTS: ClientPattern[] = [
  { re: /\bfetch\(\s*/g, method: (_m, after) => methodIn(after) },                                                         // fetch(url, { method })
  { re: /\b(?:axios|api|http|client|request|ky|superagent|\$http|this\.\w+|\w*[aA]pi\w*|\w*[cC]lient|requests|httpx|session|conn|faraday|Faraday|HTTParty|RestClient|\$axios|useFetch|got)\.(get|post|put|patch|delete|head)(?:<[^>()]*>)?\(\s*/g, method: (m) => verb(m[1]!) },
  { re: /\baxios\(\s*/g, method: (_m, after) => methodIn(after) },
  { re: /\.(Get|Post|Put|Patch|Delete)(?:Async|AsJsonAsync|FromJsonAsync)\(\s*/g, method: (m) => verb(m[1]!) },             // C# HttpClient
  { re: /\.(getForObject|getForEntity|postForObject|postForEntity|put|delete|exchange|patchForObject)\(\s*/g, method: (m, after) => (m[1] === 'exchange' ? methodIn(after) : verb(m[1]!.replace(/For\w+$/, ''))) }, // RestTemplate
  { re: /\.(get|post|put|patch|delete)\(\)\s*\.uri\(\s*/g, method: (m) => verb(m[1]!) },                                    // WebClient
  { re: /Net::HTTP::(Get|Post|Put|Patch|Delete)\.new\(\s*(?:URI\(\s*)?/g, method: (m) => verb(m[1]!) },
  { re: /Net::HTTP\.(get|post)(?:_response)?\(\s*(?:URI\(\s*)?/g, method: (m) => verb(m[1]!) },
  { re: /\bURL\(\s*string:\s*/g, method: (_m, after) => methodIn(after) },                                                   // Swift URLSession
  { re: /\bhttp\.(Get|Post|Head)\(\s*/g, method: (m) => verb(m[1]!) },                                                       // Go
  { re: /\bhttp\.NewRequest(?:WithContext)?\(\s*(?:ctx,\s*)?(?:"(\w+)"|http\.Method(\w+)),\s*/g, method: (m) => verb(m[1] ?? m[2]!) },
  { re: /\blocalVarPath\s*=\s*/g, method: (_m, after) => methodIn(after) },                                                  // openapi-generator clients
];
const ANNOTATED_CLIENT = /@(GET|POST|PUT|PATCH|DELETE)\(\s*"([^"]+)"|\[(Get|Post|Put|Patch|Delete)\(\s*"([^"]+)"\)\]/g; // Retrofit, Refit
const CLIENT_LANGS = /^(typescript|tsx|javascript|jsx|vue|svelte|python|ruby|java|kotlin|c_sharp|swift|go|php|erb|html|razor)$/;

export function httpEndpoints(path: string, text: string, lang: string, facts: FileFacts): EndpointFact[] {
  const out: EndpointFact[] = [];
  const lines = text.split('\n');
  const feign = /@FeignClient\b/.test(text);
  for (const s of facts.symbols) {
    if (s.flavor !== 'route' || !s.name) continue;
    const [method, ...rest] = s.name.split(' ');
    const p = normPath(rest.join(' '));
    if (!p) continue;
    const fw = s.signature.match(/\(([^)]+)\)\s*$/)?.[1] ?? 'route';
    out.push(httpEp(feign ? 'consumes' : 'provides', method === '*' || !METHODS.includes(method!) ? 'ANY' : method!, p, s.startLine, snippetOf(lines[s.startLine - 1] ?? s.signature), { via: feign ? 'feign client' : fw, handler: s.signature.split('→ ')[1]?.split(' (')[0] ?? null }));
    if (!feign) out.push({ kind: 'contract', role: 'consumes', key: `openapi:${method} ${p}`, line: s.startLine, snippet: snippetOf(lines[s.startLine - 1] ?? ''), meta: { via: 'implements' } });
  }
  // Pages this repo serves itself (screen routes, Razor Pages by convention): never linked across repos, but they mark
  // the repo's own calls to them (functional tests, same-origin fetches) as served locally.
  const pageRoutes = facts.screens.map((x) => x.route).filter((r): r is string => !!r && r.startsWith('/'));
  const razor = path.match(/(?:^|\/)(?:Areas\/(\w+)\/)?Pages\/(.+)\.cshtml$/);
  if (razor && !/(^|\/)_/.test(razor[2]!)) pageRoutes.push(`/${razor[1] ? razor[1] + '/' : ''}${razor[2]!.replace(/(^|\/)Index$/, '')}`);
  for (const r of new Set(pageRoutes)) { const p = normPath(r); if (p && p !== '/') out.push(httpEp('provides', 'ANY', p, 1, `page ${r}`, { via: 'page' })); }
  const next = path.match(/(?:^|\/)(?:src\/)?(?:pages\/api\/(.+?)(?:\/index)?\.(?:ts|js)x?|app\/api\/(.+?)\/route\.(?:ts|js))$/);
  if (next) {
    const p = normPath('/api/' + (next[1] ?? next[2]!));
    const exported = [...text.matchAll(/export\s+(?:async\s+)?(?:function|const)\s+(GET|POST|PUT|PATCH|DELETE)\b/g)].map((m) => m[1]!);
    if (p) for (const m of exported.length ? exported : ['ANY']) out.push(httpEp('provides', m, p, 1, `Next.js API route ${path}`, { via: 'nextjs' }));
  }
  if ((lang === 'yaml' || lang === 'json') && /^\s*["']?(openapi|swagger)["']?\s*:/m.test(text)) out.push(...openapiEndpoints(text));
  if (!CLIENT_LANGS.test(lang)) return out;
  for (const c of CLIENTS) {
    for (const m of text.matchAll(c.re)) {
      const start = m.index! + m[0].length;
      const arg = firstArg(text, start);
      const u = evalUrlExpr(arg.replace(/^\s*\{\s*url\s*:\s*/, '').replace(/\s*\}\s*$/, ''));
      if (!u) continue;
      const p = normPath(u.path);
      if (!p) continue;
      const line = lineOf(text, m.index!);
      out.push(httpEp('consumes', c.method(m, text.slice(start, start + 400)), p, line, snippetOf(lines[line - 1] ?? ''), { via: 'client call', host: u.host }));
    }
  }
  for (const m of text.matchAll(ANNOTATED_CLIENT)) {
    const p = normPath(m[2] ?? m[4]!);
    if (p) { const line = lineOf(text, m.index!); out.push(httpEp('consumes', verb(m[1] ?? m[3]!), p, line, snippetOf(lines[line - 1] ?? ''), { via: m[1] ? 'retrofit' : 'refit' })); }
  }
  return out;
}

function openapiEndpoints(text: string): EndpointFact[] {
  let doc: Record<string, unknown> | null = null;
  try { doc = (text.trimStart().startsWith('{') ? JSON.parse(text) : parseAllDocuments(text)[0]?.toJS()) as Record<string, unknown>; } catch { return []; }
  const paths = doc?.paths as Record<string, Record<string, unknown>> | undefined;
  if (!paths) return [];
  const servers = (doc!.servers as Array<{ url?: string }> | undefined)?.[0]?.url ?? (doc!.basePath as string | undefined) ?? '';
  const prefix = servers.replace(/^\w+:\/\/[^/]+/, '').replace(/\/$/, '');
  const lines = text.split('\n');
  const out: EndpointFact[] = [];
  for (const [p, ops] of Object.entries(paths)) {
    const np = normPath(prefix + p);
    if (!np) continue;
    const line = Math.max(1, lines.findIndex((l) => l.includes(`${p}`)) + 1);
    for (const m of Object.keys(ops ?? {})) {
      const M = m.toUpperCase();
      if (!METHODS.includes(M)) continue;
      out.push(httpEp('provides', M, np, line, snippetOf(`${M} ${p}${(ops[m] as Record<string, unknown>)?.operationId ? ` (${(ops[m] as Record<string, unknown>).operationId})` : ''}`), { via: 'openapi' }));
      out.push({ kind: 'contract', role: 'provides', key: `openapi:${M} ${np}`, line, snippet: snippetOf(`${M} ${p}`), meta: { via: 'openapi' } });
    }
  }
  return out;
}
