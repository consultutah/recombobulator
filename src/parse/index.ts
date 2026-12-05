// File -> FileFacts dispatcher. One table decides language, parser, and screen extractor per extension.
import { emptyFacts, type FileFacts, type Platform, type SymbolFact } from '../domain.ts';
import { domToggles, extractHtmlScreens } from '../screens/html.ts';
import { extractSwiftUIScreens } from '../screens/swiftui.ts';
import { extractSymbols, parseTree } from './treesitter.ts';
import { extractTs } from './typescript.ts';
import { cleanComment, signatureOf, snippet } from './util.ts';

type Handler = (path: string, text: string, ctx: RepoContext) => Promise<FileFacts>;
export interface RepoContext { platformHint: Platform }

const EXT_LANG: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  swift: 'swift', py: 'python', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin', cs: 'c_sharp', rs: 'rust', php: 'php', lua: 'lua', luau: 'lua',
  html: 'html', htm: 'html', vue: 'vue', rb: 'ruby', gd: 'gdscript', sql: 'sql',
  md: 'markdown', mdx: 'markdown', json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', css: 'css', scss: 'scss', sh: 'shell', plist: 'plist', xml: 'xml', liquid: 'liquid',
};
/** Languages that only get a file row (no symbols). */
const FILE_ONLY = new Set(['markdown', 'json', 'yaml', 'toml', 'css', 'scss', 'shell', 'plist', 'xml', 'liquid']);

const SKIP_DIR = /(^|\/)(node_modules|vendor|dist|build|out|Pods|Carthage|\.build|DerivedData|third_party|bower_components|\.next|\.nuxt|coverage|\.git|\.godot|\.import|xcuserdata|\.swiftpm|Assets\.xcassets|_site|\.cache|__pycache__|\.venv|venv|site-packages)\//;
const SKIP_FILE = /((^|\/)assets\/[^/]*-[\w-]{8,}\.(js|css|mjs)|\.bundle\.js|\.chunk\.(js|css)|\.min\.(js|css)|\.map|\.lock|-lock\.json|\.d\.ts|\.pbxproj|\.xcscheme|\.storyboard|\.xib|Contents\.json|package-lock\.json|\.snap)$/;

export function languageOf(path: string): string | null {
  if (SKIP_DIR.test(path) || SKIP_FILE.test(path)) return null;
  const ext = path.split('.').pop()!.toLowerCase();
  return EXT_LANG[ext] ?? null;
}
export const isParsed = (lang: string) => !FILE_ONLY.has(lang);

/** Generated/minified code (bundles, vendored builds) is noise: few, very long lines. */
export function looksMinified(text: string): boolean {
  if (text.length < 4000) return false;
  const lines = text.split('\n');
  return text.length / lines.length > 300 || lines.some((l) => l.length > 5000);
}

const ts: Handler = async (path, text, _ctx) => {
  const lang = languageOf(path)!;
  const f = extractTs(path, text, lang);
  f.domToggles = domToggles(text);
  return f;
};

const treesitter: Handler = async (path, text) => {
  const lang = languageOf(path)!;
  const tree = await parseTree(lang, text);
  const f = extractSymbols(tree);
  if (lang === 'swift' && /\bimport\s+SwiftUI\b/.test(text)) f.screens = extractSwiftUIScreens(tree);
  tree.tree.delete();
  return f;
};

async function htmlLike(path: string, html: string, framework: string, ctx: RepoContext, offsetLine = 0): Promise<FileFacts> {
  const f = emptyFacts('html');
  const { screen, inlineScripts } = await extractHtmlScreens(path, html, framework, ctx.platformHint, offsetLine);
  if (screen) f.screens.push(screen);
  for (const s of inlineScripts) {
    const js = extractTs(path, s.text, 'javascript');
    for (const sym of js.symbols) f.symbols.push({ ...sym, startLine: sym.startLine + s.line - 1, endLine: sym.endLine + s.line - 1 });
    f.domToggles.push(...domToggles(s.text));
  }
  const m = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)/i);
  f.doc = m?.[1] ?? null;
  return f;
}

const html: Handler = (path, text, ctx) => htmlLike(path, text, 'html', ctx);

