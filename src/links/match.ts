// Per-kind verification of a candidate (provider, consumer) pair that shared a bucket.
import type { LinkMatch, StoredEndpoint } from './model.ts';
import { jaccardFromSignatures } from './minhash.ts';

const segs = (p: string) => p.split('/').filter(Boolean);
const isParam = (s: string) => s === '{}';

/** `GET /api/users/{}` → { method: 'GET', path: '/api/users/{}' } */
export function splitHttpKey(key: string): { method: string; path: string } {
  const i = key.indexOf(' ');
  return { method: key.slice(0, i), path: key.slice(i + 1) };
}

/** Align route and call path from the right, so a base prefix on either side (`/api`, a router mount) still matches. */
export function matchHttp(route: string, call: string): { confidence: number; reason: string } | null {
  const r = splitHttpKey(route), c = splitHttpKey(call);
  const methodOk = r.method === c.method || r.method === 'ANY' || c.method === 'ANY';
  if (!methodOk) return null;
  const rs = segs(r.path), cs = segs(c.path);
  const n = Math.min(rs.length, cs.length);
  if (!n) return null; // root paths say nothing about which server is meant
  let literals = 0;
  for (let i = 1; i <= n; i++) {
    const a = rs[rs.length - i]!, b = cs[cs.length - i]!;
    if (isParam(a) || isParam(b)) continue;
    if (a !== b) return null;
    literals++;
  }
  if (!literals) return null;
  let confidence = rs.length === cs.length ? 0.9 : cs.length > rs.length ? 0.75 : 0.6;
  let reason = rs.length === cs.length ? 'same method and path' : cs.length > rs.length ? `call has base prefix /${cs.slice(0, cs.length - rs.length).join('/')}` : `route has prefix /${rs.slice(0, rs.length - cs.length).join('/')} the call's base URL likely supplies`;
  if (literals === 1 && n === 1) { confidence -= 0.15; reason += '; single-segment path'; }
  if (r.method !== c.method) { confidence -= 0.1; reason += '; method unknown on one side'; }
  return { confidence: Math.max(0.2, confidence), reason };
}

const columns = (e: StoredEndpoint) => (e.meta?.columns as string[] | undefined) ?? [];

export function matchPair(from: StoredEndpoint, to: StoredEndpoint): LinkMatch | null {
  switch (from.kind) {
    case 'http': {
      if (from.meta?.via === 'page') return null; // page routes only shadow the repo's own calls (store.servedLocally)
      // An absolute URL to a dotted public host (api.anthropic.com) only links when the host names the provider repo.
      const host = (to.meta?.host as string | null | undefined) ?? null;
      const svc = from.repoUri.split('/').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '');
      if (host && host.includes('.') && !/^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.)/.test(host) && !host.replace(/[^a-z0-9.]/g, '').split('.').some((l) => l === svc || (l.length > 3 && svc.includes(l)))) return null;
      const m = matchHttp(from.key, to.key);
      if (!m) return null;
      const viaSpec = from.meta?.via === 'openapi';
      return { kind: viaSpec ? 'contract' : 'http', confidence: m.confidence, reason: viaSpec ? `client call matches OpenAPI operation (${m.reason})` : m.reason };
    }
    case 'copy': {
      const j = jaccardFromSignatures(String(from.meta?.sig ?? ''), String(to.meta?.sig ?? ''));
      if (j < 0.8) return null;
      return { kind: 'copy', confidence: Math.round(j * 100) / 100, reason: j === 1 ? 'identical normalized body' : `near-duplicate body (estimated Jaccard ${j.toFixed(2)})`, detail: { jaccard: j, lines: [from.meta?.lines, to.meta?.lines] } };
    }
    default:
      if (from.key !== to.key) return null;
  }
  switch (from.kind) {
    case 'package': return { kind: 'package', confidence: from.key.startsWith('repo:') ? 1 : 0.95, reason: `${to.filePath === '.gitmodules' ? 'submodule' : 'depends on'} ${from.key}${from.filePath ? ` published by ${from.filePath}` : ''}` };
    case 'contract': return { kind: 'contract', confidence: 0.9, reason: `${to.meta?.via ?? 'uses'} ${from.key} defined in ${from.filePath}` };
    case 'rpc': return { kind: 'rpc', confidence: 0.85, reason: `gRPC client of ${from.key.slice(5)} served here` };
    case 'message': return { kind: 'message', confidence: 0.85, reason: `${to.meta?.via ?? 'consumes'} ${from.key.slice(6)} produced here` };
    case 'data': {
      const a = columns(from), b = columns(to);
      const detail = { term: from.key.slice(6), from_columns: a, to_columns: b, only_from: a.filter((x) => b.length && !b.includes(x)), only_to: b.filter((x) => a.length && !a.includes(x)) };
      return from.role === 'provides'
        ? { kind: 'data', confidence: 0.8, reason: `uses table ${from.key.slice(6)} defined here`, detail }
        : { kind: 'data', confidence: 0.6, reason: `both repos use table ${from.key.slice(6)}`, detail };
    }
    case 'config': {
      const distinctive = (from.meta?.distinctive as boolean | undefined) ?? true;
      if (from.key.startsWith('svc:')) return { kind: 'config', confidence: from.filePath ? 0.8 : 0.7, reason: from.filePath ? `references service ${from.key.slice(4)} defined in ${from.filePath}` : `references service ${from.key.slice(4)}, the name of this repo` };
      if (from.role === 'provides') return { kind: 'config', confidence: distinctive ? 0.7 : 0.4, reason: `reads env ${from.key.slice(4)} set here` };
      return { kind: 'config', confidence: distinctive ? 0.5 : 0.3, reason: `both repos read env ${from.key.slice(4)}` };
    }
  }
  return null;
}
