import fs from 'node:fs';
// Generic tree-sitter symbol extraction, driven by a per-language table.
// Adding a language = adding one LANGS entry (and a grammar).
// Two wasm runtimes are in play, chosen per language:
//  - 'modern': @vscode/tree-sitter-wasm (its own bundled runtime + current grammars) for Ruby, Python, C#, Java.
//    Ruby's grammar crashes the old runtime; the newer C#/Java/Python grammars know records, file-scoped
//    namespaces, match statements, etc.
//  - 'legacy': web-tree-sitter 0.20.8 + tree-sitter-wasms for everything else (Swift, Kotlin, Go, HTML...).
// Both expose the same node API (type, text, namedChildren, childForFieldName, positions), so the
// extractors below are runtime-agnostic.
import { createRequire } from 'node:module';
import path from 'node:path';
import Parser from 'web-tree-sitter';
import { emptyFacts, type FileFacts, type SymbolFact } from '../domain.ts';
import { cleanComment, codeOf, isDomainType, signatureOf, snippet } from './util.ts';

// NOTE: tree-sitter-wasms grammars crash V8's optimizing wasm tier on Node 24 ("out of memory: Zone").
// Run node with --liftoff-only (bin/rcb.ts re-execs itself with it). Setting it at runtime does not work.

type Node = Parser.SyntaxNode;

interface LangSpec {
  grammar: string;
  runtime?: 'modern' | 'legacy';
  /** node type -> flavor; 'auto' reads the leading keyword (Swift struct/class/enum/extension) */
  classes: Record<string, string>;
  functions: string[];
  members: string[];
  /** optional: class-ness predicate for generic node types (Go type_spec) */
  isClass?: (n: Node) => boolean;
  /** owner class of a top-level method (Go receivers, Lua a:b) */
  ownerOf?: (n: Node) => string | null;
  docstring?: (n: Node) => string | null;
  /** member names declared by a member node, when not a simple name (Ruby attr_accessor :a, :b) */
  memberNames?: (n: Node) => string[];
  /** ignore a function node (e.g. Ruby `private` calls are not functions, but some nodes need filtering) */
  skipFunction?: (n: Node) => boolean;
}

const NAME_TYPES = ['name', 'identifier', 'simple_identifier', 'type_identifier', 'field_identifier', 'property_identifier', 'constant', 'variable_name', 'user_type'];
const MEMBER_NAME_TYPES = ['simple_identifier', 'identifier', 'field_identifier', 'variable_name', 'property_identifier'];

