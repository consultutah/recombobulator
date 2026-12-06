// The extractor registry. Two tables:
//   LANGUAGES: file → language → handler (symbols; markup/XML handlers also produce screens directly).
//   TOOLKITS:  per-language extractors that read the SAME parse tree and add screens, fields, rules,
//              code toggles and server routes (Rails, SwiftUI, Tkinter, PyQt, Streamlit, Django forms,
//              Swing, WinForms, Spring, ASP.NET, Flask/FastAPI/Django urls).
// Adding a language = an EXT_LANG entry + handler; adding a toolkit = one TOOLKITS row.
import type Parser from 'web-tree-sitter';
import { emptyFacts, type FileFacts, type Platform } from '../domain.ts';
import { railsPostProcess } from '../frameworks/rails.ts';
import { aspnetRoutes, pythonRoutes, springRoutes } from '../frameworks/server-routes.ts';
import { codeBuiltScreens, codeToggles, pythonFormScreens, streamlitScreen } from '../screens/code-ui.ts';
import { erbFormFields } from '../screens/erb.ts';
import { indentToErb } from '../screens/indent-templates.ts';
import { domToggles } from '../screens/html.ts';
import { extractMarkupScreen, type MarkupOptions } from '../screens/markup.ts';
import type { Dialect } from '../screens/regions.ts';
import { extractSwiftUIScreens } from '../screens/swiftui.ts';
import { extractAndroidLayoutScreen, extractFxmlScreen, extractQtUiScreen, extractXamlScreen } from '../screens/xml.ts';
import { extractSymbols, parseTree, parseWith } from './treesitter.ts';
import { extractTs } from './typescript.ts';
import { cleanComment, signatureOf, snippet } from './util.ts';
import type { SymbolFact } from '../domain.ts';

type Handler = (path: string, text: string, ctx: RepoContext) => Promise<FileFacts>;
export interface RepoContext { platformHint: Platform }

// ---------------------------------------------------------------- languages

const EXT_LANG: Record<string, string> = {
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'tsx', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  swift: 'swift', py: 'python', pyw: 'python', go: 'go', java: 'java', kt: 'kotlin', kts: 'kotlin', cs: 'c_sharp', rs: 'rust', php: 'php', lua: 'lua', luau: 'lua',
  rb: 'ruby', rake: 'ruby', gemspec: 'ruby', ru: 'ruby',
  html: 'html', htm: 'html', jinja: 'html', jinja2: 'html', j2: 'html', njk: 'html', hbs: 'html', handlebars: 'html', mustache: 'html', liquid: 'html',
  vue: 'vue', svelte: 'svelte', erb: 'erb', rhtml: 'erb', razor: 'razor', cshtml: 'razor', vbhtml: 'razor', jsp: 'jsp', jspx: 'jsp', tag: 'jsp', jspf: 'jsp',
  xaml: 'xaml', axaml: 'xaml', fxml: 'fxml', ui: 'qtui',
  gd: 'gdscript', sql: 'sql',
  proto: 'proto', graphql: 'graphql', gql: 'graphql', graphqls: 'graphql', prisma: 'prisma', csproj: 'xml', fsproj: 'xml', vbproj: 'xml', gradle: 'gradle',
  md: 'markdown', mdx: 'markdown', json: 'json', yml: 'yaml', yaml: 'yaml', toml: 'toml', css: 'css', scss: 'scss', sh: 'shell', plist: 'plist', xml: 'xml', haml: 'haml', slim: 'slim',
};
/** Languages that only get a file row (no symbols). HAML/Slim are listed so they're visible, not parsed. */
const FILE_ONLY = new Set(['markdown', 'json', 'yaml', 'toml', 'css', 'scss', 'shell', 'plist', 'xml', 'proto', 'graphql', 'prisma', 'gradle', 'gomod', 'gitmodules', 'dotenv', 'requirements']);

