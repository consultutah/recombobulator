// Markdown coverage report for an index: per repo × framework screens/fields/rules, routes, symbols,
// skipped files and parse failures. Usage: RCB_DB=data/samples.db node --liftoff-only scripts/coverage-report.ts
import { all, openDb } from '../src/db/db.ts';

const db = openDb(undefined, { readOnly: true });
const short = (u: unknown) => String(u).replace('https://github.com/', '');
const out: string[] = [];
out.push('| repo | framework | screens | fields | rules | fields with rules |', '|---|---|---:|---:|---:|---:|');
for (const r of all(db, `SELECT s.repo_uri, s.framework, count(DISTINCT s.id) screens, count(DISTINCT f.id) fields, count(c.id) rules, count(DISTINCT CASE WHEN c.id IS NOT NULL THEN f.id END) fr
  FROM screens s LEFT JOIN fields f ON f.screen_id = s.id LEFT JOIN field_conditions c ON c.field_id = f.id GROUP BY 1, 2 ORDER BY 1, 2`)) out.push(`| ${short(r.repo_uri)} | ${r.framework} | ${r.screens} | ${r.fields} | ${r.rules} | ${r.fr} |`);
out.push('', '| repo | routes | route frameworks | symbols (class/fn/method) | languages | skipped | failed |', '|---|---:|---|---|---|---|---:|');
for (const r of all(db, 'SELECT uri FROM repos ORDER BY uri')) {
  const u = String(r.uri);
  const routes = all(db, "SELECT signature FROM entries WHERE repo_uri = ? AND flavor = 'route'", u);
  const fws = [...new Set(routes.map((x) => String(x.signature).match(/\(([^)]+)\)$/)?.[1]))].join(', ');
  const k = Object.fromEntries(all(db, "SELECT kind, count(*) n FROM entries WHERE repo_uri = ? AND kind IN ('class','function','method') AND coalesce(flavor,'') != 'route' GROUP BY kind", u).map((x) => [x.kind, x.n]));
  const langs = all(db, 'SELECT language, count(*) n FROM files WHERE repo_uri = ? GROUP BY 1 ORDER BY 2 DESC LIMIT 5', u).map((x) => `${x.language} ${x.n}`).join(', ');
  const sk = all(db, 'SELECT reason, count(*) n FROM skipped_files WHERE repo_uri = ? GROUP BY 1', u).map((x) => `${x.reason} ${x.n}`).join(', ');
  const failed = all(db, 'SELECT count(*) n FROM files WHERE repo_uri = ? AND parsed = -1', u)[0]!.n;
  out.push(`| ${short(u)} | ${routes.length} | ${fws} | ${k.class ?? 0}/${k.function ?? 0}/${k.method ?? 0} | ${langs} | ${sk} | ${failed} |`);
}
console.log(out.join('\n'));
