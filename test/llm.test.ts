// Provider layer behavior: every vendor's wire format against a local mock, plus retry, concurrency,
// cache, usage/cost logging and key hygiene. Live Ollama is exercised when it is running.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startMockLlm } from './support/mock-llm.ts';

const root = path.resolve(import.meta.dirname, '..');
const work = path.join(root, '.cache', `test-llm-${process.pid}`);
fs.rmSync(work, { recursive: true, force: true });
fs.mkdirSync(work, { recursive: true });
process.env.RCB_DATA_DIR = work;
process.env.RCB_DB = path.join(work, 'llm.db');
process.env.RCB_CONFIG = path.join(work, 'none.json');

const mock = await startMockLlm();
const FAKE = 'sk-test-DO-NOT-LEAK-0123456789';
for (const v of ['anthropic', 'openai', 'xai', 'openrouter', 'compat']) process.env[`RCB_${v.toUpperCase()}_BASE_URL`] = `${mock.url}/${v}`;
for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'XAI_API_KEY', 'OPENROUTER_API_KEY']) process.env[k] = FAKE;
delete process.env.RCB_COMPAT_API_KEY;

const { openDb, all } = await import('../src/db/db.ts');
const { createLlm, createEmbedder, semaphore } = await import('../src/llm/client.ts');
const { parseSpec } = await import('../src/llm/vendors.ts');
const { summarize } = await import('../src/purpose/summarize.ts');
const db = openDb();
test.after(() => mock.close());

const SPECS = ['anthropic:claude-haiku-4-5', 'openai:gpt-5-mini', 'xai:grok-4-fast-non-reasoning', 'openrouter:anthropic/claude-haiku-4.5', 'compat:local-model'];

test('parseSpec: vendor:model with colons and slashes, bare vendor defaults, none', () => {
  assert.equal(parseSpec('ollama:qwen2.5-coder:3b')!.model, 'qwen2.5-coder:3b');
  assert.equal(parseSpec('openrouter:meta-llama/llama-3.3-70b-instruct')!.model, 'meta-llama/llama-3.3-70b-instruct');
  assert.equal(parseSpec('anthropic')!.id, 'anthropic:claude-haiku-4-5');
  assert.equal(parseSpec('none'), null);
  assert.throws(() => parseSpec('gemini:pro'), /Unknown provider vendor/);
  assert.throws(() => parseSpec('anthropic:x', 'embed'), /no embeddings/);
});

for (const id of SPECS) {
  test(`${id}: speaks the vendor wire format and logs tokens`, async () => {
    const before = mock.calls.length;
    const llm = createLlm(parseSpec(id)!, { db, cache: false });
    const out = await llm.complete('### 1: function add in math.ts\nreturn a + b', { json: true, kind: 'summary' });
    assert.match(out, /Mock summary of function add/);
    const call = mock.calls[before]!;
    assert.equal(call.vendor, id.split(':')[0]);
    assert.equal(call.body.model, id.slice(id.indexOf(':') + 1));
    if (id.startsWith('anthropic')) assert.equal(call.path, '/v1/messages');
    else assert.equal(call.path, '/chat/completions');
    if (id.startsWith('openai') || id.startsWith('xai')) assert.deepEqual(call.body.response_format, { type: 'json_object' });
    if (!id.startsWith('compat')) assert.ok(call.hasAuth, 'auth header sent');
    const u = llm.usage();
    assert.equal(u.calls, 1);
    assert.ok(u.inputTokens > 0 && u.outputTokens === 20);
    if (id.startsWith('openrouter')) assert.equal(u.costUsd, 0.000123); // vendor-reported cost wins
    if (id.startsWith('compat')) assert.equal(u.costUsd, null); // unknown price → null, not a made-up number
  });
}

test('429 and 5xx are retried with backoff; 4xx is not', async () => {
  const llm = createLlm(parseSpec('xai:grok-4-fast-non-reasoning')!, { db, cache: false, backoffMs: 5 });
  mock.failNext('xai', 2, 429);
  assert.match(await llm.complete('hello'), /ok/);
  mock.failNext('xai', 1, 503);
  assert.match(await llm.complete('hello again'), /ok/);
  assert.equal(llm.usage().retries, 3);
  mock.failNext('xai', 1, 400);
  await assert.rejects(llm.complete('bad'), /400/);
  assert.equal(llm.usage().failed, 1);
});

