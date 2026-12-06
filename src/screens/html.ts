// Shared HTML helpers: the HTML tag list, tag neutralization for tree-sitter-wasms' HTML scanner, and
// script-side DOM toggles. Screen extraction for every HTML-shaped template lives in markup.ts.
import type { ConditionEffect, DomToggle } from '../domain.ts';
import { cond } from '../parse/util.ts';

export const HTML_TAGS = new Set('a abbr address area article aside audio b base bdi bdo blockquote body br button canvas caption cite code col colgroup data datalist dd del details dfn dialog div dl dt em embed fieldset figcaption figure footer form h1 h2 h3 h4 h5 h6 head header hgroup hr html i iframe img input ins kbd label legend li link main map mark menu meta meter nav noscript object ol optgroup option output p param picture pre progress q rp rt ruby s samp script section select slot small source span strong style sub summary sup table tbody td template textarea tfoot th thead time title tr track u ul var video wbr'.split(' '));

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