export function languageOf(path: string): string | null {
  if (/(^|\/)res\/layout[\w-]*\/[^/]+\.xml$/.test(path)) return 'android_layout';
  if (/(^|\/)(Gemfile|Rakefile|Guardfile|Capfile)$/.test(path)) return 'ruby';
  // Files that only matter for cross-repo links (manifests, env templates): file rows, link endpoints, no symbols.
  if (/(^|\/)go\.mod$/.test(path)) return 'gomod';
  if (/(^|\/)\.gitmodules$/.test(path)) return 'gitmodules';
  if (/(^|\/)\.env(\.[\w-]+)?$/.test(path)) return 'dotenv';
  if (/(^|\/)(requirements[\w.-]*|constraints)\.txt$|(^|\/)requirements\/[\w.-]+\.txt$/.test(path)) return 'requirements';
  if (/(^|\/)(Pipfile|setup\.cfg)$/.test(path)) return 'toml';
  const ext = path.split('.').pop()!.toLowerCase();
  return EXT_LANG[ext] ?? null;
}
export const isParsed = (lang: string) => !FILE_ONLY.has(lang);

const ts: Handler = async (path, text) => {
  const f = extractTs(path, text, languageOf(path)!);
  f.domToggles = domToggles(text);
  return f;
};

const treesitter: Handler = async (path, text, ctx) => {
  const lang = languageOf(path)!;
  const t = await parseTree(lang, text);
  try {
    const facts = extractSymbols(t);
    const unit: ParseUnit = { path, text, lang, ctx, facts, root: t.tree.rootNode };
    for (const k of TOOLKITS) if (k.langs.includes(lang) && k.applies(unit)) k.run(unit);
    return facts;
  } finally { t.tree.delete(); }
};

/** Replace a span with spaces (newlines kept) so offsets and line numbers stay put. */
const blank = (s: string) => s.replace(/[^\n]/g, ' ');

