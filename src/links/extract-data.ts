// `data` endpoints: tables/collections defined (DDL, migrations) provide; ORM models, SQL strings and collection calls use.
import type { FileFacts } from '../domain.ts';
import { type EndpointFact, snippetOf } from './model.ts';

const lineOf = (text: string, idx: number) => text.slice(0, idx).split('\n').length;
const JUNK = new Set(['dual', 'select', 'set', 'where', 'values', 'table', 'the', 'a', 'an', 'each', 'into', 'from', 'only', 'lateral', 'unnest', 'json_each', 'generate_series', 'information_schema', 'sqlite_master', 'excluded', 'new', 'old', 'it', 'this', 'that', 'there', 'here', 'your', 'my', 'our', 'which', 'what', 'all', 'any']);

/** `public."Orders"` → 'order'; `order_items` → 'order_item'; `categories` → 'category'. */
export function tableTerm(raw: string): string | null {
  let t = raw.replace(/["`[\]]/g, '').split('.').pop()!.toLowerCase();
  if (!/^[a-z_][a-z0-9_]*$/.test(t) || t.length < 2 || JUNK.has(t) || t.startsWith('pg_') || t.startsWith('sqlite_')) return null;
  if (/ies$/.test(t)) t = t.slice(0, -3) + 'y';
  else if (/(ss|us|is)$/.test(t)) { /* keep */ }
  else if (/(xes|ches|shes|sses)$/.test(t)) t = t.slice(0, -2);
  else if (/s$/.test(t)) t = t.slice(0, -1);
  return t;
}
const snake = (s: string) => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
const CODE = /^(typescript|tsx|javascript|jsx|vue|svelte|python|ruby|java|kotlin|c_sharp|swift|go|php)$/;

export function dataEndpoints(path: string, text: string, lang: string, facts: FileFacts): EndpointFact[] {
  const out: EndpointFact[] = [];
  const lines = text.split('\n');
  const add = (role: 'provides' | 'uses', raw: string, idx: number | null, via: string, columns: string[] = [], line?: number) => {
    const term = tableTerm(raw);
    if (!term) return;
    const ln = line ?? (idx === null ? 1 : lineOf(text, idx));
    out.push({ kind: 'data', role, key: `table:${term}`, line: ln, snippet: snippetOf(lines[ln - 1] ?? ''), meta: { via, table: raw.replace(/["`[\]]/g, ''), columns } });
  };
  for (const s of facts.symbols) if (s.flavor === 'table' && s.className) add('provides', s.className, null, 'CREATE TABLE', s.members, s.startLine);
  const migration = /(^|\/)(migrations?|migrate|db\/migrate|alembic|flyway|liquibase)\//i.test(path) || /\.sql$/.test(path);
  if (lang === 'ruby') {
    for (const m of text.matchAll(/create_table\s+[:"']([\w]+)["']?[^\n]*\n([\s\S]*?)\n\s*end\b/g)) add('provides', m[1]!, m.index!, 'Rails migration', [...m[2]!.matchAll(/t\.\w+\s+[:"'](\w+)/g)].map((c) => c[1]!));
    for (const m of text.matchAll(/^\s*class\s+(\w+)\s*<\s*(?:ApplicationRecord|ActiveRecord::Base)/gm)) add('uses', snake(m[1]!), m.index!, 'ActiveRecord model', classMembers(facts, m[1]!));
  }
  if (lang === 'python') {
    for (const m of text.matchAll(/__tablename__\s*=\s*["'](\w+)["']/g)) add('uses', m[1]!, m.index!, 'SQLAlchemy model');
    for (const m of text.matchAll(/^class\s+(\w+)\((?:[\w.]*\.)?Model\):/gm)) {
      const t = text.slice(m.index!, m.index! + 3000).match(/db_table\s*=\s*["'](\w+)["']/)?.[1];
      add('uses', t ?? snake(m[1]!), m.index!, 'Django model', classMembers(facts, m[1]!));
    }
  }
  if (/^(typescript|tsx|javascript|jsx)$/.test(lang)) {
    for (const m of text.matchAll(/@Entity\(\s*(?:["'](\w+)["']|\{\s*name:\s*["'](\w+)["'][^)]*)?\)\s*(?:export\s+)?class\s+(\w+)/g)) add('uses', m[1] ?? m[2] ?? snake(m[3]!), m.index!, 'TypeORM entity', classMembers(facts, m[3]!));
    for (const m of text.matchAll(/\.define\(\s*["'](\w+)["']/g)) add('uses', m[1]!, m.index!, 'Sequelize model');
    for (const m of text.matchAll(/tableName:\s*["'](\w+)["']/g)) add('uses', m[1]!, m.index!, 'Sequelize model');
    for (const m of text.matchAll(/\bmodel\(\s*["'](\w+)["']\s*,/g)) add('uses', m[1]!, m.index!, 'Mongoose model');
    for (const m of text.matchAll(/\.createTable\(\s*["'](\w+)["']\s*,[\s\S]*?\}\s*\)/g)) add('provides', m[1]!, m.index!, 'Knex migration', [...m[0].matchAll(/\.\w+\(\s*["'](\w+)["']/g)].map((c) => c[1]!));
    for (const m of text.matchAll(/\b(?:knex|db)\(\s*["'](\w+)["']\s*\)/g)) add('uses', m[1]!, m.index!, 'Knex query');
    for (const m of text.matchAll(/\.from\(\s*["'](\w+)["']\s*\)/g)) add('uses', m[1]!, m.index!, 'Supabase/query builder');
  }
  if (lang === 'prisma') for (const m of text.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const mapped = m[2]!.match(/@@map\(\s*"(\w+)"\s*\)/)?.[1];
    add('provides', mapped ?? m[1]!, m.index!, 'Prisma model', [...m[2]!.matchAll(/^\s*(\w+)\s+\w/gm)].map((c) => c[1]!).filter((c) => !c.startsWith('@')));
  }
  if (lang === 'java' || lang === 'kotlin') {
    for (const m of text.matchAll(/@Table\(\s*name\s*=\s*"(\w+)"/g)) add('uses', m[1]!, m.index!, 'JPA entity');
    for (const m of text.matchAll(/@Entity\b(?![\s\S]{0,200}@Table)[\s\S]{0,200}?class\s+(\w+)/g)) add('uses', snake(m[1]!), m.index!, 'JPA entity', classMembers(facts, m[1]!));
  }
  if (lang === 'c_sharp') for (const m of text.matchAll(/DbSet<(\w+)>\s+(\w+)/g)) add('uses', m[2]!, m.index!, 'EF Core DbSet', classMembers(facts, m[1]!));
  for (const m of text.matchAll(/\b(?:db\.collection|getCollection|\.collection)\(\s*["'](\w+)["']/g)) if (CODE.test(lang)) add('uses', m[1]!, m.index!, 'collection');
  // DDL embedded in code (`db.exec("CREATE TABLE IF NOT EXISTS users (...)")`): the repo owns that table.
  if (CODE.test(lang)) for (const m of text.matchAll(/\bCREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?((?:["`[]?\w+["`\]]?\.)?["`[]?\w+["`\]]?)\s*\(([^;`'"]{0,4000})/gi)) {
    const cols = [...m[2]!.matchAll(/(?:^|,)\s*["`[]?(\w+)["`\]]?\s+[A-Za-z]/g)].map((c) => c[1]!).filter((c) => !/^(primary|foreign|unique|constraint|check|key|index)$/i.test(c));
    add('provides', m[1]!, m.index!, 'CREATE TABLE in code', cols);
  }
  // SQL in .sql files (non-DDL) and in string literals in code.
  const sqlSources: Array<{ s: string; at: number }> = [];
  if (lang === 'sql') sqlSources.push({ s: text, at: 0 });
  else if (CODE.test(lang)) for (const m of text.matchAll(/(["'`]{1,3})((?:(?!\1)[\s\S]){0,4000}?)\1/g)) if (/\b(select|insert|update|delete)\b[\s\S]*\b(from|into|set)\b/i.test(m[2]!)) sqlSources.push({ s: m[2]!, at: m.index! + m[1]!.length });
  for (const { s, at } of sqlSources) for (const m of s.matchAll(/\b(?:FROM|JOIN|INTO|UPDATE)\s+((?:["`[]?\w+["`\]]?\.)?["`[]?\w+["`\]]?)/gi)) {
    if (lang === 'sql' && /create\s+table/i.test(s.slice(Math.max(0, m.index! - 200), m.index!))) continue;
    add(migration && /^\s*(insert|update)/i.test(m[0]) ? 'uses' : 'uses', m[1]!, at + m.index!, lang === 'sql' ? 'SQL' : 'SQL in code');
  }
  return out;
}

const classMembers = (facts: FileFacts, cls: string) => facts.symbols.find((s) => s.kind === 'class' && s.className === cls)?.members ?? [];
