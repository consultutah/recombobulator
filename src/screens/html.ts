// HTML (and Vue/Angular/Alpine/Knockout/Jinja/Liquid templates): each document is a screen,
// form controls are fields, and attribute-level rules (v-if, x-show, ng-disabled, hidden, ...)
// on the element or any ancestor become conditions. Script-side toggles are in domToggles().
import type Parser from 'web-tree-sitter';
import type { ConditionEffect, ConditionFact, DomToggle, FieldFact, Platform, ScreenFact } from '../domain.ts';
import { parserFor, resetParser } from '../parse/treesitter.ts';
import { cond, negate } from '../parse/util.ts';

type Node = Parser.SyntaxNode;
const CONTROLS = new Set(['input', 'select', 'textarea', 'button']);

/** attribute name -> effect, with whether the value is an expression (true) or a literal flag (false). */
const ATTR_RULES: Array<[RegExp, ConditionEffect, 'expr' | 'flag' | 'negate']> = [
  [/^(v-if|v-else-if|v-show|x-show|x-if|ng-if|\*ngIf|ng-show|\[hidden\]-not|data-show-if|:visible)$/, 'shown', 'expr'],
  [/^(ng-hide|\[hidden\]|:hidden|v-bind:hidden|x-bind:hidden|data-hide-if)$/, 'hidden', 'expr'],
  [/^(:disabled|v-bind:disabled|x-bind:disabled|ng-disabled|\[disabled\]|data-disable-if)$/, 'disabled', 'expr'],
  [/^(:required|v-bind:required|ng-required|\[required\])$/, 'required', 'expr'],
  [/^(:readonly|v-bind:readonly|ng-readonly|\[readonly\])$/, 'readonly', 'expr'],
  [/^hidden$/, 'hidden', 'flag'],
  [/^disabled$/, 'disabled', 'flag'],
  [/^required$/, 'required', 'flag'],
  [/^readonly$/, 'readonly', 'flag'],
];

function tagName(el: Node): string {
  const start = el.namedChildren.find((c) => c.type === 'start_tag' || c.type === 'self_closing_tag');
  return start?.namedChildren.find((c) => c.type === 'tag_name')?.text.toLowerCase() ?? '';
}

