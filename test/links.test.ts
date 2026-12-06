// Cross-repo links on a purpose-built multi-repo system (test/support/link-fixture.ts): every link kind, evidence,
// secrets never stored, idempotent re-runs, and incremental re-resolution of only the changed files' links.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..', '.cache', `links-${process.pid}`);
fs.rmSync(root, { recursive: true, force: true });
process.env.RCB_DATA_DIR = path.join(root, 'data');
process.env.RCB_DB = path.join(root, 'data', 'links.db');
process.env.RCB_REPOS_DIR = path.join(root, 'data', 'repos');

const { openDb, all, get } = await import('../src/db/db.ts');
const { repoFromSpec } = await import('../src/git/source.ts');
const { indexRepo } = await import('../src/indexer.ts');
const { resolveLinks } = await import('../src/links/store.ts');
const { normPath, evalUrlExpr } = await import('../src/links/extract-http.ts');
const { matchHttp } = await import('../src/links/match.ts');
const { tableTerm } = await import('../src/links/extract-data.ts');
const { buildLinkFixture, commitChange } = await import('./support/link-fixture.ts');

const dirs = buildLinkFixture(root);
const db = openDb();
const short = (u: unknown) => String(u).replace(/^file:\/\/.*\/acme\//, '');
type L = { id: number; kind: string; fr: string; ff: string; fl: number; tr: string; tf: string; tl: number; key: string; c: number; snippet: string };
const links = (): L[] => all(db, `SELECT l.id, l.kind, l.from_repo fr, f.file_path ff, f.line fl, l.to_repo tr, t.file_path tf, t.line tl, f.key, l.confidence c, t.snippet
  FROM links l JOIN link_endpoints f ON f.id = l.from_endpoint JOIN link_endpoints t ON t.id = l.to_endpoint`).map((r) => ({ ...r, fr: short(r.fr), tr: short(r.tr) }) as unknown as L);
const has = (kind: string, from: string, to: string, key?: string) => links().find((l) => l.kind === kind && `${l.fr}:${l.ff}` === from && `${l.tr}:${l.tf}` === to && (!key || l.key === key));

test('path and URL normalization, route matching, table terms', () => {
  assert.equal(normPath('/users/:id/posts/{postId}'), '/users/{}/posts/{}');
  assert.equal(normPath('^api/items/(?P<pk>\\d+)/$'), '/api/items/{}');
  assert.equal(normPath('/blog/[slug]'), '/blog/{}');
  assert.deepEqual(evalUrlExpr('`${API_URL}/orders/${id}`'), { path: '/orders/{}', host: null });
  assert.deepEqual(evalUrlExpr('"http://shop-api/api/orders/" + orderId'), { path: '/api/orders/{}', host: 'shop-api' });
  assert.deepEqual(evalUrlExpr('f"{API}/api/orders/{order_id}"'), { path: '/api/orders/{}', host: null });
  assert.equal(evalUrlExpr("'/logo.png'"), null);
  assert.equal(matchHttp('GET /api/orders/{}', 'GET /api/orders/{}')?.confidence, 0.9);
  assert.equal(matchHttp('GET /api/orders/{}', 'POST /api/orders/{}'), null);
  assert.equal(matchHttp('GET /api/orders/{}', 'GET /api/users/{}'), null);
  assert.ok(matchHttp('GET /orders', 'GET /v1/orders')!.reason.includes('base prefix /v1'));
  assert.deepEqual(['orders', 'public."Categories"', 'order_items', 'addresses', 'status'].map(tableTerm), ['order', 'category', 'order_item', 'address', 'status']);
});

test('every link kind is found between the fixture repos, with file/line evidence', async () => {
  for (const d of Object.values(dirs)) await indexRepo(db, repoFromSpec(d));
  assert.ok(has('package', 'acme-contracts:package.json', 'shop-web:package.json', 'npm:@acme/contracts'), 'npm dependency');
  assert.ok(has('package', 'acme-contracts:', 'order-worker:requirements.txt', 'repo:acme/acme-contracts'), 'pip git dependency');
  assert.ok(has('package', 'acme-contracts:', 'admin:Gemfile', 'repo:acme/acme-contracts'), 'Gemfile github:');
  assert.ok(has('package', 'shop-api:', 'infra:.gitmodules', 'repo:acme/shop-api'), 'submodule');
  const web = has('http', 'shop-api:src/routes.ts', 'shop-web:src/api.ts', 'POST /api/orders')!;
  assert.equal(web.tl, 5);
  assert.match(web.snippet, /axios\.post\('\/api\/orders'/);
  assert.ok(has('http', 'shop-api:src/routes.ts', 'order-worker:worker.py', 'GET /api/orders/{}'), 'python requests f-string');
  assert.ok(has('http', 'shop-api:src/routes.ts', 'billing:src/main/java/com/acme/billing/InvoiceController.java', 'GET /api/orders/{}'), 'RestTemplate with concatenation');
  assert.ok(has('http', 'shop-api:src/routes.ts', 'admin:app/services/orders_client.rb', 'GET /api/orders'), 'Faraday');
  assert.ok(has('http', 'billing:src/main/java/com/acme/billing/InvoiceController.java', 'shop-web:src/api.ts', 'GET /invoices/{}'), 'Spring route ← fetch');
  assert.ok(has('contract', 'acme-contracts:openapi.yaml', 'shop-api:src/routes.ts', 'openapi:GET /api/orders/{}'), 'route implements OpenAPI op');
  assert.ok(has('contract', 'acme-contracts:proto/cart.proto', 'cartservice:Services/CartServiceImpl.cs', 'grpc:CartService'), 'proto ← C# server');
  assert.ok(has('contract', 'acme-contracts:graphql/schema.graphql', 'shop-web:src/api.ts', 'graphql:Query.orders'), 'GraphQL operation');
  assert.ok(has('contract', 'acme-contracts:schema/order.schema.json', 'order-worker:worker.py'), 'JSON Schema $id');
  assert.ok(has('rpc', 'cartservice:Services/CartServiceImpl.cs', 'shop-api:src/cart.ts', 'grpc:CartService'), 'gRPC client → server');
  const data = links().find((l) => l.kind === 'data' && l.ff === 'migrations/001_init.sql' && l.tr === 'order-worker')!;
  assert.ok(data, 'migration table used by worker SQL');
  const detail = JSON.parse(String(get(db, 'SELECT detail FROM links WHERE id = ?', data.id)!.detail));
  assert.equal(detail.term, 'order');
  assert.ok(detail.from_columns.includes('total_cents'));
  assert.ok(has('message', 'shop-api:src/orders.ts', 'order-worker:worker.py', 'topic:order.created'), 'Kafka');
  assert.ok(has('message', 'shop-api:src/orders.ts', 'billing:src/main/java/com/acme/billing/InvoiceController.java', 'topic:order.created'), '@KafkaListener');
  assert.ok(has('message', 'shop-api:src/orders.ts', 'order-worker:worker.py', 'topic:cache.invalidate'), 'Redis pub/sub');
  assert.ok(has('message', 'order-worker:worker.py', 'shop-api:src/receipts.ts', 'topic:$RECEIPTS_QUEUE_URL'), 'SQS via shared env var');
  assert.ok(has('config', 'infra:docker-compose.yml', 'shop-web:src/api.ts', 'env:ORDERS_API_URL'), 'env set in compose, read in code');
  assert.ok(has('config', 'infra:k8s/cart.yaml', 'shop-api:src/cart.ts', 'svc:cartservice'), 'k8s Service ← URL host');
  assert.ok(has('config', 'shop-api:', 'billing:src/main/java/com/acme/billing/InvoiceController.java', 'svc:shopapi'), 'URL host = repo name');
  const copy = links().find((l) => l.kind === 'copy')!;
  assert.deepEqual([copy.ff, copy.tf].sort(), ['scripts/money.js', 'src/money.ts']);
  const kinds = new Set(links().map((l) => l.kind));
  assert.deepEqual([...kinds].sort(), ['config', 'contract', 'copy', 'data', 'http', 'message', 'package', 'rpc']);
});

test('impact_of: a route, a table and a handler name reach the repos that depend on them', async () => {
  const { impactOf } = await import('../src/links/query.ts');
  const r = impactOf(db, { repo: 'shop-api', target: 'GET /api/orders/:id' });
  assert.deepEqual([...new Set(r.affected.filter((a) => a.kind === 'http').map((a) => short(a.repo)))].sort(), ['billing', 'order-worker', 'shop-web']);
  assert.ok(r.affected.some((a) => a.kind === 'contract' && short(a.repo) === 'acme-contracts' && a.direction === 'this depends on them'));
  const t = impactOf(db, { repo: 'shop-api', target: 'orders' });
  assert.ok(t.affected.some((a) => a.kind === 'data' && short(a.repo) === 'order-worker' && a.file === 'worker.py'));
  const h = impactOf(db, { repo: 'shop-api', target: 'getOrder' });
  assert.ok(h.affected.some((a) => short(a.repo) === 'order-worker'), 'route handler name resolves to its route');
});

test('trace: screen → API call → server route → handler → table and topic → other repos', async () => {
  const { trace } = await import('../src/links/query.ts');
  const t = trace(db, { screen: 'Checkout', repo: 'shop-web' });
  assert.ok(t.files_scanned.includes('src/api.ts'), 'follows the import of ../api');
  const kinds = t.steps.map((x) => `${x.kind} ${short(x.repo)}`);
  assert.ok(kinds.includes('http shop-api'), t.text);
  assert.ok(t.steps.some((x) => x.kind === 'handler' && x.at === 'src/orders.ts'), t.text);
  assert.ok(t.steps.some((x) => x.kind === 'data' && x.what.includes('table:order')), t.text);
  assert.ok(t.steps.some((x) => x.kind === 'message' && short(x.repo) === 'order-worker'), t.text);
});

test('plan_build pulls in linked code from other repos', async () => {
  const { planBuild } = await import('../src/plan.ts');
  const p = await planBuild(db, 'order checkout listOrders createOrder', { limit: 6 });
  assert.ok(p.linked.length > 0, 'linked section present');
  assert.match(p.markdown, /## Linked code in other repos/);
});

test('env endpoints store names only, never values', () => {
  const rows = all(db, "SELECT snippet FROM link_endpoints WHERE kind = 'config' AND key LIKE 'env:%' AND repo_uri LIKE '%/infra'");
  assert.ok(rows.some((r) => r.snippet === 'STRIPE_SECRET_KEY='));
  assert.ok(!all(db, 'SELECT snippet, meta FROM link_endpoints').some((r) => /sk_test|replace_me/.test(`${r.snippet}${r.meta}`)));
});

test('re-running is idempotent: same links, same ids', async () => {
  const before = links().map((l) => l.id).sort();
  for (const d of Object.values(dirs)) assert.equal((await indexRepo(db, repoFromSpec(d))).mode, 'noop');
  assert.equal(resolveLinks(db).links, 0);
  assert.deepEqual(links().map((l) => l.id).sort(), before);
});

test('incremental: a changed route re-resolves only its own links; other links keep their ids', async () => {
  const untouched = links().filter((l) => l.ff !== 'src/routes.ts' && l.tf !== 'src/routes.ts').map((l) => l.id).sort();
  const routes = fs.readFileSync(path.join(dirs['shop-api']!, 'src/routes.ts'), 'utf8').replace("app.get('/api/orders/:id'", "app.get('/api/v2/orders/:id'");
  commitChange(dirs['shop-api']!, 'src/routes.ts', routes);
  const s = await indexRepo(db, repoFromSpec(dirs['shop-api']!));
  assert.deepEqual(s.changedFiles, ['src/routes.ts']);
  assert.ok(!has('http', 'shop-api:src/routes.ts', 'order-worker:worker.py', 'GET /api/orders/{}'), 'old route link gone');
  assert.ok(has('http', 'shop-api:src/routes.ts', 'order-worker:worker.py', 'GET /api/v2/orders/{}') === undefined, 'worker still calls the old path, so no new link');
  assert.ok(has('http', 'shop-api:src/routes.ts', 'shop-web:src/api.ts', 'POST /api/orders'), 'unchanged route in the same file is re-linked');
  assert.deepEqual(links().filter((l) => untouched.includes(l.id)).map((l) => l.id).sort(), untouched, 'links not touching the file keep their ids');
});

test('incremental: deleting a file removes its links; a links_version bump re-extracts and converges', async () => {
  commitChange(dirs['shop-api']!, 'src/money.ts', null);
  await indexRepo(db, repoFromSpec(dirs['shop-api']!));
  assert.equal(links().filter((l) => l.kind === 'copy').length, 0);
  const n = links().length;
  db.prepare("UPDATE repos SET links_version = NULL WHERE uri LIKE '%/order-worker'").run();
  const s = await indexRepo(db, repoFromSpec(dirs['order-worker']!));
  assert.equal(s.relinked, true);
  assert.equal(links().length, n);
});

test('DDL in code strings makes the repo own the table; root paths never match; page routes stay local', async () => {
  const { dataEndpoints } = await import('../src/links/extract-data.ts');
  const facts = { symbols: [], screens: [] } as unknown as Parameters<typeof dataEndpoints>[3];
  const eps = dataEndpoints('src/lib/db.ts', 'db.exec(`\n  CREATE TABLE IF NOT EXISTS users (\n    id TEXT PRIMARY KEY,\n    email TEXT NOT NULL\n  )`);\nconst r = db.prepare("SELECT * FROM users WHERE id = ?");', 'typescript', facts);
  const prov = eps.find((e) => e.role === 'provides');
  assert.equal(prov?.key, 'table:user');
  assert.equal(prov?.line, 2);
  assert.deepEqual((prov?.meta as { columns: string[] }).columns, ['id', 'email']);
  assert.ok(eps.some((e) => e.role === 'uses' && e.key === 'table:user'));
  assert.equal(matchHttp('GET /', 'GET /'), null);
});
