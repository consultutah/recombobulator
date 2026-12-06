// Server entry points as searchable symbols: kind 'function', flavor 'route', name "GET /users/:id",
// className = the controller (when there is one), signature "GET /users/:id → users#show (rails)".
import type { SymbolFact } from '../domain.ts';

export const HTTP_VERBS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'all'] as const;

export function joinPath(...parts: Array<string | null | undefined>): string {
  const p = parts.filter((x): x is string => !!x && x !== '/').map((x) => x.replace(/^\/+|\/+$/g, '')).filter(Boolean).join('/');
  return '/' + p;
}

export function routeSymbol(o: { verb: string; path: string; handler: string | null; controller: string | null; framework: string; line: number; endLine?: number; doc?: string | null }): SymbolFact {
  const name = `${o.verb.toUpperCase()} ${o.path}`;
  return {
    kind: 'function', className: o.controller, name, flavor: 'route',
    signature: `${name}${o.handler ? ` → ${o.handler}` : ''} (${o.framework})`,
    startLine: o.line, endLine: o.endLine ?? o.line, doc: o.doc ?? null, code: `${name} → ${o.handler ?? '?'}`,
    members: [], typeRefs: [], bases: [],
  };
}
