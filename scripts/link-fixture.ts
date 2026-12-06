// Builds the 8-repo "acme" cross-repo link fixture (test/support/link-fixture.ts) under data/fixtures/links and indexes it
// into data/fixtures/links.db, for demos and UI screenshots:  RCB_DB=data/fixtures/links.db ./bin/rcb.ts ui
import fs from 'node:fs';
import path from 'node:path';

// --into-current-db: add the fixture repos to $RCB_DB instead (scripts/verify.sh uses this so MCP/UI checks see links).
const into = process.argv.includes('--into-current-db');
const root = into ? path.resolve(process.env.RCB_DATA_DIR ?? 'data', 'link-fixture') : path.resolve(import.meta.dirname, '..', 'data', 'fixtures', 'links');
fs.rmSync(root, { recursive: true, force: true });
if (!into) {
  process.env.RCB_DB = path.join(root, '..', 'links.db');
  for (const f of ['', '-wal', '-shm']) fs.rmSync(process.env.RCB_DB + f, { force: true });
}
process.env.RCB_REPOS_DIR = path.join(root, 'repos');

const { openDb } = await import('../src/db/db.ts');
const { repoFromSpec } = await import('../src/git/source.ts');
const { indexRepo } = await import('../src/indexer.ts');
const { buildLinkFixture } = await import('../test/support/link-fixture.ts');
const { linkCounts } = await import('../src/links/query.ts');

const dirs = buildLinkFixture(root);
const db = openDb();
for (const dir of Object.values(dirs)) await indexRepo(db, repoFromSpec(dir));
console.table(linkCounts(db).links);
console.log(`db: ${process.env.RCB_DB}`);
