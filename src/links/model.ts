// Cross-repo link model (see docs/cross-repo-links.md). Endpoints are per-file facts; links are derived from them.

export const LINK_KINDS = ['package', 'http', 'contract', 'rpc', 'data', 'message', 'config', 'copy'] as const;
export type LinkKind = (typeof LINK_KINDS)[number];

/** provides → consumes is directed; `uses` pairs with `uses` or `provides` for symmetric kinds (tables, env vars, copies). */
export const ROLES = ['provides', 'consumes', 'uses'] as const;
export type Role = (typeof ROLES)[number];

/** Bump when an extractor changes, so stored endpoints are re-extracted on the next index. */
export const LINKS_VERSION = 3;
/** Bump when a matcher (match.ts / store.ts rules) changes: links are recomputed from stored endpoints, no re-parse. */
export const MATCH_VERSION = 3;

export interface EndpointFact {
  kind: LinkKind;
  role: Role;
  /** normalized identity, e.g. 'npm:@acme/ui', 'GET /users/{}', 'table:order', 'topic:order.created' */
  key: string;
  line: number;
  /** one line of source evidence (values of env/secret lines are cut) */
  snippet: string;
  /** coarse lookup keys; defaults to [key] */
  buckets?: string[];
  /** kind-specific data: columns, http host/method, MinHash signature, via */
  meta?: Record<string, unknown>;
}

export interface StoredEndpoint extends EndpointFact {
  id: number;
  repoUri: string;
  filePath: string;
  entryKey: string | null;
}

export interface LinkMatch { kind: LinkKind; confidence: number; reason: string; detail?: Record<string, unknown> }

/** Is `a` → `b` a valid pairing for this kind? Returns the oriented pair or null. */
export function orient(a: StoredEndpoint, b: StoredEndpoint): [StoredEndpoint, StoredEndpoint] | null {
  if (a.repoUri === b.repoUri) return null;
  if (a.role === 'provides' && (b.role === 'consumes' || b.role === 'uses')) return [a, b];
  if (b.role === 'provides' && (a.role === 'consumes' || a.role === 'uses')) return [b, a];
  if (a.role === 'uses' && b.role === 'uses') return a.repoUri < b.repoUri ? [a, b] : [b, a];
  return null;
}

export const snippetOf = (line: string) => line.trim().replace(/\s+/g, ' ').slice(0, 200);
