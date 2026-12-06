import { createHash } from 'node:crypto';
import { MAX_SNIPPET_CHARS } from '../config.ts';
import type { ConditionEffect, ConditionFact } from '../domain.ts';

const NOT_DEPS = new Set(['true', 'false', 'null', 'nil', 'undefined', 'let', 'var', 'const', 'this', 'self', 'none', 'None', 'True', 'False', 'typeof', 'new', 'return', 'in', 'of', 'is', 'as', 'some', 'not', 'and', 'or', 'isEmpty', 'length', 'count']);

/** State / flag names an expression reads: identifiers and dotted chains, minus literals and keywords. */
export function dependsOn(expr: string): string[] {
  const stripped = expr.replace(/(["'`])(?:\\.|(?!\1).)*\1/g, ' ');
  const out = new Set<string>();
  for (const m of stripped.matchAll(/[$@]?[A-Za-z_][\w]*(?:\??\.[A-Za-z_][\w]*)*/g)) {
    const id = m[0].replace(/^[$@]/, '').replace(/\?\./g, '.');
    const head = id.split('.')[0]!;
    if (NOT_DEPS.has(head) || /^\d/.test(head)) continue;
    out.add(id.replace(/\.(length|count|isEmpty)$/, ''));
  }
  return [...out].slice(0, 12);
}

export function cond(effect: ConditionEffect, expression: string, via: string): ConditionFact {
  const e = expression.trim().replace(/\s+/g, ' ');
  return { effect, expression: e, dependsOn: dependsOn(e), via };
}

export const negate = (expr: string): string => {
  const e = expr.trim();
  if (/^!\s*\(.*\)$/.test(e)) return e.replace(/^!\s*\((.*)\)$/, '$1');
  if (/^![\w.$?]+$/.test(e)) return e.slice(1);
  // simple member/call chains (a.b, a.b(), a?.b(c).d) negate without parens
  return /^[\w$]+[?!]?(\??\.[\w$]+[?!]?|\([^()]*\)|\[[^\[\]]*\])*$/.test(e) ? `!${e}` : `!(${e})`;
};

export const snippet = (code: string) => (code.length > MAX_SNIPPET_CHARS ? code.slice(0, MAX_SNIPPET_CHARS) + '\n…' : code);
/** Stored code snippet plus, for long symbols, a hash of the whole body. */
export const codeOf = (text: string): { code: string; bodyHash?: string } =>
  text.length > MAX_SNIPPET_CHARS ? { code: snippet(text), bodyHash: createHash('sha1').update(text).digest('hex') } : { code: text };

export function signatureOf(code: string): string {
  const firstBrace = code.search(/[{\n]/);
  const head = (firstBrace > 0 ? code.slice(0, firstBrace) : code).trim();
  return head.replace(/\s+/g, ' ').slice(0, 240);
}

/** Clean a comment block into plain text. */
export function cleanComment(raw: string): string | null {
  const text = raw
    .split('\n')
    .map((l) => l.replace(/^\s*(\/\*\*?|\*\/|\*|\/\/\/?|#+|--+|"""|''')\s?/, '').replace(/\*\/\s*$/, '').trimEnd())
    .filter((l) => !/^@(param|returns?|throws|type|typedef)\b/.test(l.trim()))
    .join('\n')
    .trim();
  return text && !/^(eslint|prettier|@ts-|swiftlint|MARK:|TODO|FIXME|-\*-|!|#region)/i.test(text) ? text.slice(0, 1000) : null;
}

const PRIMITIVES = new Set('string number boolean any unknown void never object String Int Double Float Bool Character Void Any Self Date Data UUID URL CGFloat Array Dictionary Set Optional Promise Record Map Error int float str bool dict list None Long Integer Boolean Object var some View Text Image Color T U K V'.split(' '));
export const isDomainType = (t: string) => /^[A-Z][A-Za-z0-9]+$/.test(t) && !PRIMITIVES.has(t);

/** "getUserById" -> "get user by id" */
export const words = (name: string) =>
  name
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/[_\-.]+/g, ' ')
    .toLowerCase()
    .trim();
