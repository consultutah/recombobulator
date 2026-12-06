// The one LLM interface every feature uses (summaries, ontology meanings, plan drafts, embeddings).
// Policies wrap every wire call: content-hash cache (re-runs don't re-bill), bounded concurrency,
// retry with exponential backoff on 429/5xx/network errors (honoring Retry-After), and a usage/cost row per call.
import { createHash } from 'node:crypto';
import { type DB, nowIso } from '../db/db.ts';
import { loadConfig } from '../settings.ts';
import { costOf, type Price } from './pricing.ts';
import * as wire from './wire.ts';
import { parseSpec, type ProviderSpec } from './vendors.ts';

export type CallKind = 'summary' | 'ontology' | 'plan' | 'test' | 'other';

export interface Llm {
  /** "vendor:model" — recorded in entries.purpose_model */
  readonly model: string;
  readonly spec: ProviderSpec;
  complete(prompt: string, opts?: { json?: boolean; kind?: CallKind; maxTokens?: number; system?: string }): Promise<string>;
  usage(): UsageTotals;
}
export interface Embedder {
  readonly model: string;
  readonly spec: ProviderSpec;
  embed(inputs: string[]): Promise<Float32Array[]>;
  usage(): UsageTotals;
}
export interface UsageTotals { provider: string; calls: number; cached: number; retries: number; failed: number; inputTokens: number; outputTokens: number; costUsd: number | null }

export interface PolicyOptions {
  db?: DB | null;
  runId?: number | null;
  concurrency?: number;
  maxRetries?: number;
  /** base backoff in ms (doubles each retry, with jitter) */
  backoffMs?: number;
  cache?: boolean;
  pricing?: Record<string, Price>;
  log?: (m: string) => void;
}

/** Bounded-concurrency gate. */
export function semaphore(n: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function policies(spec: ProviderSpec, o: PolicyOptions) {
  const cfg = loadConfig();
  const gate = semaphore(Math.max(1, o.concurrency ?? cfg.concurrency ?? (spec.vendor.wire === 'ollama' ? 1 : 4)));
  const maxRetries = o.maxRetries ?? cfg.maxRetries ?? 5;
  const backoffMs = o.backoffMs ?? 500;
  const pricing = { ...cfg.pricing, ...o.pricing };
  const totals: UsageTotals = { provider: spec.id, calls: 0, cached: 0, retries: 0, failed: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const logRow = o.db?.prepare('INSERT INTO llm_calls(run_id, at, provider, kind, cached, input_tokens, output_tokens, cost_usd, ms, retries, status) VALUES (?,?,?,?,?,?,?,?,?,?,?)');

  async function withRetry<T extends { usage: wire.Usage }>(kind: string, call: () => Promise<T>): Promise<T> {
    const t0 = Date.now();
    let attempt = 0;
    for (;;) {
      try {
        const out = await gate(call);
        const cost = out.usage.costUsd ?? costOf(spec.id, out.usage.inputTokens, out.usage.outputTokens, pricing);
        totals.calls++;
        totals.inputTokens += out.usage.inputTokens;
        totals.outputTokens += out.usage.outputTokens;
        totals.costUsd = cost === undefined || totals.costUsd === null ? null : totals.costUsd + cost;
        logRow?.run(o.runId ?? null, nowIso(), spec.id, kind, 0, out.usage.inputTokens, out.usage.outputTokens, cost ?? null, Date.now() - t0, attempt, 'ok');
        return out;
      } catch (e) {
        const retryable = e instanceof wire.WireError && e.retryable;
        if (!retryable || attempt >= maxRetries) {
          totals.failed++;
          logRow?.run(o.runId ?? null, nowIso(), spec.id, kind, 0, 0, 0, null, Date.now() - t0, attempt, `error ${e instanceof wire.WireError ? e.status : ''}`.trim());
          throw e;
        }
        const wait = Math.min(60_000, (e as wire.WireError).retryAfterMs ?? backoffMs * 2 ** attempt * (0.75 + Math.random() * 0.5));
        attempt++;
        totals.retries++;
        o.log?.(`${spec.id}: ${(e as Error).message.slice(0, 120)} — retry ${attempt}/${maxRetries} in ${Math.round(wait)} ms`);
        await sleep(wait);
      }
    }
  }
  const cacheOn = (o.cache ?? cfg.cache ?? true) && !!o.db;
  const cacheGet = cacheOn ? o.db!.prepare('SELECT response FROM llm_cache WHERE key = ?') : null;
  const cachePut = cacheOn ? o.db!.prepare('INSERT INTO llm_cache(key, provider, kind, response, created_at) VALUES (?,?,?,?,?) ON CONFLICT(key) DO UPDATE SET response = excluded.response, created_at = excluded.created_at') : null;
  const hit = (kind: string) => { totals.cached++; logRow?.run(o.runId ?? null, nowIso(), spec.id, kind, 1, 0, 0, 0, 0, 0, 'cached'); };
  return { withRetry, totals, cacheGet, cachePut, hit };
}

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function createLlm(spec: ProviderSpec, o: PolicyOptions = {}): Llm {
  const p = policies(spec, o);
  return {
    model: spec.id,
    spec,
    async complete(prompt, opts = {}) {
      const kind = opts.kind ?? 'other';
      const key = sha(JSON.stringify([spec.id, opts.json ?? false, opts.system ?? '', opts.maxTokens ?? 0, prompt]));
      const cached = p.cacheGet?.get(key) as { response: string } | undefined;
      if (cached) { p.hit(kind); return cached.response; }
      const out = await p.withRetry(kind, () => wire.complete(spec, { prompt, json: opts.json, maxTokens: opts.maxTokens, system: opts.system }));
      if (out.text.trim()) p.cachePut?.run(key, spec.id, kind, out.text, nowIso());
      return out.text;
    },
    usage: () => ({ ...p.totals }),
  };
}

export function createEmbedder(spec: ProviderSpec, o: PolicyOptions = {}): Embedder {
  // Embeddings are cached per entry in the embeddings table (keyed by content hash), so no prompt cache here.
  const p = policies(spec, { ...o, cache: false });
  return {
    model: spec.id,
    spec,
    async embed(inputs) { return (await p.withRetry('embed', () => wire.embed(spec, inputs))).vectors; },
    usage: () => ({ ...p.totals }),
  };
}

/** Resolve "vendor:model" from flag > RCB_PROVIDER > config file. Returns null for none. */
export function llmFrom(flag: string | undefined, o: PolicyOptions & { fallback?: string } = {}): Llm | null {
  const spec = parseSpec(flag ?? process.env.RCB_PROVIDER ?? loadConfig().provider ?? o.fallback);
  return spec ? createLlm(spec, o) : null;
}

export function embedderFrom(flag: string | undefined, o: PolicyOptions = {}): Embedder {
  return createEmbedder(parseSpec(flag ?? process.env.RCB_EMBED_PROVIDER ?? loadConfig().embed ?? 'ollama:embeddinggemma', 'embed')!, o);
}

export function formatUsage(u: UsageTotals): string {
  const cost = u.costUsd === null ? 'cost n/a (add pricing in recombobulator.config.json)' : `$${u.costUsd.toFixed(4)}`;
  return `${u.provider}: ${u.calls} calls, ${u.cached} cached, ${u.retries} retries, ${u.failed} failed, ${u.inputTokens} in / ${u.outputTokens} out tokens, ${cost}`;
}
