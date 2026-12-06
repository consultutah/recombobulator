// MinHash over token 5-shingles for near-duplicate code. 64 hashes, 16 bands × 4 rows.
import crypto from 'node:crypto';

const K = 5, H = 64, BANDS = 16, ROWS = H / BANDS;
const SEEDS = Array.from({ length: H }, (_, i) => (Math.imul(i + 1, 0x9e3779b1) >>> 0) || 1);

function hash32(s: string): number { // FNV-1a
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

/** Tokens with comments, string contents and TS type annotations dropped, identifiers kept (renames lower similarity, which is what we want). */
export function tokens(code: string): string[] {
  return code
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*|#[^\n{]*$/gm, ' ')
    .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, '"s"')
    .replace(/\)\s*:\s*[\w.<>[\]|, ]+(?=\s*(\{|=>))/g, ')')        // TS return types
    .replace(/(\w)\??\s*:\s*[A-Z_a-z][\w.<>[\]|]*(?=\s*[,)=])/g, '$1') // TS parameter/variable types
    .match(/[A-Za-z_$][\w$]*|\d+|[^\s\w]/g) ?? [];
}

/** Signature as hex, or null when the body is too small to be a meaningful copy. */
export function minhash(code: string, minTokens = 60): { sig: string; bands: string[]; exact: string } | null {
  const t = tokens(code);
  if (t.length < minTokens) return null;
  const sh = new Set<number>();
  for (let i = 0; i + K <= t.length; i++) sh.add(hash32(t.slice(i, i + K).join(' ')));
  const mins = new Uint32Array(H).fill(0xffffffff);
  for (const x of sh) for (let i = 0; i < H; i++) { const v = (Math.imul(x ^ SEEDS[i]!, 0x85ebca6b) ^ (x >>> 13)) >>> 0; if (v < mins[i]!) mins[i] = v; }
  const sig = Array.from(mins, (v) => v.toString(16).padStart(8, '0')).join('');
  const bands = Array.from({ length: BANDS }, (_, b) => `b${b}:${sig.slice(b * ROWS * 8, (b + 1) * ROWS * 8)}`);
  return { sig, bands, exact: crypto.createHash('sha1').update(t.join(' ')).digest('hex') };
}

export function jaccardFromSignatures(a: string, b: string): number {
  if (!a || a.length !== b.length) return 0;
  let same = 0;
  for (let i = 0; i < a.length; i += 8) if (a.slice(i, i + 8) === b.slice(i, i + 8)) same++;
  return same / (a.length / 8);
}
