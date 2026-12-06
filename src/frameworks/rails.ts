// Rails on top of the Ruby tree-sitter parse: model/controller/job/mailer flavors, controller actions
// (public methods above `private`), association type refs, and config/routes.rb expanded into route symbols
// (resources/resource with only/except and nesting, namespace/scope, verb routes, root).
import type Parser from 'web-tree-sitter';
import type { FileFacts, SymbolFact } from '../domain.ts';
import { joinPath, routeSymbol } from './routes.ts';

type Node = Parser.SyntaxNode;

const camel = (s: string) => s.split(/[_/]/).filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join('');
export const singular = (s: string) => s.replace(/ies$/, 'y').replace(/(ss|x|ch|sh)es$/, '$1').replace(/([^s])s$/, '$1');
const symText = (n: Node | null | undefined): string | null => {
  if (!n) return null;
  if (n.type === 'simple_symbol') return n.text.slice(1);
  if (n.type === 'string') return n.namedChildren.filter((c) => c.type === 'string_content').map((c) => c.text).join('');
  if (n.type === 'hash_key_symbol' || n.type === 'identifier' || n.type === 'constant') return n.text;
  return null;
};
const argsOf = (call: Node) => call.childForFieldName('arguments')?.namedChildren ?? [];
const pairsOf = (call: Node): Map<string, Node> => {
  const m = new Map<string, Node>();
  for (const a of argsOf(call)) {
    const pairs = a.type === 'pair' ? [a] : a.type === 'hash' ? a.namedChildren.filter((c) => c.type === 'pair') : [];
    for (const p of pairs) { const k = symText(p.childForFieldName('key'))?.replace(/:$/, ''); const v = p.childForFieldName('value'); if (k && v) m.set(k, v); }
  }
  return m;
};
const listOf = (n: Node | undefined): string[] => (!n ? [] : n.type === 'array' ? n.namedChildren.map(symText).filter((x): x is string => !!x) : [symText(n)].filter((x): x is string => !!x));

const KIND_BY_BASE: Array<[RegExp, string]> = [
  [/^(ApplicationRecord|ActiveRecord::Base)$/, 'model'],
  [/Controller$|^ActionController::(Base|API)$/, 'controller'],
  [/^(ApplicationJob|ActiveJob::Base)$/, 'job'],
  [/^(ApplicationMailer|ActionMailer::Base)$/, 'mailer'],
  [/^(ApplicationCable::Channel|ActionCable::Channel::Base)$/, 'channel'],
  [/^(ApplicationService)$/, 'service'],
];

export function railsPostProcess(path: string, root: Node, facts: FileFacts): void {
  // 1. class flavors and association refs
  const classNodes = new Map<string, Node>();
  const walk = (n: Node) => { if (n.type === 'class') { const nm = n.childForFieldName('name')?.text; if (nm) classNodes.set(nm, n); } for (const c of n.namedChildren) walk(c); };
  walk(root);
  for (const s of facts.symbols) {
    if (s.kind !== 'class') continue;
    const node = classNodes.get(s.className ?? '');
    const sup = node?.childForFieldName('superclass')?.namedChildren[0]?.text ?? '';
    const kind = KIND_BY_BASE.find(([re]) => re.test(sup))?.[1];
    if (sup && !s.bases.includes(sup)) s.bases.push(sup);
    if (kind) s.flavor = kind;
    if (!node) continue;
    for (const call of node.childForFieldName('body')?.namedChildren ?? []) {
      if (call.type !== 'call' || call.childForFieldName('receiver')) continue;
      const m = call.childForFieldName('method')?.text ?? '';
      if (!/^(has_many|has_one|belongs_to|has_and_belongs_to_many)$/.test(m)) continue;
      const name = symText(argsOf(call)[0]);
      const cls = symText(pairsOf(call).get('class_name')) ?? (name ? camel(m === 'has_many' || m === 'has_and_belongs_to_many' ? singular(name) : name) : null);
      if (cls && !s.typeRefs.includes(cls)) s.typeRefs.push(cls);
    }
    // 2. controller actions: public instance methods before the first bare `private`/`protected`
    if (kind === 'controller') {
      const body = node.childForFieldName('body')?.namedChildren ?? [];
      const cut = body.find((c) => c.type === 'identifier' && /^(private|protected)$/.test(c.text))?.startPosition.row ?? Infinity;
      for (const m of facts.symbols) if (m.kind === 'method' && m.className === s.className && m.flavor === 'method' && m.startLine - 1 < cut) m.flavor = 'action';
    }
  }
  // 3. routes
  if (/(^|\/)config\/routes(\.rb|\/.*\.rb)$/.test(path)) facts.symbols.push(...railsRoutes(root));
}

const REST: Array<[action: string, verb: string, suffix: string, member: boolean]> = [
  ['index', 'get', '', false], ['new', 'get', 'new', false], ['create', 'post', '', false],
  ['show', 'get', ':id', true], ['edit', 'get', ':id/edit', true], ['update', 'patch', ':id', true], ['destroy', 'delete', ':id', true],
];

interface Scope { path: string; module: string | null; resource: { name: string; singular: boolean; controller: string } | null; member: 'member' | 'collection' | null }