test('concurrency is bounded by the provider semaphore', async () => {
  mock.delayMs = 40;
  mock.maxInFlight = 0;
  const llm = createLlm(parseSpec('openai:gpt-5-mini')!, { db, cache: false, concurrency: 3 });
  await Promise.all(Array.from({ length: 10 }, (_, i) => llm.complete(`prompt ${i}`)));
  mock.delayMs = 0;
  assert.equal(mock.maxInFlight, 3);
  let active = 0, peak = 0;
  const gate = semaphore(2);
  await Promise.all(Array.from({ length: 6 }, () => gate(async () => { active++; peak = Math.max(peak, active); await new Promise((r) => setTimeout(r, 5)); active--; })));
  assert.equal(peak, 2);
});

test('identical prompts hit the content-hash cache and are not re-billed', async () => {
  const before = mock.calls.length;
  const a = createLlm(parseSpec('anthropic:claude-haiku-4-5')!, { db });
  await a.complete('cache me', { kind: 'summary' });
  const b = createLlm(parseSpec('anthropic:claude-haiku-4-5')!, { db }); // a later run
  await b.complete('cache me', { kind: 'summary' });
  assert.equal(mock.calls.length - before, 1);
  assert.equal(b.usage().cached, 1);
  assert.equal(b.usage().calls, 0);
  const rows = all(db, "SELECT cached, cost_usd FROM llm_calls WHERE provider = 'anthropic:claude-haiku-4-5' AND kind = 'summary' ORDER BY id DESC LIMIT 2");
  assert.deepEqual(rows.map((r) => Number(r.cached)), [1, 0]);
  assert.ok(Number(rows[1]!.cost_usd) > 0, 'priced from the table');
});

test('embeddings: openai/openrouter wire, normalized, in input order', async () => {
  for (const id of ['openai:text-embedding-3-small', 'openrouter:openai/text-embedding-3-small']) {
    const e = createEmbedder(parseSpec(id, 'embed')!, { db });
    const [v1, v2] = await e.embed(['alpha', 'beta']);
    assert.equal(v1!.length, 8);
    assert.ok(Math.abs(v1!.reduce((s, x) => s + x * x, 0) - 1) < 1e-5);
    assert.notDeepEqual(Array.from(v1!), Array.from(v2!));
  }
});

test('summarize end-to-end through a vendor: purposes written with provider id', async () => {
  db.prepare("INSERT INTO repos(uri, owner, name, clone_url) VALUES ('r', 'o', 'r', 'file:///r')").run();
  db.prepare("INSERT INTO entries(key, indexed_at, repo_uri, file_path, symbol_name, kind, code, content_hash, purpose, purpose_source) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run('r|function|a.ts||add', new Date().toISOString(), 'r', 'a.ts', 'add', 'function', 'function add(a,b){return a+b}', 'h1', 'add', 'heuristic');
  const llm = createLlm(parseSpec('openrouter:anthropic/claude-haiku-4.5')!, { db });
  const s = await summarize(db, llm, { limit: 10 });
  assert.equal(s.summarized, 1);
  const row = all(db, "SELECT purpose, purpose_source, purpose_model FROM entries WHERE key = 'r|function|a.ts||add'")[0]!;
  assert.equal(row.purpose_source, 'llm');
  assert.equal(row.purpose_model, 'openrouter:anthropic/claude-haiku-4.5');
});

test('missing key gives an actionable error naming the env var; key values never logged', async () => {
  const saved = process.env.XAI_API_KEY;
  delete process.env.XAI_API_KEY;
  await assert.rejects(createLlm(parseSpec('xai:grok-4')!, { cache: false }).complete('x'), /needs XAI_API_KEY/);
  process.env.XAI_API_KEY = saved;
  const dump = JSON.stringify(all(db, 'SELECT * FROM llm_calls')) + JSON.stringify(all(db, 'SELECT * FROM llm_cache')) + JSON.stringify(mock.calls);
  assert.ok(!dump.includes(FAKE));
});

test('live Ollama (skipped when not running)', async (t) => {
  const up = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
  if (!up) return t.skip('ollama not running');
  const tags = (await (await fetch('http://127.0.0.1:11434/api/tags')).json()) as { models: Array<{ name: string }> };
  const chat = tags.models.find((m) => !/embed/.test(m.name));
  const emb = tags.models.find((m) => /embed/.test(m.name));
  if (chat) {
    const llm = createLlm(parseSpec(`ollama:${chat.name}`)!, { db, cache: false });
    const out = await llm.complete('Reply with JSON {"ok": true}', { json: true, maxTokens: 50 });
    assert.match(out, /ok/);
    assert.ok(llm.usage().inputTokens > 0);
  }
  if (emb) {
    const [v] = await createEmbedder(parseSpec(`ollama:${emb.name.replace(/:latest$/, '')}`, 'embed')!, {}).embed(['hello']);
    assert.ok(v!.length > 100);
  }
});