const vue: Handler = async (path, text, ctx) => {
  const tm = text.match(/<template[^>]*>([\s\S]*)<\/template>/);
  const tLine = tm ? text.slice(0, tm.index!).split('\n').length - 1 : 0;
  const f = tm ? await htmlLike(path, tm[1]!, 'vue', ctx, tLine) : emptyFacts('vue');
  f.language = 'vue';
  if (f.screens[0]) f.screens[0].name = path.split('/').pop()!.replace(/\.vue$/, '');
  const sm = text.match(/<script[^>]*>([\s\S]*?)<\/script>/);
  if (sm) {
    const sLine = text.slice(0, sm.index!).split('\n').length;
    const js = extractTs(path, sm[1]!, /lang=["']ts/.test(sm[0]) ? 'typescript' : 'javascript');
    for (const sym of js.symbols) f.symbols.push({ ...sym, startLine: sym.startLine + sLine - 1, endLine: sym.endLine + sLine - 1 });
  }
  return f;
};

/** Line-regex extraction for languages without a stable grammar here (Ruby, GDScript). */
function regexSymbols(lang: string, text: string, classRe: RegExp, fnRe: RegExp, memberRe: RegExp): FileFacts {
  const f = emptyFacts(lang);
  const lines = text.split('\n');
  let cls: SymbolFact | null = null;
  let clsIndent = -1;
  let clsFileLevel = false; // GDScript `class_name X` declares the file's own class: top-level funcs belong to it
  const docAbove = (i: number) => {
    const out: string[] = [];
    for (let j = i - 1; j >= 0 && /^\s*#/.test(lines[j]!); j--) out.unshift(lines[j]!);
    return out.length ? cleanComment(out.join('\n')) : null;
  };
  lines.forEach((l, i) => {
    const c = l.match(classRe);
    if (c) {
      clsIndent = l.search(/\S/);
      clsFileLevel = /^class_name\b/.test(l);
      cls = { kind: 'class', className: (c[1] ?? c[3])!, name: null, flavor: 'class', signature: l.trim(), startLine: i + 1, endLine: i + 1, doc: docAbove(i), code: snippet(lines.slice(i, i + 40).join('\n')), members: [], typeRefs: [], bases: c[2] ? [c[2]] : [] };
      f.symbols.push(cls);
      return;
    }
    const m = l.match(memberRe);
    if (m && cls && !cls.members.includes(m[1]!)) cls.members.push(m[1]!);
    const fn = l.match(fnRe);
    if (fn) {
      const body = [l];
      const indent = l.search(/\S/);
      for (let j = i + 1; j < lines.length && (lines[j]!.trim() === '' || lines[j]!.search(/\S/) > indent); j++) body.push(lines[j]!);
      const owner: SymbolFact | null = cls && (clsFileLevel || indent > clsIndent) ? cls : null;
      f.symbols.push({ kind: owner ? 'method' : 'function', className: owner ? (owner as SymbolFact).className : null, name: fn[1]!, flavor: 'def', signature: signatureOf(l), startLine: i + 1, endLine: i + body.length, doc: docAbove(i), code: snippet(body.join('\n')), members: [], typeRefs: [], bases: [] });
    }
  });
  return f;
}

const ruby: Handler = async (_p, text) => regexSymbols('ruby', text, /^\s*(?:class|module)\s+([A-Z][\w:]*)(?:\s*<\s*([\w:]+))?/, /^\s*def\s+(?:self\.)?([\w?!=]+)/, /^\s*attr_(?:accessor|reader|writer)\s+:(\w+)/);
const gdscript: Handler = async (path, text) => {
  const f = regexSymbols('gdscript', text, /^class_name\s+(\w+)(?:\s+extends\s+(\w+))?|^class\s+(\w+)/, /^\s*(?:static\s+)?func\s+(\w+)/, /^(?:@export\s+)?var\s+(\w+)/);
  if (!/^class_name\s/m.test(text)) {
    const name = path.split('/').pop()!.replace(/\.gd$/, '');
    const members = [...text.matchAll(/^(?:@\w+\s+)*var\s+(\w+)/gm)].map((m) => m[1]!);
    f.symbols.unshift({ kind: 'class', className: name, name: null, flavor: 'script', signature: text.match(/^extends\s+\w+/m)?.[0] ?? name, startLine: 1, endLine: text.split('\n').length, doc: null, code: snippet(text), members, typeRefs: [], bases: [] });
    for (const s of f.symbols) if (s.kind === 'function') { s.kind = 'method'; s.className = name; }
    // inner `class X:` blocks keep their own methods
  }
  return f;
};

/** CREATE TABLE statements become class-like rows (flavor 'table') with their columns as members. */
const sql: Handler = async (_p, text) => {
  const f = emptyFacts('sql');
  for (const m of text.matchAll(/create\s+table\s+(?:if\s+not\s+exists\s+)?[`"\[]?(\w+)[`"\]]?\s*\(([\s\S]*?)\)\s*;/gi)) {
    const startLine = text.slice(0, m.index!).split('\n').length;
    const cols = m[2]!.split(/,\s*\n|,(?![^(]*\))/).map((c) => c.trim().match(/^[`"\[]?(\w+)/)?.[1]).filter((c): c is string => !!c && !/^(primary|foreign|unique|constraint|check|key|index)$/i.test(c));
    f.symbols.push({ kind: 'class', className: m[1]!, name: null, flavor: 'table', signature: `CREATE TABLE ${m[1]}`, startLine, endLine: startLine + m[0].split('\n').length - 1, doc: null, code: snippet(m[0]), members: cols, typeRefs: [], bases: [] });
  }
  return f;
};

const fileOnly: Handler = async (path, text) => {
  const f = emptyFacts(languageOf(path)!);
  if (f.language === 'markdown') f.doc = text.split('\n').find((l) => l.trim() && !/^(#|!\[|\[!|<|---|```)/.test(l.trim()))?.trim().slice(0, 300) ?? null;
  return f;
};

const HANDLERS: Record<string, Handler> = {
  typescript: ts, tsx: ts, javascript: ts, jsx: ts,
  swift: treesitter, python: treesitter, go: treesitter, java: treesitter, kotlin: treesitter, c_sharp: treesitter, rust: treesitter, php: treesitter, lua: treesitter,
  html, vue, ruby, gdscript, sql,
};

export async function parseFile(path: string, text: string, ctx: RepoContext): Promise<FileFacts> {
  const lang = languageOf(path);
  if (!lang) throw new Error(`unsupported: ${path}`);
  return (HANDLERS[lang] ?? fileOnly)(path, text, ctx);
}
