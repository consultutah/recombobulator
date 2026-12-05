// Read-only SQL for agents and the UI. Opened read-only AND restricted to one SELECT/WITH statement.
import type { DB } from '../db/db.ts';

export function readOnlyQuery(db: DB, sql: string, limit = 200): Record<string, unknown>[] {
  const s = sql.trim().replace(/;\s*$/, '');
  if (!/^(select|with)\b/i.test(s) || s.includes(';')) throw new Error('Only a single SELECT/WITH statement is allowed');
  return (db.prepare(`SELECT * FROM (${s}) LIMIT ${Math.min(Math.max(1, limit), 5000)}`).all() as Record<string, unknown>[]).map((r) =>
    Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? `<blob ${v.byteLength}b>` : v])),
  );
}
