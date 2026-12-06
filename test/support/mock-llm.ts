// A local HTTP server that speaks each vendor's wire format, so provider code is verified without real keys.
// Mount points: /anthropic/v1/messages, /<vendor>/chat/completions, /<vendor>/embeddings.
// It validates the request shape per vendor and records calls (auth header PRESENCE only, never values).
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface MockCall { vendor: string; path: string; hasAuth: boolean; headers: Record<string, string | string[] | undefined>; body: Record<string, unknown> }
export interface MockLlm {
  url: string;
  calls: MockCall[];
  /** respond with this status for the next n calls to a vendor (429 includes Retry-After: 0) */
  failNext(vendor: string, n: number, status?: number): void;
  /** milliseconds each response is delayed (to observe concurrency) */
  delayMs: number;
  maxInFlight: number;
  close(): Promise<void>;
}

/** Answers summarize-style prompts ("### 1: ...") with {"1": "...", ...}; anything else with {"ok": true}. */
function answer(prompt: string): string {
  const items = [...prompt.matchAll(/^### (\d+): (.+)$/gm)];
  if (items.length) return JSON.stringify(Object.fromEntries(items.map((m) => [m[1], `Mock summary of ${m[2]!.slice(0, 60)}.`])));
  return JSON.stringify({ ok: true });
}

const vec = (text: string) => Array.from({ length: 8 }, (_, i) => ((text.charCodeAt(i % Math.max(1, text.length)) || 1) % 17) + i);

export async function startMockLlm(): Promise<MockLlm> {
  const failures = new Map<string, { n: number; status: number }>();
  let inFlight = 0;
  const mock: MockLlm = {
    url: '', calls: [], delayMs: 0, maxInFlight: 0,
    failNext(vendor, n, status = 429) { failures.set(vendor, { n, status }); },
    close: () => new Promise((r) => server.close(() => r())),
  };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
    const [, vendor = '', ...rest] = (req.url ?? '').split('/');
    const route = '/' + rest.join('/');
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(payload)); };
    const hasAuth = vendor === 'anthropic' ? typeof req.headers['x-api-key'] === 'string' : /^Bearer \S+/.test(String(req.headers.authorization ?? ''));
    mock.calls.push({ vendor, path: route, hasAuth, headers: { ...req.headers, authorization: req.headers.authorization ? '[present]' : undefined, 'x-api-key': req.headers['x-api-key'] ? '[present]' : undefined }, body });
    inFlight++;
    mock.maxInFlight = Math.max(mock.maxInFlight, inFlight);
    try {
      if (mock.delayMs) await new Promise((r) => setTimeout(r, mock.delayMs));
      const f = failures.get(vendor);
      if (f && f.n > 0) { f.n--; return send(f.status, { error: { message: 'mock failure' } }, f.status === 429 ? { 'retry-after': '0' } : {}); }
      if (vendor !== 'compat' && !hasAuth) return send(401, { error: { message: 'missing auth' } });
      if (vendor === 'anthropic' && route === '/v1/messages') {
        if (req.headers['anthropic-version'] !== '2023-06-01' || typeof body.max_tokens !== 'number' || !Array.isArray(body.messages)) return send(400, { error: { message: 'bad anthropic request' } });
        const prompt = String((body.messages as Array<{ content: string }>)[0]?.content ?? '');
        return send(200, { id: 'msg_mock', type: 'message', role: 'assistant', model: body.model, content: [{ type: 'text', text: answer(prompt) }], stop_reason: 'end_turn', usage: { input_tokens: Math.ceil(prompt.length / 4), output_tokens: 20 } });
      }
      if (route === '/chat/completions') {
        if (!Array.isArray(body.messages)) return send(400, { error: { message: 'messages required' } });
        if (vendor === 'openai' && ('max_tokens' in body || 'temperature' in body)) return send(400, { error: { message: 'Unsupported parameter: max_tokens/temperature for this model' } });
        if (vendor === 'openrouter' && !req.headers['x-title']) return send(400, { error: { message: 'mock expects X-Title' } });
        const msgs = body.messages as Array<{ role: string; content: string }>;
        const prompt = msgs[msgs.length - 1]?.content ?? '';
        const usage: Record<string, number> = { prompt_tokens: Math.ceil(prompt.length / 4), completion_tokens: 20, total_tokens: Math.ceil(prompt.length / 4) + 20 };
        if (vendor === 'openrouter') usage.cost = 0.000123;
        return send(200, { id: 'chatcmpl-mock', object: 'chat.completion', model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: answer(prompt) }, finish_reason: 'stop' }], usage });
      }
      if (route === '/embeddings') {
        const input = Array.isArray(body.input) ? (body.input as string[]) : [String(body.input)];
        return send(200, { object: 'list', model: body.model, data: input.map((t, index) => ({ object: 'embedding', index, embedding: vec(t) })).reverse(), usage: { prompt_tokens: input.join(' ').length / 4 | 0, total_tokens: 0 } });
      }
      return send(404, { error: { message: `no mock route ${vendor}${route}` } });
    } finally { inFlight--; }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  mock.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return mock;
}