export function railsRoutes(root: Node): SymbolFact[] {
  const out: SymbolFact[] = [];
  const ctrlClass = (c: string) => c.split('/').map(camel).join('::') + 'Controller';
  const emit = (verb: string, path: string, controller: string, action: string, line: number) =>
    out.push(routeSymbol({ verb, path, handler: `${controller}#${action}`, controller: ctrlClass(controller), framework: 'rails', line }));
  const resPath = (s: Scope): string => {
    if (!s.resource) return s.path;
    if (s.member === 'collection' || s.resource.singular) return joinPath(s.path, s.resource.name);
    return joinPath(s.path, s.resource.name, ':id');
  };
  const nestedBase = (s: Scope): string => (s.resource ? (s.resource.singular ? joinPath(s.path, s.resource.name) : joinPath(s.path, s.resource.name, `:${singular(s.resource.name)}_id`)) : s.path);

  const visitBlock = (block: Node | null, scope: Scope) => {
    if (!block) return;
    const body = block.type === 'do_block' || block.type === 'block' ? block.namedChildren.find((c) => c.type === 'body_statement' || c.type === 'block_body') ?? block : block;
    for (const c of body.namedChildren) visitCall(c, scope);
  };

  const visitCall = (n: Node, scope: Scope) => {
    if (n.type !== 'call' && n.type !== 'identifier') { for (const c of n.namedChildren) if (c.type === 'call') visitCall(c, scope); return; }
    if (n.type === 'identifier') return;
    if (n.childForFieldName('receiver')) { // Rails.application.routes.draw do ... end
      if (n.childForFieldName('method')?.text === 'draw') visitBlock(n.childForFieldName('block'), scope);
      return;
    }
    const m = n.childForFieldName('method')?.text ?? '';
    const args = argsOf(n);
    const pairs = pairsOf(n);
    const block = n.childForFieldName('block');
    const line = n.startPosition.row + 1;
    const mod = (c: string) => (scope.module ? `${scope.module}/${c}` : c);
    if (m === 'resources' || m === 'resource') {
      const isSingular = m === 'resource';
      for (const a of args) {
        const name = symText(a);
        if (!name || a.type === 'pair' || a.type === 'hash') continue;
        const controller = mod(symText(pairs.get('controller')) ?? (isSingular ? name + 's' : name));
        const only = pairs.has('only') ? new Set(listOf(pairs.get('only'))) : null;
        const except = new Set(listOf(pairs.get('except')));
        const base = joinPath(nestedBase(scope), symText(pairs.get('path')) ?? name);
        for (const [action, verb, suffix, member] of REST) {
          if (isSingular && action === 'index') continue;
          if ((only && !only.has(action)) || except.has(action)) continue;
          const sfx = isSingular ? suffix.replace(/^:id\/?/, '') : suffix;
          emit(verb, joinPath(base, member && !isSingular ? sfx : sfx), controller, action, line);
        }
        visitBlock(block, { path: nestedBase(scope), module: scope.module, resource: { name, singular: isSingular, controller }, member: null });
      }
      return;
    }
    if (m === 'namespace') {
      const name = symText(args[0]);
      if (name) visitBlock(block, { ...scope, path: joinPath(nestedBase(scope), symText(pairs.get('path')) ?? name), module: mod(name), resource: null, member: null });
      return;
    }
    if (m === 'scope') {
      const p = symText(args[0]) ?? symText(pairs.get('path'));
      const module = symText(pairs.get('module'));
      visitBlock(block, { ...scope, path: joinPath(scope.path, p), module: module ? mod(module) : scope.module });
      return;
    }
    if (m === 'member' || m === 'collection') { visitBlock(block, { ...scope, member: m }); return; }
    if (m === 'concern' || m === 'constraints' || m === 'defaults' || m === 'controller' || m === 'authenticate' || m === 'authenticated') {
      const ctrl = m === 'controller' ? symText(args[0]) : null;
      visitBlock(block, ctrl ? { ...scope, resource: { name: '', singular: true, controller: mod(ctrl) } } : scope);
      return;
    }
    if (m === 'root') {
      const to = symText(pairs.get('to')) ?? symText(args[0]);
      const [c, a] = (to ?? '#').split('#');
      if (c) emit('get', scope.path, mod(c), a ?? 'index', line);
      return;
    }
    if (/^(get|post|put|patch|delete|match)$/.test(m)) {
      const first = args[0];
      let p0 = first && first.type !== 'pair' && first.type !== 'hash' ? symText(first) : null;
      let to = symText(pairs.get('to'));
      // get 'photos/search' => 'photos#search'  (a bare pair / hash whose key is the path)
      const arrow = first?.type === 'pair' ? first : first?.type === 'hash' ? first.namedChildren[0] : null;
      if (!p0 && arrow?.type === 'pair' && arrow.childForFieldName('key')?.type === 'string') { p0 = symText(arrow.childForFieldName('key')); to = to ?? symText(arrow.childForFieldName('value')); }
      const verbs = m === 'match' ? listOf(pairs.get('via')).filter((v) => v !== 'all') : [m];
      const action = symText(pairs.get('action')) ?? (to?.includes('#') ? to.split('#')[1]! : p0?.split('/').pop()?.replace(/^:/, '') ?? 'index');
      const controller = to?.includes('#') ? mod(to.split('#')[0]!) : symText(pairs.get('controller')) ? mod(symText(pairs.get('controller'))!) : scope.resource?.controller ?? 'unknown';
      const path = scope.resource && !scope.resource.name ? joinPath(scope.path, p0) : scope.resource ? joinPath(resPath(scope), p0) : joinPath(scope.path, p0 ?? '');
      for (const v of verbs.length ? verbs : ['get']) emit(v, path, controller, action, line);
      return;
    }
    if (m === 'mount') {
      const target = args[0]?.text ?? '?';
      const at = symText(pairs.get('at')) ?? (args[0]?.type === 'hash' ? symText(args[0].namedChildren[0]?.childForFieldName('value')) : null);
      out.push(routeSymbol({ verb: 'all', path: joinPath(scope.path, at ?? ''), handler: target, controller: null, framework: 'rails', line }));
    }
  };
  for (const c of root.namedChildren) visitCall(c, { path: '/', module: null, resource: null, member: null });
  return out;
}
