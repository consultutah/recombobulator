// All link endpoints for one file. Pure: (path, text, language, parsed facts) → EndpointFact[].
import type { FileFacts } from '../domain.ts';
import { configEndpoints } from './extract-config.ts';
import { contractEndpoints } from './extract-contracts.ts';
import { dataEndpoints } from './extract-data.ts';
import { httpEndpoints } from './extract-http.ts';
import { manifestEndpoints } from './extract-manifests.ts';
import { messagingEndpoints } from './extract-messaging.ts';
import { minhash } from './minhash.ts';
import type { EndpointFact } from './model.ts';

export function extractEndpoints(path: string, text: string, lang: string, facts: FileFacts): EndpointFact[] {
  return [
    ...manifestEndpoints(path, text),
    ...configEndpoints(path, text, lang),
    ...httpEndpoints(path, text, lang, facts),
    ...contractEndpoints(path, text, lang),
    ...dataEndpoints(path, text, lang, facts),
    ...messagingEndpoints(text, lang),
    ...copyEndpoints(path, text, facts),
  ];
}

/** One `copy` endpoint per function/method big enough to matter (≥ 60 tokens), keyed by its normalized-token hash. */
function copyEndpoints(path: string, text: string, facts: FileFacts): EndpointFact[] {
  if (/(^|\/)(test|tests|spec|__tests__|e2e)\//i.test(path)) return [];
  const lines = text.split('\n');
  const out: EndpointFact[] = [];
  for (const s of facts.symbols) {
    if ((s.kind !== 'function' && s.kind !== 'method') || s.flavor === 'route' || s.endLine - s.startLine < 4) continue;
    const body = lines.slice(s.startLine - 1, s.endLine).join('\n');
    const h = minhash(body);
    if (!h) continue;
    out.push({ kind: 'copy', role: 'uses', key: `copy:${h.exact}`, line: s.startLine, snippet: lines[s.startLine - 1]?.trim().slice(0, 200) ?? '', buckets: [h.exact, ...h.bands], meta: { sig: h.sig, lines: s.endLine - s.startLine + 1, symbol: [s.className, s.name].filter(Boolean).join('.') } });
  }
  return out;
}
