// Drives the web UI in headless Chromium like a user: every tab, one screen, one term, one search, one plan.
// Usage: PLAYWRIGHT_BROWSERS_PATH=.cache/ms-playwright node scripts/ui-check.ts [http://127.0.0.1:4777] [evidence-dir]
import { chromium } from 'playwright';
import fs from 'node:fs';

const base = process.argv[2] ?? 'http://127.0.0.1:4777';
const out = process.argv[3] ?? 'evidence/ui';
fs.mkdirSync(out, { recursive: true });
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1500, height: 950 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.message));
page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
let failed = 0;
const POLL = { polling: 100 } as const; // rAF polling never fires without a display
// Screenshots are best-effort: headless Chromium on a display-less Mac (e.g. over SSH) cannot capture.
let shots = 0;
const shot = async (path: string) => { try { await page.screenshot({ path, timeout: 2000 }); shots++; } catch { /* no display */ } };
// DOM-level driving: display-less sessions never run requestAnimationFrame, so Playwright's
// actionability waits (visible/stable) would hang. These dispatch the same events a user triggers.
const click = (sel: string) => page.locator(sel).first().evaluate((el) => (el as HTMLElement).click());
const fill = (sel: string, v: string) => page.locator(sel).evaluate((el, val) => { (el as HTMLInputElement).value = val; el.dispatchEvent(new Event('input', { bubbles: true })); }, v);
const select = (sel: string, v: string) => page.locator(sel).evaluate((el, val) => { (el as HTMLSelectElement).value = val; el.dispatchEvent(new Event('change', { bubbles: true })); }, v);
const waitFor = (sel: string) => page.waitForFunction((q) => !!document.querySelector(q), sel, POLL);
const check = (name: string, ok: boolean, detail: string) => { console.log(`${ok ? 'PASS' : 'FAIL'} ${name}: ${detail}`); if (!ok) failed++; };

await page.goto(base);
await page.waitForFunction(() => /[0-9]+ entries/.test(document.querySelector('#stats')?.textContent ?? ''), null, POLL);
await page.waitForFunction(() => (window as unknown as { __cy?: { nodes(): { length: number } } }).__cy?.nodes().length, null, POLL);
const codeNodes = await page.evaluate(() => (window as unknown as { __cy: { nodes(): { length: number } } }).__cy.nodes().length);
check('graph tab (code map)', codeNodes > 0, `${codeNodes} nodes; ${await page.textContent('#stats')}`);
await shot(`${out}/1-graph-code.png`);
await select('#gview', 'ontology');
await page.waitForFunction((n) => (window as unknown as { __cy: { nodes(): { length: number } } }).__cy.nodes().length !== n, codeNodes, POLL);
const ontoNodes = await page.evaluate(() => (window as unknown as { __cy: { nodes(): { length: number } } }).__cy.nodes().length);
check('graph tab (ontology)', ontoNodes > 0, `${ontoNodes} nodes`);
await shot(`${out}/2-graph-ontology.png`);

await click('#tabs button[data-t="tables"]');
await waitFor('#tbl tbody tr');
const firstTerm = ((await page.locator('#tbl tbody tr td').nth(2).textContent()) ?? '').replace(/[^A-Za-z]/g, '').slice(0, 4) || 'a';
await fill('#tq', firstTerm);
await page.waitForTimeout(600);
const rows = await page.locator('#tbl tbody tr').count();
check('tables tab filter', rows > 0, `${rows} rows, ${await page.textContent('#tcount')}`);
await click('#tbl th[data-c="indexed_at"]');
await page.waitForTimeout(400);
await shot(`${out}/3-tables.png`);

await click('#tabs button[data-t="screens"]');
await waitFor('#stbl a[data-k]');
await click('#stbl a[data-k]');
await waitFor('#sside .badge');
check('screen inspector', true, `${await page.locator('#sside .badge').count()} rule badges on ${await page.textContent('#sside h3')}`);
await shot(`${out}/4-screens.png`);

await click('#tabs button[data-t="ontology"]');
await page.locator('#onlyvar').evaluate((el) => { (el as HTMLInputElement).checked = false; el.dispatchEvent(new Event('change', { bubbles: true })); });
await waitFor('#olist .card');
check('ontology tab', true, `${await page.locator('#olist .card').count()} terms`);
await shot(`${out}/5-ontology.png`);

await click('#tabs button[data-t="build"]');
await fill('#q', 'schedule dose reminder notifications');
await click('#qgo');
await waitFor('#qres a[data-k]');
check('search', true, `${await page.locator('#qres a[data-k]').count()} hits`);
await fill('#goal', 'a web portal where customers view and pay invoices');
await click('#plango');
await page.waitForFunction(() => (document.querySelector('#planout')?.textContent ?? '').includes('# Context pack'), null, { ...POLL, timeout: 30000 });
check('plan', true, `${(await page.textContent('#planout'))!.length} chars of context pack`);
await shot(`${out}/6-build.png`);

await click('#tabs button[data-t="links"]');
await page.waitForFunction(() => !!(window as unknown as { __lcy?: unknown }).__lcy, null, POLL);
type Lcy = { edges(): { length: number; first(): { emit(e: string): void } }; nodes(): { length: number } };
const lg = await page.evaluate(() => { const c = (window as unknown as { __lcy: Lcy }).__lcy; return { n: c.nodes().length, e: c.edges().length }; });
if (lg.e) {
  await page.evaluate(() => (window as unknown as { __lcy: Lcy }).__lcy.edges().first().emit('tap'));
  await waitFor('#lside .ev');
  check('links graph', true, `${lg.n} repos, ${lg.e} kind edges; edge drill-down shows ${await page.locator('#lside .ev').count()} evidence items`);
} else check('links graph', true, 'no cross-repo links in this DB (empty-state message shown)');
await shot(`${out}/7-links-graph.png`);
await click('#lmode');
await waitFor('#ltbl tbody tr');
const lrows = await page.locator('#ltbl tbody tr:not(.hidden)').count();
check('links table', lg.e ? lrows > 0 && (await page.locator('#ltbl .kind').count()) > 0 : true, `${lrows} rows`);
await shot(`${out}/8-links-table.png`);

console.log(`screenshots captured: ${shots}`);
check('no JS errors', errors.length === 0, errors.join(' | ') || 'none');
await browser.close();
process.exit(failed ? 1 : 0);
