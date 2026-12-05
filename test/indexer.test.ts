// Behavior tests against a throwaway git repo: what a user of the CLI/MCP can observe in the DB.
// Run: npm test   (uses .cache/test-* on the project drive, never the real index)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const work = path.join(root, '.cache', `test-${process.pid}`);
fs.rmSync(work, { recursive: true, force: true });
process.env.RCB_DATA_DIR = path.join(work, 'data');
process.env.RCB_DB = path.join(work, 'data', 'test.db');
process.env.RCB_REPOS_DIR = path.join(work, 'data', 'repos'); // never reuse the real clones

const { openDb, all, get } = await import('../src/db/db.ts');
const { repoFromSpec } = await import('../src/git/source.ts');
const { indexRepo } = await import('../src/indexer.ts');
const { buildOntology } = await import('../src/ontology/extract.ts');

const repoDir = path.join(work, 'demo-app');
const git = (...args: string[]) => execFileSync('git', ['-C', repoDir, ...args], { stdio: 'pipe' }).toString().trim();
const write = (p: string, s: string) => { fs.mkdirSync(path.dirname(path.join(repoDir, p)), { recursive: true }); fs.writeFileSync(path.join(repoDir, p), s); };
const commit = (msg: string) => { git('add', '-A'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', msg); return git('rev-parse', 'HEAD'); };

fs.mkdirSync(repoDir, { recursive: true });
git('init', '-q', '-b', 'main');
write('README.md', '# Demo\n\nA demo shop used to test incremental indexing.\n');
write('server/models/user.ts', '/** A shop customer account. */\nexport interface User { id: string; email: string; passwordHash: string; role: string }\nexport function findUser(id: string): User | null { return null }\n');
write('mobile/Models/User.swift', 'import Foundation\nstruct User { var id: String\n var nickname: String\n var avatarURL: URL\n var streakDays: Int }\n');
write('web/pages/Checkout.tsx', `export default function CheckoutPage({ user, flags }) {
  if (!user) return <Login />;
  return <form>
    <input name="email" required disabled={user.isGuest} />
    {flags.giftCards && <input name="giftCard" />}
    {user.isAdmin ? <button>Refund</button> : <button disabled={!user.cart}>Pay</button>}
  </form>;
}\n`);
write('db/schema.sql', 'CREATE TABLE orders (\n  id TEXT PRIMARY KEY,\n  user_id TEXT NOT NULL,\n  total_cents INTEGER\n);\n');
const c1 = commit('initial');

const db = openDb();
const repo = repoFromSpec(repoDir);

test('full index writes repo/file/class/function rows, screens, fields and rules', async () => {
  const s = await indexRepo(db, repo);
  assert.equal(s.mode, 'full');
  assert.equal(s.to, c1);
  const kinds = Object.fromEntries(all(db, 'SELECT kind, count(*) n FROM entries GROUP BY kind').map((r) => [r.kind, Number(r.n)]));
  assert.equal(kinds.repo, 1);
  assert.equal(kinds.file, 5);
  assert.ok(kinds.class! >= 3, 'User (ts), User (swift), orders (sql)');
  const repoRow = get(db, "SELECT purpose, file_path, class_name, symbol_name FROM entries WHERE kind = 'repo'")!;
  assert.match(String(repoRow.purpose), /demo shop/);
  assert.equal(repoRow.file_path, null);
  const doc = get(db, "SELECT purpose, purpose_source FROM entries WHERE class_name = 'User' AND language = 'typescript'")!;
  assert.equal(doc.purpose_source, 'docstring');
  const rules = all(db, "SELECT f.name, c.effect, c.expression FROM field_conditions c JOIN fields f ON f.id = c.field_id JOIN screens s ON s.id = f.screen_id WHERE s.name = 'CheckoutPage'").map((r) => `${r.name}:${r.effect}:${r.expression}`);
  for (const want of ['email:disabled:user.isGuest', 'email:required:true', 'giftCard:shown:flags.giftCards', 'Refund:shown:user.isAdmin', 'Pay:shown:!user.isAdmin', 'Pay:disabled:!user.cart', 'email:shown:user'])
    assert.ok(rules.includes(want), `missing rule ${want} in ${rules.join(', ')}`);
});

test('incremental update touches only changed files and keeps purposes of unchanged symbols', async () => {
  db.prepare("UPDATE entries SET purpose = 'LLM: finds a user', purpose_source = 'llm', purpose_model = 'test', purpose_hash = content_hash WHERE symbol_name = 'findUser'").run();
  db.prepare("UPDATE entries SET purpose = 'LLM: shop customer', purpose_source = 'llm', purpose_model = 'test', purpose_hash = content_hash WHERE class_name = 'User' AND kind = 'class' AND language = 'typescript'").run();
  write('server/models/user.ts', '/** A shop customer account. */\nexport interface User { id: string; email: string; passwordHash: string; role: string; tenantId: string }\nexport function findUser(id: string): User | null { return null }\n');
  fs.rmSync(path.join(repoDir, 'db/schema.sql'));
  const c2 = commit('add tenant, drop schema');
  const before = Number(get(db, 'SELECT count(*) n FROM entries')!.n);
  const s = await indexRepo(db, repo);
  assert.equal(s.mode, 'incremental');
  assert.equal(s.from, c1);
  assert.equal(s.to, c2);
  assert.deepEqual(s.changedFiles.sort(), ['-db/schema.sql', 'server/models/user.ts']);
  assert.equal(s.filesParsed, 1);
  const fn = get(db, "SELECT purpose, purpose_source FROM entries WHERE symbol_name = 'findUser'")!;
  assert.equal(fn.purpose, 'LLM: finds a user', 'unchanged symbol keeps its LLM purpose');
  const cls = get(db, "SELECT purpose_source, members FROM entries WHERE class_name = 'User' AND kind = 'class' AND language = 'typescript'")!;
  assert.notEqual(cls.purpose_source, 'llm', 'changed symbol loses its stale LLM purpose');
  assert.match(String(cls.members), /tenantId/);
  assert.equal(get(db, "SELECT count(*) n FROM entries WHERE file_path = 'db/schema.sql'")!.n, 0);
  assert.equal(Number(get(db, 'SELECT count(*) n FROM entries')!.n), before - 2, 'schema.sql file row + orders table row removed');
});

test('rerun is a no-op and --full converges to the same rows', async () => {
  const snapshot = all(db, 'SELECT key, content_hash, purpose FROM entries ORDER BY key');
  assert.equal((await indexRepo(db, repo)).mode, 'noop');
  const full = await indexRepo(db, repo, { full: true });
  assert.equal(full.entriesAdded + full.entriesChanged + full.entriesRemoved, 0);
  assert.deepEqual(all(db, 'SELECT key, content_hash, purpose FROM entries ORDER BY key'), snapshot);
});

test('ontology flags a term whose meaning differs between parts of the system', async () => {
  const o = await buildOntology(db);
  assert.ok(o.terms >= 1);
  const user = get(db, "SELECT has_variation, n_senses, summary FROM terms WHERE term = 'user'")!;
  assert.equal(user.has_variation, 1);
  assert.equal(user.n_senses, 2);
  assert.match(String(user.summary), /demo-app\/server:data/);
  assert.match(String(user.summary), /demo-app\/mobile:data/);
  assert.match(String(user.summary), /nickname|streakdays/);
});

test.after(() => { db.close(); fs.rmSync(work, { recursive: true, force: true }); });