const pyDocstring = (n: Node): string | null => {
  const body = n.childForFieldName('body');
  const first = body?.namedChildren[0];
  const str = first?.type === 'expression_statement' ? first.namedChildren[0] : null;
  return str?.type === 'string' ? cleanComment(str.text.replace(/^[rubf]*("""|'''|"|')|("""|'''|"|')$/g, '')) : null;
};

export const LANGS: Record<string, LangSpec> = {
  swift: { grammar: 'swift', classes: { class_declaration: 'auto', protocol_declaration: 'protocol' }, functions: ['function_declaration', 'protocol_function_declaration', 'init_declaration'], members: ['property_declaration', 'protocol_property_declaration'] },
  python: { grammar: 'python', runtime: 'modern', classes: { class_definition: 'class' }, functions: ['function_definition'], members: ['assignment'], docstring: pyDocstring },
  go: {
    grammar: 'go',
    classes: { type_spec: 'type' },
    isClass: (n) => ['struct_type', 'interface_type'].includes(n.childForFieldName('type')?.type ?? ''),
    functions: ['function_declaration', 'method_declaration'],
    members: ['field_declaration', 'method_spec'],
    ownerOf: (n) => (n.type === 'method_declaration' ? (n.childForFieldName('receiver')?.text.match(/\*?\s*(\w+)\s*\)$/)?.[1] ?? null) : null),
  },
  java: { grammar: 'java', runtime: 'modern', classes: { class_declaration: 'class', interface_declaration: 'interface', enum_declaration: 'enum', record_declaration: 'record' }, functions: ['method_declaration', 'constructor_declaration'], members: ['field_declaration'] },
  kotlin: { grammar: 'kotlin', classes: { class_declaration: 'class', object_declaration: 'object' }, functions: ['function_declaration'], members: ['property_declaration', 'class_parameter'] },
  c_sharp: { grammar: 'c-sharp', runtime: 'modern', classes: { class_declaration: 'class', interface_declaration: 'interface', struct_declaration: 'struct', record_declaration: 'record', record_struct_declaration: 'record', enum_declaration: 'enum' }, functions: ['method_declaration', 'constructor_declaration'], members: ['field_declaration', 'property_declaration'] },
  rust: { grammar: 'rust', classes: { struct_item: 'struct', enum_item: 'enum', trait_item: 'trait', impl_item: 'impl' }, functions: ['function_item', 'function_signature_item'], members: ['field_declaration'] },
  php: { grammar: 'php', classes: { class_declaration: 'class', interface_declaration: 'interface', trait_declaration: 'trait' }, functions: ['method_declaration', 'function_definition'], members: ['property_declaration'] },
  lua: {
    grammar: 'lua',
    classes: {},
    functions: ['function_declaration', 'function_definition_statement', 'local_function'],
    members: [],
    ownerOf: (n) => n.childForFieldName('name')?.text.match(/^([\w.]+)[.:]\w+$/)?.[1] ?? null,
  },
  kotlin_script: { grammar: 'kotlin', classes: {}, functions: ['function_declaration'], members: [] },
  ruby: {
    grammar: 'ruby', runtime: 'modern',
    classes: { class: 'class', module: 'module', singleton_class: 'singleton' },
    functions: ['method', 'singleton_method'],
    members: ['call'],
    memberNames: rubyMemberNames,
  },
};

const RUBY_ATTR = /^(attr_accessor|attr_reader|attr_writer|attribute|has_many|has_one|belongs_to|has_and_belongs_to_many|has_one_attached|has_many_attached|has_rich_text|field|enum|store_accessor|delegate)$/;
/** attr_accessor :a, :b / has_many :posts / attribute :name, :string -> names */
function rubyMemberNames(n: Node): string[] {
  const method = n.childForFieldName('method')?.text ?? '';
  if (!RUBY_ATTR.test(method) || n.childForFieldName('receiver')) return [];
  const args = n.childForFieldName('arguments');
  const syms = (args?.namedChildren ?? []).filter((a) => a.type === 'simple_symbol').map((a) => a.text.slice(1));
  if (method === 'attribute' || method === 'field' || method === 'enum') return syms.slice(0, 1);
  if (method === 'delegate') return [];
  return syms;
}

const require = createRequire(import.meta.url);
const WASM_DIR = path.join(path.dirname(require.resolve('tree-sitter-wasms/package.json')), 'out');
const MODERN_DIR = path.join(path.dirname(require.resolve('@vscode/tree-sitter-wasm/package.json')), 'wasm');

/** The slice of the parser API both runtimes share. */
interface AnyParser { parse(text: string): Parser.Tree; delete(): void }
interface ModernModule {
  Parser: { init(o: { locateFile: (f: string) => string }): Promise<void>; new (): AnyParser & { setLanguage(l: unknown): void } };
  Language: { load(p: string): Promise<unknown> };
}

let legacyReady: Promise<void> | null = null;
let modernReady: Promise<ModernModule> | null = null;
const parsers = new Map<string, AnyParser>();

const key = (grammar: string, runtime: 'modern' | 'legacy') => `${runtime}:${grammar}`;

export async function parserFor(grammar: string, runtime: 'modern' | 'legacy' = 'legacy'): Promise<Parser> {
  const k = key(grammar, runtime);
  let p = parsers.get(k);
  if (!p) {
    if (runtime === 'modern') {
      modernReady ??= (async () => {
        const m = require('@vscode/tree-sitter-wasm') as ModernModule;
        await m.Parser.init({ locateFile: (f) => path.join(MODERN_DIR, f) });
        return m;
      })();
      const m = await modernReady;
      const mp = new m.Parser();
      // Grammars missing from @vscode/tree-sitter-wasm (e.g. html) load from tree-sitter-wasms: the modern runtime
      // still reads their ABI, and avoids the legacy runtime's scanner crashes (e.g. on `row < Model` in Razor).
      const own = path.join(MODERN_DIR, `tree-sitter-${grammar}.wasm`);
      mp.setLanguage(await m.Language.load(fs.existsSync(own) ? own : path.join(WASM_DIR, `tree-sitter-${grammar}.wasm`)));
      p = mp;
    } else {
      legacyReady ??= Parser.init();
      await legacyReady;
      const lp = new Parser();
      lp.setLanguage(await Parser.Language.load(path.join(WASM_DIR, `tree-sitter-${grammar}.wasm`)));
      p = lp;
    }
    parsers.set(k, p);
  }
  return p as unknown as Parser;
}

/** A parse that throws leaves the wasm parser unusable; drop it so the next call gets a fresh one. */
export function resetParser(grammar: string, runtime: 'modern' | 'legacy' = 'legacy'): void {
  const k = key(grammar, runtime);
  const p = parsers.get(k);
  parsers.delete(k);
  try { p?.delete(); } catch { /* already broken */ }
}

/** Parse arbitrary text with a language's grammar (used by toolkit extractors, e.g. Ruby inside ERB tags). */
export async function parseWith(lang: string, text: string): Promise<Parser.Tree> {
  const spec = LANGS[lang];
  if (!spec) throw new Error(`no tree-sitter spec for ${lang}`);
  const p = await parserFor(spec.grammar, spec.runtime);
  try { return p.parse(text); } catch (e) { resetParser(spec.grammar, spec.runtime); throw e; }
}

function nameOf(n: Node): string | null {
  const f = n.childForFieldName('name');
  if (f) return f.text;
  for (const c of n.namedChildren) if (NAME_TYPES.includes(c.type)) return c.text;
  return null;
}

function precedingDoc(n: Node): string | null {
  const parts: string[] = [];
  let s = n.previousNamedSibling;
  let lastRow = n.startPosition.row;
  while (s && /comment/.test(s.type) && lastRow - s.endPosition.row <= 1) {
    parts.unshift(s.text);
    lastRow = s.startPosition.row;
    s = s.previousNamedSibling;
  }
  return parts.length ? cleanComment(parts.join('\n')) : null;
}

function memberName(n: Node, lang: string): string | null {
  if (lang === 'python') {
    const left = n.childForFieldName('left');
    if (!left) return null;
    if (left.type === 'identifier') return left.text;
    const m = left.text.match(/^self\.(\w+)$/);
    return m ? m[1]! : null;
  }
  const f = n.childForFieldName('name');
  if (f && MEMBER_NAME_TYPES.includes(f.type)) return f.text;
  const queue: Node[] = [...n.namedChildren];
  while (queue.length) {
    const c = queue.shift()!;
    if (c.type === 'modifiers' || c.type === 'attribute' || /type/.test(c.type)) continue;
    if (MEMBER_NAME_TYPES.includes(c.type)) return c.text;
    queue.push(...c.namedChildren);
  }
  return null;
}

function typeRefs(n: Node): string[] {
  const out = new Set<string>();
  const walk = (x: Node) => {
    if (x.type === 'type_identifier' || (x.type === 'identifier' && x.parent?.type?.includes('type'))) {
      if (isDomainType(x.text)) out.add(x.text);
    }
    for (const c of x.namedChildren) walk(c);
  };
  walk(n);
  return [...out];
}

function basesOf(n: Node): string[] {
  const out: string[] = [];
  for (const c of n.namedChildren) {
    if (/inheritance_specifier|superclass|super_interfaces|base_list|delegation_specifier|argument_list|type_parameters_clause/.test(c.type)) {
      for (const m of c.text.matchAll(/[A-Z][\w]*/g)) if (!out.includes(m[0])) out.push(m[0]);
    }
  }
  return out;
}

export interface TsTree { tree: Parser.Tree; lang: string }

export async function parseTree(lang: string, text: string): Promise<TsTree> {
  const spec = LANGS[lang];
  if (!spec) throw new Error(`no tree-sitter spec for ${lang}`);
  const p = await parserFor(spec.grammar, spec.runtime);
  try { return { tree: p.parse(text), lang }; } catch (e) { resetParser(spec.grammar, spec.runtime); throw e; }
}

export function extractSymbols(t: TsTree): FileFacts {
  const spec = LANGS[t.lang]!;
  const facts = emptyFacts(t.lang);
  const root = t.tree.rootNode;
  const firstComment = root.namedChildren.find((c) => /comment/.test(c.type));
  if (firstComment && firstComment.startPosition.row < 3) facts.doc = cleanComment(firstComment.text);

  const visit = (n: Node, owner: { name: string; fact: SymbolFact } | null) => {
    const classFlavor = spec.classes[n.type];
    if (classFlavor && (!spec.isClass || spec.isClass(n))) {
      const name = nameOf(n);
      if (name) {
        const flavor = classFlavor === 'auto' ? (n.children.find((c) => ['class', 'struct', 'enum', 'extension', 'actor'].includes(c.type))?.type ?? 'class') : classFlavor;
        const memberNodes: Node[] = [];
        const collect = (x: Node, depth: number) => {
          for (const c of x.namedChildren) {
            if (spec.members.includes(c.type)) memberNodes.push(c);
            else if (!spec.functions.includes(c.type) && !spec.classes[c.type] && depth < 3) collect(c, depth + 1);
            else if (t.lang === 'python' && c.type === 'function_definition' && nameOf(c) === '__init__') collect(c, depth + 1);
          }
        };
        collect(n, 0);
        const members = [...new Set(memberNodes.flatMap((m) => (spec.memberNames ? spec.memberNames(m) : [memberName(m, t.lang)])).filter((x): x is string => !!x && x !== 'body'))];
        const fact: SymbolFact = {
          kind: 'class', className: name, name: null, flavor,
          signature: signatureOf(n.text), startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1,
          doc: spec.docstring?.(n) ?? precedingDoc(n) ?? precedingDoc(n.parent && spec.classes[n.type] === 'type' ? n.parent : n),
          ...codeOf(n.text), members, typeRefs: [...new Set([...memberNodes.flatMap(typeRefs), ...basesOf(n)])], bases: basesOf(n),
        };
        facts.symbols.push(fact);
        for (const c of n.namedChildren) visit(c, { name, fact });
        return;
      }
    }
    if (spec.functions.includes(n.type) && !spec.skipFunction?.(n)) {
      let name = nameOf(n);
      const ownerName = owner?.name ?? spec.ownerOf?.(n) ?? null;
      if (name && t.lang === 'lua') name = name.replace(/^[\w.]+[.:]/, '');
      if (n.type === 'init_declaration' || n.type === 'constructor_declaration') name = name ?? 'init';
      if (name) {
        facts.symbols.push({
          kind: ownerName ? 'method' : 'function', className: ownerName, name, flavor: n.type.replace(/_(declaration|definition|item|statement)$/, ''),
          signature: signatureOf(n.text), startLine: n.startPosition.row + 1, endLine: n.endPosition.row + 1,
          doc: spec.docstring?.(n) ?? precedingDoc(n), ...codeOf(n.text), members: [], typeRefs: typeRefs(n.childForFieldName('parameters') ?? n).slice(0, 10), bases: [],
        });
      }
      return; // nested functions are implementation detail
    }
    for (const c of n.namedChildren) visit(c, owner);
  };
  visit(root, null);
  return facts;
}
