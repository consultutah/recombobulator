// One function per wire format. Each returns text plus token usage; errors carry the HTTP status and
// Retry-After so the policy layer can decide whether to retry. Keys go only into request headers.
import { spawn } from 'node:child_process';
import { apiKeyOf, baseUrlOf, type ProviderSpec } from './vendors.ts';

export interface Usage { inputTokens: number; outputTokens: number; costUsd?: number }
export interface Completion { text: string; usage: Usage }
export interface Embeddings { vectors: Float32Array[]; usage: Usage }
export interface CompleteRequest { prompt: string; json?: boolean; maxTokens?: number; system?: string }

export class WireError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | undefined;
  constructor(message: string, status: number, retryAfterMs?: number) {
    super(message);
    this.status = status;
    this.retryAfterMs = retryAfterMs;
  }
  get retryable(): boolean { return this.status === 0 || this.status === 408 || this.status === 409 || this.status === 429 || this.status >= 500; }
}

const TIMEOUT_MS = Number(process.env.RCB_LLM_TIMEOUT_MS ?? 180_000);

async function postJson(url: string, headers: Record<string, string>, body: unknown): Promise<unknown> {
  let res: Response;
  try {
    res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new WireError(`network error calling ${new URL(url).host}: ${(e as Error).message}`, 0);
  }
  const text = await res.text();
  if (!res.ok) {
    const ra = res.headers.get('retry-after');
    const retryAfterMs = ra ? (Number.isFinite(Number(ra)) ? Number(ra) * 1000 : Math.max(0, Date.parse(ra) - Date.now())) : undefined;
    throw new WireError(`${new URL(url).host} ${res.status}: ${text.slice(0, 400)}`, res.status, retryAfterMs);
  }
  try { return JSON.parse(text); } catch { throw new WireError(`${new URL(url).host} returned non-JSON: ${text.slice(0, 200)}`, 502); }
}

const JSON_HINT = '\n\nRespond with a single JSON object and nothing else.';

export async function complete(spec: ProviderSpec, req: CompleteRequest): Promise<Completion> {
  const { vendor, model } = spec;
  const maxTokens = req.maxTokens ?? 2048;
  switch (vendor.wire) {
    case 'anthropic': {
      const key = apiKeyOf(vendor)!;
      const body = (await postJson(`${baseUrlOf(vendor)}/v1/messages`, { 'x-api-key': key, 'anthropic-version': '2023-06-01' }, {
        model, max_tokens: maxTokens, temperature: 0.1, ...(req.system ? { system: req.system } : {}),
        messages: [{ role: 'user', content: req.prompt + (req.json ? JSON_HINT : '') }],
      })) as { content?: Array<{ type: string; text?: string }>; usage?: { input_tokens?: number; output_tokens?: number } };
      return { text: (body.content ?? []).filter((c) => c.type === 'text').map((c) => c.text ?? '').join(''), usage: { inputTokens: body.usage?.input_tokens ?? 0, outputTokens: body.usage?.output_tokens ?? 0 } };
    }
    case 'openai-chat': {
      const key = apiKeyOf(vendor);
      const messages = [...(req.system ? [{ role: 'system', content: req.system }] : []), { role: 'user', content: req.prompt + (req.json ? JSON_HINT : '') }];
      const params = vendor.openaiStyleParams ? { max_completion_tokens: maxTokens } : { max_tokens: maxTokens, temperature: 0.1 };
      const body = (await postJson(`${baseUrlOf(vendor)}/chat/completions`, { ...(key ? { authorization: `Bearer ${key}` } : {}), ...vendor.extraHeaders }, {
        model, messages, ...params,
        ...(req.json && vendor.jsonMode ? { response_format: { type: 'json_object' } } : {}),
        ...(vendor.id === 'openrouter' ? { usage: { include: true } } : {}),
      })) as { choices?: Array<{ message?: { content?: string | null } }>; usage?: { prompt_tokens?: number; completion_tokens?: number; cost?: number } };
      return { text: body.choices?.[0]?.message?.content ?? '', usage: { inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: body.usage?.completion_tokens ?? 0, ...(typeof body.usage?.cost === 'number' ? { costUsd: body.usage.cost } : {}) } };
    }
    case 'ollama': {
      const body = (await postJson(`${baseUrlOf(vendor)}/api/chat`, {}, {
        model, stream: false, format: req.json ? 'json' : undefined, options: { temperature: 0.1, num_ctx: 8192, num_predict: maxTokens },
        messages: [...(req.system ? [{ role: 'system', content: req.system }] : []), { role: 'user', content: req.prompt }],
      })) as { message?: { content?: string }; prompt_eval_count?: number; eval_count?: number };
      return { text: body.message?.content ?? '', usage: { inputTokens: body.prompt_eval_count ?? 0, outputTokens: body.eval_count ?? 0, costUsd: 0 } };
    }
    case 'cli':
      return { text: await runCli(model, req.prompt + (req.json ? JSON_HINT : '')), usage: { inputTokens: 0, outputTokens: 0 } };
  }
}

export async function embed(spec: ProviderSpec, inputs: string[]): Promise<Embeddings> {
  const { vendor, model } = spec;
  if (vendor.wire === 'ollama') {
    const body = (await postJson(`${baseUrlOf(vendor)}/api/embed`, {}, { model, input: inputs })) as { embeddings: number[][]; prompt_eval_count?: number };
    return { vectors: body.embeddings.map((e) => normalize(Float32Array.from(e))), usage: { inputTokens: body.prompt_eval_count ?? 0, outputTokens: 0, costUsd: 0 } };
  }
  if (vendor.wire === 'openai-chat' && vendor.embeddings) {
    const key = apiKeyOf(vendor);
    const body = (await postJson(`${baseUrlOf(vendor)}/embeddings`, { ...(key ? { authorization: `Bearer ${key}` } : {}), ...vendor.extraHeaders }, { model, input: inputs })) as { data: Array<{ embedding: number[]; index?: number }>; usage?: { prompt_tokens?: number; cost?: number } };
    const data = [...body.data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    return { vectors: data.map((d) => normalize(Float32Array.from(d.embedding))), usage: { inputTokens: body.usage?.prompt_tokens ?? 0, outputTokens: 0, ...(typeof body.usage?.cost === 'number' ? { costUsd: body.usage.cost } : {}) } };
  }
  throw new Error(`${vendor.label} has no embeddings endpoint`);
}

export function normalize(vec: Float32Array): Float32Array {
  let n = 0;
  for (const x of vec) n += x * x;
  n = Math.sqrt(n) || 1;
  for (let i = 0; i < vec.length; i++) vec[i]! /= n;
  return vec;
}

function runCli(command: string, prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('close', (code) => (code === 0 ? resolve(out) : reject(new WireError(`${command.split(/\s+/)[0]} exited ${code}: ${err.slice(0, 500)}`, 1))));
    child.stdin.end(prompt);
  });
}
