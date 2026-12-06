// Markup screens for every HTML-shaped template language: plain HTML, Vue, Angular, Svelte, Django/Jinja,
// Rails ERB, Razor/Blazor, JSP/JSTL and Thymeleaf. One HTML parse (tree-sitter-html) per document; the
// dialect adds control-flow regions (ERB/Razor/@if/{#if}), attribute rules and component controls.
// Each document is a screen; form controls are fields; attribute rules on the element or any ancestor,
// plus enclosing template blocks, become conditions.
import type Parser from 'web-tree-sitter';
import type { ConditionEffect, ConditionFact, FieldFact, Platform, ScreenFact } from '../domain.ts';
import { parserFor, resetParser } from '../parse/treesitter.ts';
import { cond, negate } from '../parse/util.ts';
import { HTML_TAGS, neutralizeTags } from './html.ts';
import { type Dialect, lineIndex, regionsFor } from './regions.ts';

type Node = Parser.SyntaxNode;

const HTML_CONTROLS = new Set(['input', 'select', 'textarea', 'button']);
/** Component/tag-library controls, matched on the ORIGINAL tag name (case-sensitive where it matters). */
const COMPONENT_CONTROL = /^(Input(Text|TextArea|Number|Select|Checkbox|Date|Radio|RadioGroup|File)|form:(input|password|select|checkbox|checkboxes|radiobutton|radiobuttons|textarea|hidden|button)|html:(text|password|select|checkbox|textarea|submit)|mat-(select|checkbox|slide-toggle|radio-button|radio-group|datepicker)|ion-(input|select|checkbox|toggle|textarea|button|datetime|range|radio)|v-(text-field|textarea|select|autocomplete|combobox|checkbox|switch|radio-group|slider|btn)|el-(input|select|checkbox|switch|radio|date-picker|button|input-number)|q-(input|select|checkbox|toggle|btn|radio)|b-form-(input|select|checkbox|textarea)|a-(input|select|checkbox|switch|button)|n-(input|select|checkbox|switch|button)|p-(inputtext|dropdown|checkbox|button))$/;
const isControl = (orig: string) => HTML_CONTROLS.has(orig.toLowerCase()) || COMPONENT_CONTROL.test(orig) || COMPONENT_CONTROL.test(orig.toLowerCase());

/** attribute -> effect; 'expr' values are expressions, 'flag' attributes are true when present. */
const ATTR_RULES: Array<[RegExp, ConditionEffect, 'expr' | 'flag' | 'negate']> = [
  [/^(v-if|v-else-if|v-show|x-show|x-if|ng-if|\*ngIf|ng-show|data-show-if|:visible|th:if|sec:authorize)$/, 'shown', 'expr'],
  [/^(th:unless)$/, 'shown', 'negate'],
  [/^(ng-hide|\[hidden\]|:hidden|v-bind:hidden|x-bind:hidden|data-hide-if|th:hidden|\[class\.(hidden|d-none)\])$/, 'hidden', 'expr'],
  [/^(:disabled|v-bind:disabled|x-bind:disabled|ng-disabled|\[disabled\]|\[attr\.disabled\]|data-disable-if|th:disabled)$/, 'disabled', 'expr'],
  [/^(:required|v-bind:required|ng-required|\[required\]|\[attr\.required\]|th:required)$/, 'required', 'expr'],
  [/^(:readonly|v-bind:readonly|ng-readonly|\[readonly\]|\[attr\.readonly\]|th:readonly)$/, 'readonly', 'expr'],
  [/^hidden$/i, 'hidden', 'flag'],
  [/^disabled$/i, 'disabled', 'flag'],
  [/^required$/i, 'required', 'flag'],
  [/^readonly$/i, 'readonly', 'flag'],
];

/** A flag attribute whose value is an expression (Svelte {x}, Razor @x / @(x), JSP ${x}) is conditional. */
function flagValue(val: string): string {
  const v = val.trim();
  if (!v || /^(true|disabled|required|readonly|hidden)$/i.test(v)) return 'true';
  const m = v.match(/^\{(.*)\}$/s) ?? v.match(/^@\((.*)\)$/s) ?? v.match(/^@(.+)$/s) ?? v.match(/^\$\{(.*)\}$/s);
  return m ? m[1]!.trim() : v === 'false' ? 'false' : 'true';
}

