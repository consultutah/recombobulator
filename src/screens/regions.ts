// Template control-flow blocks as offset ranges with a condition: everything inside [start, end) is shown
// only when `expr` holds (negated for unless/else). One scanner per dialect, all producing the same shape.
import { negate } from '../parse/util.ts';

export interface Region { start: number; end: number; expr: string }
export type Dialect = 'html' | 'jinja' | 'erb' | 'razor' | 'angular' | 'svelte' | 'jsp' | 'thymeleaf' | 'vue';

export function regionsFor(dialect: Dialect, text: string): Region[] {
  const out = curlyTemplateRegions(text); // Jinja/Django/Liquid/Handlebars appear inside many dialects
  if (dialect === 'erb') out.push(...erbRegions(text));
  if (dialect === 'razor' || dialect === 'angular') out.push(...braceBlockRegions(text, dialect));
  if (dialect === 'svelte') out.push(...svelteRegions(text));
  return out;
}

const and = (a: string, b: string) => `${/^[\w.!?$]+$/.test(a) ? a : `(${a})`} && ${/^[\w.!?$]+$/.test(b) ? b : `(${b})`}`;

/** {% if %}/{% unless %}/{% elif %}/{% else %}/{% endif %} and {{#if}}/{{else}}/{{/if}} */
function curlyTemplateRegions(text: string): Region[] {
  const out: Region[] = [];
  const re = /\{%-?\s*(if|unless|elif|elsif|else|endif|endunless)\b\s*(.*?)-?%\}|\{\{~?\s*([#/])(if|unless)\b\s*(.*?)~?\}\}|\{\{~?\s*else\s*~?\}\}/g;
  const stack: Array<{ start: number; expr: string; prior: string[] }> = [];
  for (const m of text.matchAll(re)) {
    const kw = (m[1] ?? (m[3] === '/' ? 'end' : m[4]) ?? 'else').toLowerCase();
    const expr = (m[2] ?? m[5] ?? '').trim();
    const at = m.index!;
    if (kw === 'if' || kw === 'unless') stack.push({ start: at + m[0].length, expr: kw === 'unless' ? negate(expr) : expr, prior: [] });
    else if (kw === 'elif' || kw === 'elsif' || kw === 'else') {
      const top = stack.pop();
      if (!top) continue;
      out.push({ start: top.start, end: at, expr: top.expr });
      const prior = [...top.prior, top.expr];
      const notPrior = prior.map(negate).reduce(and);
      stack.push({ start: at + m[0].length, expr: kw === 'else' ? notPrior : and(notPrior, expr), prior });
    } else {
      const top = stack.pop();
      if (top) out.push({ start: top.start, end: at, expr: top.expr });
    }
  }
  return out;
}

/** ERB: <% if %>/<% unless %>/<% elsif %>/<% else %>/<% end %>, tracking do-blocks so their `end` doesn't close an if. */
function erbRegions(text: string): Region[] {
  const out: Region[] = [];
  const stack: Array<{ start: number; expr: string | null; prior: string[] }> = [];
  for (const m of text.matchAll(/<%(?!#)[=-]?([\s\S]*?)-?%>/g)) {
    const code = m[1]!.trim();
    const at = m.index!;
    const after = at + m[0].length;
    let k: RegExpMatchArray | null;
    if ((k = code.match(/^(if|unless)\s+([\s\S]+?)(\s+then)?$/)) && !/\bend$/.test(code)) {
      stack.push({ start: after, expr: k[1] === 'unless' ? negate(k[2]!) : k[2]!, prior: [] });
    } else if ((k = code.match(/^(elsif)\s+([\s\S]+)$/)) || /^else$/.test(code)) {
      const top = stack.pop();
      if (!top || top.expr === null) { if (top) stack.push(top); continue; }
      out.push({ start: top.start, end: at, expr: top.expr });
      const prior = [...top.prior, top.expr];
      const notPrior = prior.map(negate).reduce(and);
      stack.push({ start: after, expr: k ? and(notPrior, k[2]!) : notPrior, prior });
    } else if (/^end\b/.test(code)) {
      const top = stack.pop();
      if (top?.expr) out.push({ start: top.start, end: at, expr: top.expr });
    } else if (/\bdo(\s*\|[^|]*\|)?$/.test(code) || /^(case|while|until|for|begin)\b/.test(code)) {
      stack.push({ start: after, expr: null, prior: [] });
    }
  }
  return out;
}

/** Index just past the bracket matching text[open] ('(' or '{'), skipping quoted strings. */
function matchBracket(text: string, open: number): number {
  const o = text[open]!;
  const c = o === '(' ? ')' : '}';
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === '"' || ch === "'") { const j = text.indexOf(ch, i + 1); if (j < 0) return -1; if (!text.slice(i, j).includes('\n')) { i = j; continue; } }
    if (ch === o) depth++;
    else if (ch === c && --depth === 0) return i + 1;
  }
  return -1;
}

/** Razor `@if (x) { } else if (y) { } else { }` and Angular `@if (x) { } @else if (y) { } @else { }`. */
function braceBlockRegions(text: string, dialect: 'razor' | 'angular'): Region[] {
  const out: Region[] = [];
  const re = /@if\s*\(/g;
  for (const m of text.matchAll(re)) {
    let pos = m.index! + m[0].length - 1;
    let prior: string[] = [];
    let first = true;
    for (;;) {
      let expr: string;
      if (text[pos] === '(') {
        const close = matchBracket(text, pos);
        if (close < 0) break;
        expr = text.slice(pos + 1, close - 1).trim();
        if (dialect === 'angular') expr = expr.split(';')[0]!.trim(); // "@if (user$ | async; as user)"
        pos = close;
      } else expr = '';
      while (/\s/.test(text[pos] ?? '')) pos++;
      if (text[pos] !== '{') break;
      const end = matchBracket(text, pos);
      if (end < 0) break;
      const notPrior = prior.length ? prior.map(negate).reduce(and) : '';
      out.push({ start: pos + 1, end: end - 1, expr: first ? expr : expr ? and(notPrior, expr) : notPrior });
      if (expr) prior = [...prior, expr];
      first = false;
      const rest = text.slice(end).match(/^\s*@?else(\s+if\s*\()?/);
      if (!rest) break;
      pos = end + rest[0].length - (rest[1] ? 1 : 0);
      if (!rest[1]) { while (/\s/.test(text[pos] ?? '')) pos++; if (text[pos] !== '{') break; const e2 = matchBracket(text, pos); if (e2 < 0) break; out.push({ start: pos + 1, end: e2 - 1, expr: prior.map(negate).reduce(and) }); break; }
    }
  }
  return out;
}

/** Svelte {#if x} {:else if y} {:else} {/if} */
function svelteRegions(text: string): Region[] {
  const out: Region[] = [];
  const stack: Array<{ start: number; expr: string; prior: string[] }> = [];
  for (const m of text.matchAll(/\{#if\s+([^}]+)\}|\{:else\s+if\s+([^}]+)\}|\{:else\}|\{\/if\}/g)) {
    const at = m.index!;
    const after = at + m[0].length;
    if (m[1]) stack.push({ start: after, expr: m[1].trim(), prior: [] });
    else if (m[0] === '{/if}') { const top = stack.pop(); if (top) out.push({ start: top.start, end: at, expr: top.expr }); }
    else {
      const top = stack.pop();
      if (!top) continue;
      out.push({ start: top.start, end: at, expr: top.expr });
      const prior = [...top.prior, top.expr];
      const notPrior = prior.map(negate).reduce(and);
      stack.push({ start: after, expr: m[2] ? and(notPrior, m[2].trim()) : notPrior, prior });
    }
  }
  return out;
}

/** 1-based line of an offset, via precomputed line starts. */
export function lineIndex(text: string): (offset: number) => number {
  const starts = [0];
  for (let i = text.indexOf('\n'); i !== -1; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  return (off) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid]! <= off) lo = mid; else hi = mid - 1; }
    return lo + 1;
  };
}
