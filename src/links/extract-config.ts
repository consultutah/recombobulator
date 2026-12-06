// `config` endpoints: env var names (read in code, set in .env/compose/k8s) and service names (compose/k8s services, URL hosts).
// Values are never stored: env lines are cut to `NAME=`.
import { parseAllDocuments } from 'yaml';
import { type EndpointFact, snippetOf } from './model.ts';

const COMMON = new Set('NODE_ENV PORT HOST HOSTNAME HOME PATH PWD USER SHELL TERM TMPDIR TEMP TZ LANG DEBUG CI ENV ENVIRONMENT LOG_LEVEL APP_ENV RAILS_ENV RACK_ENV PYTHONPATH JAVA_HOME GOPATH VERCEL_ENV VERCEL_URL NEXT_RUNTIME BASE_URL PUBLIC_URL DEV MODE PROD SSR'.split(' '));
export const svcName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, '');
const lineOf = (text: string, idx: number) => text.slice(0, idx).split('\n').length;

const READS: RegExp[] = [
  /process\.env\.([A-Z][A-Z0-9_]+)/g, /process\.env\[\s*['"]([A-Z][A-Z0-9_]+)['"]\s*\]/g, /import\.meta\.env\.([A-Z][A-Z0-9_]+)/g,
  /os\.environ(?:\.get)?[[(]\s*['"]([A-Z][A-Z0-9_]+)['"]/g, /os\.getenv\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g, /\bENV(?:\.fetch)?[[(]\s*['"]([A-Z][A-Z0-9_]+)['"]/g,
  /System\.getenv\(\s*"([A-Z][A-Z0-9_]+)"/g, /Environment\.GetEnvironmentVariable\(\s*"([A-Z][A-Z0-9_]+)"/g, /\.environment\[\s*"([A-Z][A-Z0-9_]+)"\s*\]/g,
  /os\.Getenv\(\s*"([A-Z][A-Z0-9_]+)"/g, /Deno\.env\.get\(\s*['"]([A-Z][A-Z0-9_]+)['"]/g, /\$\{([A-Z][A-Z0-9_]+)(?::-[^}]*)?\}/g,
];
const URL_HOST = /\b(?:https?|grpc|amqp|redis|postgres(?:ql)?|mongodb|mysql|nats|kafka):\/\/(?:[^@\s/'"`]+@)?([a-z][a-z0-9-]*)(?::\d+)?(?=[/'"`\s]|$)/gi;
const NOT_SVC = new Set(['localhost', 'example', 'host', 'user', 'username', 'password', 'db', 'database', 'server', 'your', 'myapp', 'app']);

function envEp(name: string, role: 'provides' | 'uses', line: number, snippet: string, via: string): EndpointFact | null {
  if (COMMON.has(name) || name.length < 4 || name.startsWith('npm_')) return null;
  return { kind: 'config', role, key: `env:${name}`, line, snippet, meta: { via, distinctive: name.includes('_') && name.length >= 8 } };
}

export function configEndpoints(path: string, text: string, lang: string): EndpointFact[] {
  const out: EndpointFact[] = [];
  const base = path.split('/').pop()!;
  const push = (e: EndpointFact | null) => { if (e) out.push(e); };
  if (lang === 'dotenv') {
    text.split('\n').forEach((l, i) => { const m = l.match(/^\s*(?:export\s+)?([A-Z][A-Z0-9_]+)\s*=/); if (m) push(envEp(m[1]!, 'provides', i + 1, `${m[1]}=`, base)); });
    return out;
  }
  if (lang === 'yaml') {
    let docs: unknown[] = [];
    try { docs = parseAllDocuments(text).map((d) => d.toJS()); } catch { docs = []; }
    const lines = text.split('\n');
    const find = (needle: string) => Math.max(1, lines.findIndex((l) => l.includes(needle)) + 1);
    for (const d of docs as Array<Record<string, unknown> | null>) {
      if (!d || typeof d !== 'object') continue;
      const services = d.services as Record<string, Record<string, unknown>> | undefined;
      if (services && typeof services === 'object' && /compose|docker/i.test(base + JSON.stringify(Object.values(services)[0] ?? {}))) {
        for (const [name, s] of Object.entries(services)) {
          out.push({ kind: 'config', role: 'provides', key: `svc:${svcName(name)}`, line: find(`${name}:`), snippet: snippetOf(`${name}: ${s?.build ? `build ${JSON.stringify(s.build)}` : s?.image ? `image ${s.image}` : ''}`), meta: { via: 'docker compose', image: s?.image ?? null, build: s?.build ?? null } });
          const env = s?.environment;
          const entries: Array<[string, unknown]> = Array.isArray(env) ? env.map((x) => String(x).split('=') as [string, string]) : env && typeof env === 'object' ? Object.entries(env) : [];
          for (const [k, v] of entries) {
            push(envEp(k, 'provides', find(k), `${k}=`, `compose service ${name}`));
            for (const h of hostsIn(String(v ?? ''))) out.push({ kind: 'config', role: 'consumes', key: `svc:${h}`, line: find(k), snippet: `${k}=<service ${h}>`, meta: { via: `compose env of ${name}` } });
          }
          for (const dep of Array.isArray(s?.depends_on) ? s.depends_on : s?.depends_on && typeof s.depends_on === 'object' ? Object.keys(s.depends_on) : []) out.push({ kind: 'config', role: 'consumes', key: `svc:${svcName(String(dep))}`, line: find(`${name}:`), snippet: `${name} depends_on ${dep}`, meta: { via: 'compose depends_on' } });
        }
      }
      if (d.kind === 'Service' && (d.metadata as Record<string, unknown> | undefined)?.name) {
        const n = String((d.metadata as Record<string, unknown>).name);
        out.push({ kind: 'config', role: 'provides', key: `svc:${svcName(n)}`, line: find(`name: ${n}`), snippet: `kind: Service name: ${n}`, meta: { via: 'kubernetes Service' } });
      }
      const containers = (((d.spec as Record<string, unknown> | undefined)?.template as Record<string, unknown> | undefined)?.spec as Record<string, unknown> | undefined)?.containers;
      if (Array.isArray(containers)) for (const c of containers as Array<Record<string, unknown>>) for (const e of (c.env as Array<Record<string, unknown>> | undefined) ?? []) {
        const k = String(e.name ?? '');
        push(envEp(k, 'provides', find(`name: ${k}`), `${k}=`, `kubernetes ${d.kind} ${String((d.metadata as Record<string, unknown> | undefined)?.name ?? '')}`));
        for (const h of hostsIn(String(e.value ?? ''))) out.push({ kind: 'config', role: 'consumes', key: `svc:${h}`, line: find(`name: ${k}`), snippet: `${k}=<service ${h}>`, meta: { via: 'kubernetes env' } });
      }
    }
    return out;
  }
  if (!/^(typescript|tsx|javascript|jsx|vue|svelte|python|ruby|java|kotlin|c_sharp|swift|go|php)$/.test(lang)) return out;
  for (const re of READS.slice(0, -1)) for (const m of text.matchAll(re)) push(envEp(m[1]!, 'uses', lineOf(text, m.index!), snippetOf(text.split('\n')[lineOf(text, m.index!) - 1] ?? ''), 'code'));
  for (const m of text.matchAll(URL_HOST)) {
    const h = m[1]!.toLowerCase();
    if (NOT_SVC.has(h) || h.length < 3) continue;
    const line = lineOf(text, m.index!);
    out.push({ kind: 'config', role: 'consumes', key: `svc:${svcName(h)}`, line, snippet: snippetOf(text.split('\n')[line - 1] ?? ''), meta: { via: 'URL host' } });
  }
  return out;
}

/** Dotless hosts in `cartservice:7070`, `http://cartservice:8080/x`, `redis://cache:6379`. */
function hostsIn(v: string): string[] {
  const out = new Set<string>();
  for (const m of v.matchAll(URL_HOST)) if (!NOT_SVC.has(m[1]!.toLowerCase())) out.add(svcName(m[1]!));
  const bare = v.match(/^([a-z][a-z0-9-]{2,}):(\d{2,5})$/i);
  if (bare && !NOT_SVC.has(bare[1]!.toLowerCase())) out.add(svcName(bare[1]!));
  return [...out];
}