function attributes(el: Node): Map<string, string> {
  const out = new Map<string, string>();
  const start = el.namedChildren.find((c) => c.type === 'start_tag' || c.type === 'self_closing_tag');
  for (const a of start?.namedChildren ?? []) {
    if (a.type !== 'attribute') continue;
    const name = a.namedChildren.find((c) => c.type === 'attribute_name')?.text ?? '';
    const valNode = a.namedChildren.find((c) => c.type === 'quoted_attribute_value' || c.type === 'attribute_value');
    const val = valNode ? valNode.text.replace(/^["']|["']$/g, '') : '';
    out.set(name, val);
  }
  return out;
}

function attrConditions(a: Map<string, string>, prevSiblingIf: string | null): ConditionFact[] {
  const out: ConditionFact[] = [];
  for (const [name, val] of a) {
    if (name === 'v-else' && prevSiblingIf) { out.push(cond('shown', negate(prevSiblingIf), 'html-attr')); continue; }
    for (const [re, effect, mode] of ATTR_RULES) {
      if (!re.test(name)) continue;
      out.push(cond(effect, mode === 'flag' ? 'true' : val || 'true', 'html-attr'));
      break;
    }
    if (name === 'style' && /display\s*:\s*none/.test(val)) out.push(cond('hidden', 'true (inline style)', 'html-attr'));
    if (name === 'class' && /(^|\s)(hidden|d-none|is-hidden|invisible)(\s|$)/.test(val)) out.push(cond('hidden', `class "${val.trim()}" (initially)`, 'html-attr'));
    if (name === 'data-bind') {
      for (const m of val.matchAll(/\b(visible|enable|disable|if|ifnot)\s*:\s*([^,]+)/g)) {
        const k = m[1]!; const e = m[2]!.trim();
        out.push(k === 'visible' || k === 'if' ? cond('shown', e, 'knockout') : k === 'ifnot' ? cond('shown', negate(e), 'knockout') : k === 'enable' ? cond('enabled', e, 'knockout') : cond('disabled', e, 'knockout'));
      }
    }
  }
  return out;
}

/** Template-language if-blocks (Jinja/Liquid/Handlebars/ERB) as [start,end,cond] offset ranges. */
function templateRegions(text: string): Array<{ start: number; end: number; expr: string; neg: boolean }> {
  const out: Array<{ start: number; end: number; expr: string; neg: boolean }> = [];
  const re = /\{%-?\s*(if|unless|elsif|else|endif|endunless)\b\s*(.*?)-?%\}|\{\{\s*([#/])(if|unless)\s*(.*?)\}\}|\{\{\s*else\s*\}\}|<%-?\s*(if|unless|else|end)\b\s*(.*?)-?%>/g;
  const stack: Array<{ start: number; expr: string; neg: boolean }> = [];
  for (const m of text.matchAll(re)) {
    const kw = (m[1] ?? (m[3] === '/' ? 'end' : m[4]) ?? (m[0].includes('else') ? 'else' : m[6]) ?? '').toLowerCase();
    const expr = (m[2] ?? m[5] ?? m[7] ?? '').trim();
    const at = m.index!;
    if (kw === 'if' || kw === 'unless') stack.push({ start: at, expr, neg: kw === 'unless' });
    else if (kw === 'else' || kw === 'elsif') {
      const top = stack.pop();
      if (top) { out.push({ start: top.start, end: at, expr: top.expr, neg: top.neg }); stack.push({ start: at, expr: top.expr, neg: !top.neg }); }
    } else if (/^end/.test(kw)) {
      const top = stack.pop();
      if (top) out.push({ start: top.start, end: at, expr: top.expr, neg: top.neg });
    }
  }
  return out;
}

const HTML_TAGS = new Set('a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script section select slot small source span strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ul var video wbr'.split(' '));

/**
 * tree-sitter-wasms' HTML scanner calls a missing runtime import whenever it meets a tag name outside the
 * HTML spec (SVG children like <path/>, custom elements like <my-widget>, Vue components) and crashes with
 * "reading 'apply'". Rename those tags to "div" padded to the same length, so offsets, line numbers,
 * attributes and nesting are unchanged. Conditions on custom elements (v-if on <my-panel>) still apply.
 */
export function neutralizeTags(html: string): string {
  return html.replace(/<(\/?)([A-Za-z][\w:.-]*)/g, (m, slash: string, name: string) =>
    HTML_TAGS.has(name.toLowerCase()) ? m : `<${slash}${name.length >= 3 ? 'div' + ' '.repeat(name.length - 3) : 'i' + ' '.repeat(name.length - 1)}`);
}

function parseHtmlSafely(parser: Parser, html: string): Parser.Tree | null {
  try { return parser.parse(neutralizeTags(html)); } catch { resetParser('html'); return null; }
}

export async function extractHtmlScreens(filePath: string, html: string, framework: string, platform: Platform, offsetLine = 0): Promise<{ screen: ScreenFact | null; inlineScripts: Array<{ text: string; line: number }> }> {
  const parser = await parserFor('html');
  const tree = parseHtmlSafely(parser, html);
  if (!tree) throw new Error('html parse failed after tag neutralization');
  const fields: FieldFact[] = [];
  const labels = new Map<string, string>();
  const scripts: Array<{ text: string; line: number }> = [];
  let title: string | null = null;
  const regions = templateRegions(html);

  const visit = (n: Node, inherited: ConditionFact[]) => {
    if (n.type === 'script_element') { const raw = n.namedChildren.find((c) => c.type === 'raw_text'); if (raw) scripts.push({ text: raw.text, line: raw.startPosition.row + 1 + offsetLine }); return; }
    if (n.type !== 'element' && n.type !== 'document' && n.type !== 'template_element') { for (const c of n.namedChildren) visit(c, inherited); return; }
    let conds = inherited;
    if (n.type === 'element') {
      const tag = tagName(n);
      const a = attributes(n);
      const prev = n.previousNamedSibling;
      const prevIf = prev?.type === 'element' ? attributes(prev).get('v-if') ?? attributes(prev).get('v-else-if') ?? null : null;
      const own = attrConditions(a, prevIf);
      if (tag === 'title') title = n.text.replace(/<[^>]+>/g, '').trim() || null;
      if (tag === 'label') { const f = a.get('for'); if (f) labels.set(f, n.text.replace(/<[^>]+>/g, '').trim()); }
      if (tag === 'fieldset' && a.has('disabled')) own.push(cond('disabled', a.get('disabled') || 'true', 'fieldset'));
      if (CONTROLS.has(tag) && a.get('type') !== 'hidden') {
        const tmpl = regions.filter((r) => n.startIndex > r.start && n.startIndex < r.end).map((r) => cond('shown', r.neg ? negate(r.expr) : r.expr, 'template-if'));
        const inner = tag === 'button' ? n.text.replace(/<[^>]+>/g, '').trim() : '';
        const domId = a.get('id') ?? null;
        const binding = a.get('v-model') ?? a.get('x-model') ?? a.get('ng-model') ?? a.get('[(ngModel)]') ?? a.get('formControlName') ?? null;
        fields.push({
          name: a.get('name') ?? domId ?? binding ?? (inner || tag),
          label: a.get('aria-label') ?? a.get('placeholder') ?? a.get('title') ?? (inner || null),
          control: tag === 'input' ? `input[${a.get('type') ?? 'text'}]` : tag,
          binding, line: n.startPosition.row + 1 + offsetLine, domId,
          conditions: [...own, ...inherited, ...tmpl],
        });
        return;
      }
      conds = own.length ? [...inherited, ...own] : inherited;
    }
    for (const c of n.namedChildren) visit(c, conds);
  };
  visit(tree.rootNode, []);
  for (const f of fields) if (!f.label && f.domId && labels.has(f.domId)) f.label = labels.get(f.domId)!;
  const base = filePath.split('/').pop()!.replace(/\.\w+$/, '');
  const isLayout = /(^|\/)(_includes|_layouts|partials|layouts)\//.test(filePath);
  if (!fields.length && (isLayout || !/<(body|main|form|div|section)\b/i.test(html))) return { screen: null, inlineScripts: scripts };
  return {
    screen: { name: title ?? base, screenKind: framework === 'html' ? 'document' : 'component', platform, framework, route: framework === 'html' ? '/' + filePath.replace(/(^|\/)index\.html?$/, '$1').replace(/^(public|static|docs|site|www|src)\//, '') : null, startLine: 1 + offsetLine, fields },
    inlineScripts: scripts,
  };
}

const EFFECT_PROPS: Record<string, ConditionEffect> = { disabled: 'disabled', hidden: 'hidden', required: 'required', readOnly: 'readonly' };

/** Imperative toggles in scripts (getElementById('x').disabled = cond, classList.toggle('hidden', c), $('#x').prop(...)). */
export function domToggles(js: string): DomToggle[] {
  const out: DomToggle[] = [];
  const alias = new Map<string, string>();
  const SEL = String.raw`(?:document\.getElementById\(\s*['"]([\w-]+)['"]\s*\)|(?:document\.)?querySelector\(\s*['"]#([\w-]+)['"]\s*\)|\$\(\s*['"]#([\w-]+)['"]\s*\))`;
  for (const m of js.matchAll(new RegExp(String.raw`(?:const|let|var)\s+(\w+)\s*=\s*` + SEL, 'g'))) alias.set(m[1]!, (m[2] ?? m[3] ?? m[4])!);
  const targets: Array<[string, string]> = [...alias.entries()].map(([v, id]) => [String.raw`\b${v}\b`, id]);
  const add = (domId: string, effect: ConditionEffect, expr: string, via = 'dom-script') => out.push({ domId, condition: cond(effect, expr.replace(/[;)\s]+$/, ''), via) });
  const scan = (prefix: string, fixedId: string | null) => {
    const idOf = (m: RegExpMatchArray) => fixedId ?? (m[1] ?? m[2] ?? m[3])!;
    for (const m of js.matchAll(new RegExp(prefix + String.raw`\.(disabled|hidden|required|readOnly)\s*=\s*([^;\n]+)`, 'g'))) {
      const prop = (fixedId ? m[1] : m[4])!;
      const expr = (fixedId ? m[2] : m[5])!;
      add(idOf(m), EFFECT_PROPS[prop]!, expr);
    }
    for (const m of js.matchAll(new RegExp(prefix + String.raw`\.style\.display\s*=\s*([^;\n]+)`, 'g'))) {
      const e = (fixedId ? m[1] : m[4])!.trim();
      const t = e.match(/^(.*?)\?\s*['"]none['"]/); const f = e.match(/^(.*?)\?.*:\s*['"]none['"]/);
      if (t) add(idOf(m), 'hidden', t[1]!); else if (f) add(idOf(m), 'shown', f[1]!); else add(idOf(m), /none/.test(e) ? 'hidden' : 'shown', `script sets display=${e}`);
    }
    for (const m of js.matchAll(new RegExp(prefix + String.raw`\.classList\.toggle\(\s*['"](hidden|d-none|is-hidden|invisible)['"]\s*,\s*([^)]+)\)`, 'g'))) add(idOf(m), 'hidden', (fixedId ? m[2] : m[5])!);
    for (const m of js.matchAll(new RegExp(prefix + String.raw`\.prop\(\s*['"](disabled|required|readonly)['"]\s*,\s*([^)]+)\)`, 'g'))) add(idOf(m), (fixedId ? m[1] : m[4]) === 'readonly' ? 'readonly' : EFFECT_PROPS[(fixedId ? m[1] : m[4])!]!, (fixedId ? m[2] : m[5])!);
    for (const m of js.matchAll(new RegExp(prefix + String.raw`\.toggle\(\s*([^)]+)\)`, 'g'))) add(idOf(m), 'shown', (fixedId ? m[1] : m[4])!);
  };
  scan(SEL, null);
  for (const [re, id] of targets) scan(re, id);
  return out;
}