async function markup(path: string, html: string, ctx: RepoContext, o: Omit<MarkupOptions, 'platform'> & { platform?: Platform; language: string }): Promise<FileFacts> {
  const f = emptyFacts(o.language);
  const { screen, inlineScripts } = await extractMarkupScreen(path, html, { ...o, platform: o.platform ?? ctx.platformHint });
  if (screen) f.screens.push(screen);
  for (const s of inlineScripts) {
    const js = extractTs(path, s.text, 'javascript');
    for (const sym of js.symbols) f.symbols.push({ ...sym, startLine: sym.startLine + s.line - 1, endLine: sym.endLine + s.line - 1 });
    f.domToggles.push(...domToggles(s.text));
  }
  f.doc = html.match(/<meta\s+name=["']description["']\s+content=["']([^"']+)/i)?.[1] ?? null;
  return f;
}

function htmlDialect(path: string, text: string): { dialect: Dialect; framework: string } {
  if (/\bth:(if|unless|field|text|each|object|href)\b|xmlns:th=/.test(text)) return { dialect: 'thymeleaf', framework: 'thymeleaf' };
  if (/\.component\.html$/.test(path) || /\*ngIf|\[\(ngModel\)\]|formControlName|@if\s*\(|\(click\)=/.test(text)) return { dialect: 'angular', framework: 'angular' };
  if (/\{%\s*(extends|block|load|csrf_token|url)\b/.test(text)) return { dialect: 'jinja', framework: /\{%\s*(load|csrf_token|url\s+['"])/.test(text) ? 'django-template' : 'jinja' };
  if (/\{%-?\s*(if|for)\b|\{\{\s*[\w.]+\s*\|/.test(text)) return { dialect: 'jinja', framework: /\.liquid$|(^|\/)_(layouts|includes)\//.test(path) ? 'liquid' : 'jinja' };
  if (/\{\{#(if|each|unless)\b/.test(text)) return { dialect: 'jinja', framework: 'handlebars' };
  return { dialect: 'html', framework: 'html' };
}

const html: Handler = (path, text, ctx) => markup(path, text, ctx, { language: 'html', ...htmlDialect(path, text) });

/** Template part of an SFC (blank out <script>/<style> so offsets stay), plus its scripts as TS symbols. */
async function sfc(path: string, text: string, ctx: RepoContext, language: string, framework: string, dialect: Dialect): Promise<FileFacts> {
  const template = text.replace(/<(script|style)\b[\s\S]*?<\/\1>/g, blank);
  const f = await markup(path, template, ctx, { language, framework, dialect, screenKind: 'component', name: path.split('/').pop()!.replace(/\.\w+$/, ''), route: svelteRoute(path) });
  for (const sm of text.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
    const sLine = text.slice(0, sm.index!).split('\n').length;
    const js = extractTs(path, sm[2]!, /lang=["']ts/.test(sm[1]!) ? 'typescript' : 'javascript');
    for (const sym of js.symbols) f.symbols.push({ ...sym, startLine: sym.startLine + sLine - 1, endLine: sym.endLine + sLine - 1 });
  }
  return f;
}
const svelteRoute = (path: string) => { const m = path.match(/(?:^|\/)src\/routes(\/.*)?\/\+page\.svelte$/); return m ? (m[1] ?? '/').replace(/\/\(([^)]+)\)/g, '') || '/' : null; };
const vue: Handler = (path, text, ctx) => sfc(path, text, ctx, 'vue', 'vue', 'vue');
const svelte: Handler = (path, text, ctx) => sfc(path, text, ctx, 'svelte', 'svelte', 'svelte');

const erb: Handler = (path, text, ctx) => markup(path, text, ctx, {
  language: 'erb', framework: 'rails-erb', dialect: 'erb',
  name: path.replace(/^.*app\/views\//, '').replace(/\.html\.erb$|\.erb$/, ''),
  extraFields: (h) => erbFormFields(text, h),
});

/** Slim and HAML: translated line-for-line to ERB, then the ERB extractor runs on that. */
const indentTemplate = (language: 'slim' | 'haml'): Handler => (path, text, ctx) => {
  const erbText = indentToErb(text, language === 'haml');
  return markup(path, erbText, ctx, {
    language, framework: `rails-${language}`, dialect: 'erb',
    name: path.replace(/^.*app\/views\//, '').replace(new RegExp(`(\\.html)?\\.${language}$`), ''),
    extraFields: (h) => erbFormFields(erbText, h),
  });
};
const slim = indentTemplate('slim');
const haml = indentTemplate('haml');

/** Razor: @code / @functions blocks are C#; the rest is markup with @if blocks. */
const razor: Handler = async (path, text, ctx) => {
  let markupText = text;
  const symbols: SymbolFact[] = [];
  const comp = path.split('/').pop()!.replace(/\.\w+$/, '');
  for (const m of text.matchAll(/@(code|functions)\s*\{/g)) {
    const open = m.index! + m[0].length - 1;
    let depth = 0, end = -1;
    for (let i = open; i < text.length; i++) { if (text[i] === '{') depth++; else if (text[i] === '}' && --depth === 0) { end = i + 1; break; } }
    if (end < 0) continue;
    const body = text.slice(open + 1, end - 1);
    const line0 = text.slice(0, open).split('\n').length;
    const t = await parseTree('c_sharp', `class ${comp} {\n${body}\n}`);
    try {
      for (const s of extractSymbols(t).symbols) if (s.kind !== 'class') symbols.push({ ...s, startLine: s.startLine + line0 - 2, endLine: s.endLine + line0 - 2 });
    } finally { t.tree.delete(); }
    markupText = markupText.slice(0, m.index!) + blank(text.slice(m.index!, end)) + markupText.slice(end);
  }
  const isBlazor = path.endsWith('.razor');
  const route = text.match(/^@page\s+"([^"]*)"/m)?.[1] ?? null;
  const framework = isBlazor ? 'blazor' : /(^|\/)Pages\//.test(path) ? 'razor-pages' : 'aspnet-mvc';
  const f = await markup(path, markupText, ctx, { language: 'razor', framework, dialect: 'razor', screenKind: isBlazor && !route ? 'component' : 'page', name: comp, route });
  f.symbols.push(...symbols);
  return f;
};

const jsp: Handler = (path, text, ctx) => markup(path, text, ctx, { language: 'jsp', framework: 'jsp', dialect: 'jsp', route: null });

const xmlScreen = (language: string, fn: (path: string, text: string) => import('../domain.ts').ScreenFact | null): Handler => async (path, text) => {
  const f = emptyFacts(language);
  const s = fn(path, text);
  if (s) f.screens.push(s);
  return f;
};

/** Line-regex extraction, kept ONLY for GDScript (no grammar available; not one of the supported app languages). */
function regexSymbols(lang: string, text: string, classRe: RegExp, fnRe: RegExp, memberRe: RegExp): FileFacts {
  const f = emptyFacts(lang);
  const lines = text.split('\n');
  let cls: SymbolFact | null = null;
  let clsIndent = -1;
  let clsFileLevel = false;
  const docAbove = (i: number) => { const out: string[] = []; for (let j = i - 1; j >= 0 && /^\s*#/.test(lines[j]!); j--) out.unshift(lines[j]!); return out.length ? cleanComment(out.join('\n')) : null; };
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

const gdscript: Handler = async (path, text) => {
  const f = regexSymbols('gdscript', text, /^class_name\s+(\w+)(?:\s+extends\s+(\w+))?|^class\s+(\w+)/, /^\s*(?:static\s+)?func\s+(\w+)/, /^(?:@export\s+)?var\s+(\w+)/);
  if (!/^class_name\s/m.test(text)) {
    const name = path.split('/').pop()!.replace(/\.gd$/, '');
    const members = [...text.matchAll(/^(?:@\w+\s+)*var\s+(\w+)/gm)].map((m) => m[1]!);
    f.symbols.unshift({ kind: 'class', className: name, name: null, flavor: 'script', signature: text.match(/^extends\s+\w+/m)?.[0] ?? name, startLine: 1, endLine: text.split('\n').length, doc: null, code: snippet(text), members, typeRefs: [], bases: [] });
    for (const s of f.symbols) if (s.kind === 'function') { s.kind = 'method'; s.className = name; }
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
  swift: treesitter, python: treesitter, go: treesitter, java: treesitter, kotlin: treesitter, c_sharp: treesitter, rust: treesitter, php: treesitter, lua: treesitter, ruby: treesitter,
  html, vue, svelte, erb, slim, haml, razor, jsp,
  xaml: xmlScreen('xaml', extractXamlScreen), fxml: xmlScreen('fxml', extractFxmlScreen), qtui: xmlScreen('qtui', extractQtUiScreen), android_layout: xmlScreen('android_layout', extractAndroidLayoutScreen),
  gdscript, sql,
};

// ---------------------------------------------------------------- toolkits

export interface ParseUnit { path: string; text: string; lang: string; ctx: RepoContext; facts: FileFacts; root: Parser.SyntaxNode }
export interface Toolkit { id: string; langs: readonly string[]; applies(u: ParseUnit): boolean; run(u: ParseUnit): void }

export const TOOLKITS: Toolkit[] = [
  { id: 'swiftui', langs: ['swift'], applies: (u) => /\bimport\s+SwiftUI\b/.test(u.text), run: (u) => { u.facts.screens.push(...extractSwiftUIScreens({ tree: { rootNode: u.root } as Parser.Tree, lang: 'swift' })); } },
  { id: 'rails', langs: ['ruby'], applies: () => true, run: (u) => railsPostProcess(u.path, u.root, u.facts) },
  { id: 'code-ui', langs: ['python', 'java', 'c_sharp'], applies: () => true, run: (u) => { u.facts.screens.push(...codeBuiltScreens(u.root, u.lang as 'python', u.path, u.text)); u.facts.domToggles.push(...codeToggles(u.root, u.lang as 'python')); } },
  { id: 'streamlit', langs: ['python'], applies: (u) => /streamlit/.test(u.text), run: (u) => { const s = streamlitScreen(u.root, u.path, u.text); if (s) u.facts.screens.push(s); } },
  { id: 'python-forms', langs: ['python'], applies: (u) => /\b(forms|wtforms|flask_wtf)\b/.test(u.text), run: (u) => { u.facts.screens.push(...pythonFormScreens(u.root, u.text)); } },
  { id: 'python-routes', langs: ['python'], applies: (u) => /flask|fastapi|django/i.test(u.text), run: (u) => { u.facts.symbols.push(...pythonRoutes(u.root, u.path, u.text)); } },
  { id: 'spring', langs: ['java'], applies: (u) => /@(Rest)?Controller\b/.test(u.text), run: (u) => { u.facts.symbols.push(...springRoutes(u.root)); } },
  { id: 'aspnet', langs: ['c_sharp'], applies: (u) => /Controller|\.Map(Get|Post|Put|Delete)/.test(u.text), run: (u) => { u.facts.symbols.push(...aspnetRoutes(u.root, u.text)); } },
];

export async function parseFile(path: string, text: string, ctx: RepoContext): Promise<FileFacts> {
  const lang = languageOf(path);
  if (!lang) throw new Error(`unsupported: ${path}`);
  return (HANDLERS[lang] ?? fileOnly)(path, text, ctx);
}

export { parseWith };
