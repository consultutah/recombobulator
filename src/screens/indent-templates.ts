// Slim and HAML → ERB, one output line per input line, so the ERB extractor (form helpers, <% if %> regions,
// element rules) runs unchanged and line numbers stay true to the source. Indentation closes tags and Ruby
// blocks; `- else` / `- elsif` / `- when` continue the open block instead of closing it.

type Open = { indent: number; close: string; ruby: boolean };
const VOID = new Set('area base br col embed hr img input link meta param source track wbr'.split(' '));
const OPENS_BLOCK = /^(if|unless|case|while|until|for|begin)\b|\bdo\s*(\|[^|]*\|)?\s*$/;
const CONTINUES = /^(else|elsif|when|in|rescue|ensure)\b/;
const esc = (s: string) => s.replace(/"/g, '&quot;');

/** Split `a=1 b="x y" c=(f 1)` or `a: 1, :b => "x"` at depth 0. */
function splitTop(s: string, sep: RegExp): string[] {
  const out: string[] = [];
  let depth = 0, quote = '', cur = '';
  for (const ch of s) {
    if (quote) { cur += ch; if (ch === quote) quote = ''; continue; }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
    if ('([{'.includes(ch)) depth++;
    if (')]}'.includes(ch)) depth--;
    if (depth === 0 && sep.test(ch)) { if (cur.trim()) out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

const attr = (k: string, v: string): string => {
  const q = v.match(/^(["'])(.*)\1$/s);
  if (q) return ` ${k}="${esc(q[2]!.replace(/#\{([^}]*)\}/g, '<%= $1 %>'))}"`;
  if (v === 'true') return ` ${k}`;
  if (v === 'false' || v === 'nil') return '';
  return ` ${k}="<%= ${esc(v)} %>"`;
};

function hashAttrs(body: string): string { // HAML {a: 1, :b => 2, "c-d" => 3, data: {x: 1}}
  let out = '';
  for (const p of splitTop(body, /,/)) {
    const m = p.match(/^:?["']?([\w-]+)["']?\s*(?::|=>)\s*([\s\S]+)$/);
    if (m && !/^\{/.test(m[2]!)) out += attr(m[1]!, m[2]!.trim());
  }
  return out;
}

const htmlAttrs = (body: string): string => // (a="1" b=c) / Slim a="1" b=c
  splitTop(body, /\s/).map((p) => { const m = p.match(/^([\w:@.-]+)(?:=([\s\S]+))?$/); return m ? attr(m[1]!, m[2] ?? 'true') : ''; }).join('');

type Parsed = { tag: string; attrs: string; rest: string };

/** `tag.cls#id(attrs){attrs}` head of a Slim or HAML element line. */
function parseHead(line: string, haml: boolean): Parsed | null {
  const m = haml ? line.match(/^(%[\w:-]+)?((?:[.#][\w-]+)*)/) : line.match(/^([A-Za-z][\w:-]*)?((?:[.#][\w-]+)*)/);
  if (!m || (!m[1] && !m[2])) return null;
  const tag = (m[1] ?? 'div').replace(/^%/, '');
  let attrs = '';
  const ids = [...m[2]!.matchAll(/#([\w-]+)/g)].map((x) => x[1]);
  const classes = [...m[2]!.matchAll(/\.([\w-]+)/g)].map((x) => x[1]);
  if (ids.length) attrs += ` id="${ids.at(-1)}"`;
  if (classes.length) attrs += ` class="${classes.join(' ')}"`;
  let rest = line.slice(m[0].length);
  for (;;) { // wrapped attribute groups
    const open = rest[0];
    const close = open === '(' ? ')' : open === '{' ? '}' : open === '[' ? ']' : null;
    if (!close) break;
    let depth = 0, end = -1, quote = '';
    for (let i = 0; i < rest.length; i++) {
      const ch = rest[i]!;
      if (quote) { if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) { end = i; break; }
    }
    if (end < 0) break;
    const body = rest.slice(1, end);
    attrs += open === '{' ? hashAttrs(body) : htmlAttrs(body);
    rest = rest.slice(end + 1);
  }
  if (!haml) { // Slim bare attributes: tag a="1" b=expr text...
    const bare = rest.match(/^(\s+[\w:@.-]+=(?:"[^"]*"|'[^']*'|\([^)]*\)|[^\s"']+))+/);
    if (bare) { attrs += htmlAttrs(bare[0]); rest = rest.slice(bare[0].length); }
  }
  return { tag, attrs, rest };
}

/** Translate Slim (`haml = false`) or HAML to ERB with identical line count. */
export function indentToErb(text: string, haml: boolean): string {
  const lines = text.split('\n');
  const out: string[] = new Array(lines.length).fill('');
  const stack: Open[] = [];
  let swallow = -1; // indent of a comment/filter/text block whose deeper lines are not markup
  const closeTo = (indent: number, cont: boolean): string => {
    let s = '';
    while (stack.length && stack.at(-1)!.indent >= indent) {
      const top = stack.at(-1)!;
      if (cont && top.indent === indent && top.ruby) break; // else/elsif: keep the block open
      s += top.close;
      stack.pop();
    }
    return s;
  };
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i]!.replace(/\r$/, '');
    if (!raw.trim()) continue;
    const indent = raw.length - raw.trimStart().length;
    if (swallow >= 0) { if (indent > swallow) continue; swallow = -1; }
    let line = raw.trim();
    // Ruby continued over several lines (trailing comma or backslash): join, keep later lines blank.
    let j = i;
    while (/^[-=!&~]/.test(line) && /(,|\\)$/.test(line) && j + 1 < lines.length) { j++; line = line.replace(/\\$/, '') + ' ' + lines[j]!.trim(); }
    const code = line.match(haml ? /^(-|!=|&=|~|=)\s?(.*)$/ : /^(-|==?['<>]*|=['<>]*)\s?(.*)$/);
    const isCode = code && !(haml && line.startsWith('-#'));
    const cont = !!(isCode && code![1] === '-' && CONTINUES.test(code![2]!));
    let prefix = closeTo(indent, cont);
    if (cont) { stack.pop(); }
    let body = '';
    if (haml ? /^(-#|\/|:)/.test(line) : /^(\/|[\w-]+:\s*$|doctype\b)/.test(line)) { swallow = indent; }
    else if (haml ? line.startsWith('\\') : /^[|']/.test(line)) { body = line.slice(1); if (!haml) swallow = indent; }
    else if (line.startsWith('<')) body = line;
    else if (isCode) {
      const [, mark, rb] = code!;
      const expr = rb!.trim();
      body = mark === '-' ? `<% ${expr} %>` : `<%= ${expr} %>`;
      if (OPENS_BLOCK.test(expr) || cont) stack.push({ indent, close: '<% end %>', ruby: true });
    } else {
      const h = parseHead(line, haml);
      if (!h) body = line;
      else {
        let rest = h.rest;
        let inner = '';
        const selfClose = haml && rest.startsWith('/');
        if (selfClose) rest = rest.slice(1);
        const c = rest.match(haml ? /^(!=|&=|=)\s?(.*)$/ : /^(==?['<>]*)\s?(.*)$/);
        if (c) inner = `<%= ${c[2]!.trim()} %>`;
        else if (!haml && rest.startsWith(':')) { // Slim inline nesting `li: a href="/" Home` — keep the child's text/fields
          const child = indentToErb(rest.slice(1).trim(), false);
          inner = child;
        } else inner = rest.trim();
        const isVoid = VOID.has(h.tag) || selfClose;
        body = `<${h.tag}${h.attrs}>${inner}`;
        if (!isVoid) {
          if (c && OPENS_BLOCK.test(c[2]!.trim())) { stack.push({ indent, close: `</${h.tag}>`, ruby: false }); stack.push({ indent, close: '<% end %>', ruby: true }); }
          else stack.push({ indent, close: `</${h.tag}>`, ruby: false });
        }
      }
    }
    out[i] = prefix + body;
    i = j;
  }
  out[out.length - 1] += closeTo(0, false);
  return out.join('\n');
}
