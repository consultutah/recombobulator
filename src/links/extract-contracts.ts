// `contract` + `rpc` endpoints: protobuf services and their gRPC stubs/servers, GraphQL schema fields and operations, JSON Schema $id/$ref.
import { type EndpointFact, snippetOf } from './model.ts';

const lineOf = (text: string, idx: number) => text.slice(0, idx).split('\n').length;
const CODE = /^(typescript|tsx|javascript|jsx|vue|svelte|python|ruby|java|kotlin|c_sharp|swift|go|php)$/;

const GRPC_SERVER: RegExp[] = [/\bRegister(\w+?)Server\(/g, /\b(\w+?)Servicer\b/g, /\b(\w+?)Grpc\.\1ImplBase\b/g, /\b(\w+?)Grpc\.\w*ImplBase\b/g, /\b\w+\.(\w+?)Base\b(?=\s*[{,\n]|\s*$)/gm, /addService\(\s*[\w.]*?\.?(\w+)\.service\b/g, /\bimplements\s+(\w+)Server\b/g];
const GRPC_CLIENT: RegExp[] = [/\bNew(\w+?)Client\(/g, /\b(\w+?)Stub\(/g, /\b(\w+?)Grpc\.new(?:Blocking|Future)?Stub\(/g, /new\s+\w+\.(\w+?)\.\1Client\(/g, /new\s+(?:\w+\.)*(\w+)\.\1Client\(/g, /new\s+[\w.]*?\.?(\w+Service)\(\s*[^,()]+,\s*(?:grpc\.)?credentials/g, /new\s+(\w+Service)Client\(/g];

export function contractEndpoints(path: string, text: string, lang: string): EndpointFact[] {
  const out: EndpointFact[] = [];
  const lines = text.split('\n');
  const at = (idx: number) => { const line = lineOf(text, idx); return { line, snippet: snippetOf(lines[line - 1] ?? '') }; };
  if (lang === 'proto') {
    const pkg = text.match(/^\s*package\s+([\w.]+)\s*;/m)?.[1] ?? null;
    for (const m of text.matchAll(/^\s*service\s+(\w+)\s*\{/gm)) {
      const rpcs = [...text.slice(m.index!).matchAll(/rpc\s+(\w+)\s*\(/g)].map((r) => r[1]!);
      out.push({ kind: 'contract', role: 'provides', key: `grpc:${m[1]}`, ...at(m.index!), meta: { via: 'protobuf', package: pkg, rpcs } });
    }
    for (const m of text.matchAll(/^\s*import\s+"([^"]+\.proto)"/gm)) out.push({ kind: 'contract', role: 'consumes', key: `proto:${m[1]!.split('/').pop()}`, ...at(m.index!), meta: { via: 'imports' } });
    out.push({ kind: 'contract', role: 'provides', key: `proto:${path.split('/').pop()}`, line: 1, snippet: `${path}`, meta: { via: 'protobuf file' } });
    return out;
  }
  if (lang === 'graphql') { out.push(...graphql(text, 0, at)); return out; }
  if (lang === 'json' && /"\$schema"/.test(text)) {
    const id = text.match(/"\$id"\s*:\s*"([^"]+)"/);
    if (id) out.push({ kind: 'contract', role: 'provides', key: `jsonschema:${normSchemaId(id[1]!)}`, ...at(id.index!), meta: { via: 'JSON Schema $id' } });
  }
  if (lang === 'json' || lang === 'yaml' || CODE.test(lang)) {
    for (const m of text.matchAll(/["']?\$ref["']?\s*:\s*["'](https?:\/\/[^"'#]+)/g)) out.push({ kind: 'contract', role: 'consumes', key: `jsonschema:${normSchemaId(m[1]!)}`, ...at(m.index!), meta: { via: '$ref' } });
  }
  if (!CODE.test(lang)) return out;
  for (const m of text.matchAll(/["'`](https?:\/\/[^"'`\s]+\.schema\.json)["'`]/g)) out.push({ kind: 'contract', role: 'consumes', key: `jsonschema:${normSchemaId(m[1]!)}`, ...at(m.index!), meta: { via: 'loads schema' } });
  if (/grpc|protobuf|_pb2|\.pb\.|Grpc|proto/i.test(text)) {
    for (const re of GRPC_SERVER) for (const m of text.matchAll(re)) {
      const svc = m[1]!;
      if (!/^[A-Z]\w+$/.test(svc) || /^(Unimplemented|Unsafe|Http|Web|Data|Base|Controller)/.test(svc)) continue;
      out.push({ kind: 'rpc', role: 'provides', key: `grpc:${svc}`, ...at(m.index!), meta: { via: 'gRPC server' } });
      out.push({ kind: 'contract', role: 'consumes', key: `grpc:${svc}`, ...at(m.index!), meta: { via: 'implements' } });
    }
    for (const re of GRPC_CLIENT) for (const m of text.matchAll(re)) {
      const svc = m[1]!;
      if (!/^[A-Z]\w+$/.test(svc) || /^(Http|Web|S3|Sqs|Sns|Dynamo|Redis|Mongo)/.test(svc)) continue;
      out.push({ kind: 'rpc', role: 'consumes', key: `grpc:${svc}`, ...at(m.index!), meta: { via: 'gRPC client' } });
      out.push({ kind: 'contract', role: 'consumes', key: `grpc:${svc}`, ...at(m.index!), meta: { via: 'client stub of' } });
    }
  }
  for (const m of text.matchAll(/\b(?:gql|graphql)\s*(?:\(\s*)?`([\s\S]*?)`/g)) out.push(...graphql(m[1]!, m.index! + m[0].indexOf('`') + 1, at));
  return out;
}

const normSchemaId = (s: string) => s.replace(/^https?:\/\//, '').replace(/#.*$/, '').replace(/\/$/, '').toLowerCase();

/** Schema: `type Query { orders(...): [Order] }` → provides graphql:Query.orders. Operation: `query { orders { id } }` → consumes. */
function graphql(src: string, base: number, at: (i: number) => { line: number; snippet: string }): EndpointFact[] {
  const out: EndpointFact[] = [];
  const clean = src.replace(/#[^\n]*/g, (s) => ' '.repeat(s.length));
  for (const m of clean.matchAll(/\b(?:extend\s+)?type\s+(Query|Mutation|Subscription)\s*(?:@\w+\s*)*\{([^}]*)\}/g)) {
    const bodyAt = m.index! + m[0].indexOf('{') + 1;
    for (const f of m[2]!.matchAll(/^\s*(\w+)\s*[(:]/gm)) out.push({ kind: 'contract', role: 'provides', key: `graphql:${m[1]}.${f[1]}`, ...at(base + bodyAt + f.index!), meta: { via: 'GraphQL schema' } });
  }
  for (const m of clean.matchAll(/\b(query|mutation|subscription)\b\s*(\w+)?\s*(\([^)]*\))?\s*(?:@\w+\s*)*\{/g)) {
    const root = m[1] === 'query' ? 'Query' : m[1] === 'mutation' ? 'Mutation' : 'Subscription';
    let depth = 1, i = m.index! + m[0].length, tokStart = -1;
    for (; i < clean.length && depth > 0; i++) {
      const ch = clean[i]!;
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '(' ) { let d = 1; while (++i < clean.length && d) { if (clean[i] === '(') d++; else if (clean[i] === ')') d--; } i--; }
      else if (depth === 1 && /[A-Za-z_]/.test(ch) && tokStart < 0 && !/\w/.test(clean[i - 1] ?? '')) {
        const w = clean.slice(i).match(/^(\w+)\s*(:\s*(\w+))?/)!;
        const field = w[3] ?? w[1]!;
        if (!/^(on|fragment)$/.test(field) && clean[i - 1] !== '.' && clean[i - 3] !== '.') out.push({ kind: 'contract', role: 'consumes', key: `graphql:${root}.${field}`, ...at(base + i), meta: { via: `GraphQL ${m[1]}${m[2] ? ` ${m[2]}` : ''}` } });
        i += w[0].length - 1;
      }
    }
  }
  return out;
}