function attributes(el: Node): Map<string, string> {
  const out = new Map<string, string>();
  const start = el.namedChildren.find((c) => c.type === 'start_tag' || c.type === 'self_closing_tag');
  for (const a of start?.namedChildren ?? []) {
    if (a.type !== 'attribute') continue;
    const name = a.namedChildren.find((c) => c.type === 'attribute_name')?.text ?? '';
    const valNode = a.namedChildren.find((c) => c.type === 'quoted_attribute_value' || c.type === 'attribute_value');
    out.set(name, valNode ? valNode.text.replace(/^["']|["']$/g, '') : '');
  }
  return out;
}

function attrConditions(a: Map<string, string>, prevSiblingIf: string | null, via: string): ConditionFact[] {
  const out: ConditionFact[] = [];
  for (const [name, val] of a) {
    if (name === 'v-else' && prevSiblingIf) { out.push(cond('shown', negate(prevSiblingIf), via)); continue; }
    for (const [re, effect, mode] of ATTR_RULES) {
      if (!re.test(name)) continue;
      const e = mode === 'flag' ? flagValue(val) : (val.replace(/^\$\{(.*)\}$/s, '$1') || 'true');
      if (e !== 'false') out.push(cond(effect, mode === 'negate' ? negate(e) : e, via));
      break;
    }
    if (name === 'style' && /display\s*:\s*none/.test(val)) out.push(cond('hidden', 'true (inline style)', via));
    if (name === 'class' && /(^|\s)(hidden|d-none|is-hidden|invisible)(\s|$)/.test(val)) out.push(cond('hidden', `class "${val.trim()}" (initially)`, via));
    if (name === 'data-bind') {
      for (const m of val.matchAll(/\b(visible|enable|disable|if|ifnot)\s*:\s*([^,]+)/g)) {
        const k = m[1]!; const e = m[2]!.trim();
        out.push(k === 'visible' || k === 'if' ? cond('shown', e, 'knockout') : k === 'ifnot' ? cond('shown', negate(e), 'knockout') : k === 'enable' ? cond('enabled', e, 'knockout') : cond('disabled', e, 'knockout'));
      }
    }
  }
  return out;
}

const BINDING_ATTRS = ['v-model', 'x-model', 'ng-model', '[(ngModel)]', 'formControlName', '[formControl]', 'bind:value', 'bind:checked', 'bind:group', '@bind', '@bind-Value', '@bind-value', 'asp-for', 'th:field', 'path', 'property', 'wire:model'];

export interface MarkupOptions {
  framework: string;
  dialect: Dialect;
  platform: Platform;
  offsetLine?: number;
  screenKind?: string;
  name?: string;
  route?: string | null;
  /** fields that live in template code rather than tags (ERB form helpers); given region/line helpers */
  extraFields?: (h: { conditionsAt: (offset: number) => ConditionFact[]; lineAt: (offset: number) => number }) => Promise<FieldFact[]>;
}

/** Original (pre-neutralization) tag names by the offset of their '<'. */
function originalTags(html: string): Map<number, string> {
  const out = new Map<number, string>();
  for (const m of html.matchAll(/<\/?([A-Za-z][\w:.-]*)/g)) if (!HTML_TAGS.has(m[1]!.toLowerCase())) out.set(m.index!, m[1]!);
  return out;
}

export async function extractMarkupScreen(filePath: string, html: string, o: MarkupOptions): Promise<{ screen: ScreenFact | null; inlineScripts: Array<{ text: string; line: number }> }> {
  const parser = await parserFor('html', 'modern');
  let tree: Parser.Tree;
  try { tree = parser.parse(neutralizeTags(html)); } catch { resetParser('html', 'modern'); throw new Error('html parse failed after tag neutralization'); }
  const offsetLine = o.offsetLine ?? 0;
  const orig = originalTags(html);
  const regions = regionsFor(o.dialect, html);
  const lineAt = lineIndex(html);
  const conditionsAt = (off: number) => regions.filter((r) => off >= r.start && off < r.end).map((r) => cond('shown', r.expr, `${o.dialect}-block`));
  const fields: FieldFact[] = [];
  const labels = new Map<string, string>();
  const scripts: Array<{ text: string; line: number }> = [];
  let title: string | null = null;
  const tagOf = (el: Node) => {
    const start = el.namedChildren.find((c) => c.type === 'start_tag' || c.type === 'self_closing_tag');
    return (start && orig.get(start.startIndex)) ?? start?.namedChildren.find((c) => c.type === 'tag_name')?.text.toLowerCase() ?? '';
  };
  const textOf = (n: Node) => n.text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

  const visit = (n: Node, inherited: ConditionFact[]) => {
    if (n.type === 'script_element') { const raw = n.namedChildren.find((c) => c.type === 'raw_text'); if (raw) scripts.push({ text: raw.text, line: raw.startPosition.row + 1 + offsetLine }); return; }
    if (n.type !== 'element' && n.type !== 'document' && n.type !== 'template_element') { for (const c of n.namedChildren) visit(c, inherited); return; }
    let conds = inherited;
    if (n.type === 'element') {
      const tag = tagOf(n);
      const a = attributes(n);
      const prev = n.previousNamedSibling;
      const prevIf = prev?.type === 'element' ? attributes(prev).get('v-if') ?? attributes(prev).get('v-else-if') ?? null : null;
      const own = attrConditions(a, prevIf, `${o.framework}-attr`);
      const lt = tag.toLowerCase();
      if (lt === 'c:if' || lt === 'c:when') { const t = a.get('test'); if (t) own.push(cond('shown', t.replace(/^\$\{(.*)\}$/s, '$1'), 'jstl')); }
      if (lt === 'c:otherwise') own.push(cond('shown', 'no preceding c:when matched', 'jstl'));
      // th:switch/th:case (Thymeleaf) and [ngSwitch]/*ngSwitchCase (Angular): shown when the switch value matches.
      for (const [caseAttr, switchAttrs, via] of [['th:case', ['th:switch'], 'thymeleaf-switch'], ['*ngSwitchCase', ['[ngSwitch]', 'ngSwitch'], 'angular-switch'], ['*ngSwitchDefault', ['[ngSwitch]', 'ngSwitch'], 'angular-switch']] as const) {
        if (!a.has(caseAttr)) continue;
        let sw: string | null = null;
        for (let p = n.parent; p && sw === null; p = p.parent) if (p.type === 'element') { const pa = attributes(p); sw = switchAttrs.map((k) => pa.get(k)).find((v) => v != null) ?? null; }
        if (sw === null) continue;
        const unwrap = (v: string) => v.replace(/^\$\{(.*)\}$/s, '$1').trim();
        const c = a.get(caseAttr) ?? '';
        own.push(cond('shown', caseAttr === '*ngSwitchDefault' || c === '*' ? `${unwrap(sw)} matches no other case` : `${unwrap(sw)} == ${unwrap(c)}`, via));
      }
      if (lt === 'title') title = textOf(n) || null;
      if (lt === 'label') { const f = a.get('for') ?? a.get('asp-for'); if (f) labels.set(f, textOf(n)); }
      if (lt === 'fieldset' && a.has('disabled')) own.push(cond('disabled', flagValue(a.get('disabled') ?? ''), 'fieldset'));
      if (isControl(tag) && (a.get('type') ?? '').toLowerCase() !== 'hidden' && !/^(form:hidden|InputHidden)$/i.test(tag)) {
        const inner = /button|btn|submit/i.test(tag) ? textOf(n) : '';
        const domId = a.get('id') ?? a.get('ref') ?? a.get('#ref') ?? null;
        const bindingAttr = BINDING_ATTRS.find((b) => a.has(b));
        const binding = bindingAttr ? a.get(bindingAttr)!.replace(/^\*\{(.*)\}$/, '$1').replace(/^\{(.*)\}$/, '$1') : null;
        const control = lt === 'input' ? `input[${a.get('type') ?? 'text'}]` : HTML_CONTROLS.has(lt) ? lt : tag;
        fields.push({
          name: a.get('name') ?? domId ?? binding ?? (inner || control),
          label: a.get('aria-label') ?? a.get('placeholder') ?? a.get('label') ?? a.get('title') ?? (inner || null),
          control, binding, line: n.startPosition.row + 1 + offsetLine, domId,
          conditions: [...own, ...inherited, ...conditionsAt(n.startIndex)],
        });
        return;
      }
      conds = own.length ? [...inherited, ...own] : inherited;
    }
    for (const c of n.namedChildren) visit(c, conds);
  };
  visit(tree.rootNode, []);
  tree.delete();
  if (o.extraFields) for (const f of await o.extraFields({ conditionsAt, lineAt: (off) => lineAt(off) + offsetLine })) fields.push(f);
  fields.sort((x, y) => x.line - y.line);
  for (const f of fields) if (!f.label) { const k = f.domId ?? f.binding ?? f.name; if (k && labels.has(k)) f.label = labels.get(k)!; }
  const base = filePath.split('/').pop()!.replace(/(\.html)?\.\w+$/, '');
  const isLayout = /(^|\/)(_includes|_layouts|partials|layouts|Shared)\//.test(filePath) || /^_/.test(base);
  if (!fields.length && (isLayout || !/<(body|main|form|div|section|template)\b/i.test(html))) return { screen: null, inlineScripts: scripts };
  const route = o.route !== undefined ? o.route : o.framework === 'html' ? '/' + filePath.replace(/(^|\/)index\.html?$/, '$1').replace(/^(public|static|docs|site|www|src)\//, '') : null;
  return { screen: { name: o.name ?? title ?? base, screenKind: o.screenKind ?? (o.framework === 'html' ? 'document' : 'view'), platform: o.platform, framework: o.framework, route, startLine: 1 + offsetLine, fields }, inlineScripts: scripts };
}
