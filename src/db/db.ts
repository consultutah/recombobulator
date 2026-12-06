import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { DB_PATH } from '../config.ts';

export type DB = DatabaseSync;

const SCHEMA = fs.readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');

export function openDb(file: string = DB_PATH, opts: { readOnly?: boolean } = {}): DB {
  if (!opts.readOnly) fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file, { readOnly: opts.readOnly ?? false });
  db.exec('PRAGMA busy_timeout = 5000;');
  if (!opts.readOnly) { db.exec(SCHEMA); migrate(db); }
  else db.exec('PRAGMA foreign_keys = ON;');
  return db;
}

export const nowIso = (): string => new Date().toISOString();

/** Run fn inside one transaction; rolls back on throw. */
export function tx<T>(db: DB, fn: () => T): T {
  db.exec('BEGIN');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

export type Row = Record<string, unknown>;
export const all = (db: DB, sql: string, ...params: Array<string | number | null>): Row[] =>
  db.prepare(sql).all(...params) as Row[];
export const get = (db: DB, sql: string, ...params: Array<string | number | null>): Row | undefined =>
  db.prepare(sql).get(...params) as Row | undefined;

export function startRun(db: DB, command: string): number {
  const r = db.prepare("INSERT INTO runs(command, started_at, status) VALUES (?, ?, 'running')").run(command, nowIso());
  return Number(r.lastInsertRowid);
}
export function finishRun(db: DB, id: number, status: 'ok' | 'failed', stats: unknown): void {
  db.prepare('UPDATE runs SET finished_at = ?, status = ?, stats = ? WHERE id = ?').run(nowIso(), status, JSON.stringify(stats), id);
}

/** Additive column migrations for DBs created by older versions (CREATE TABLE IF NOT EXISTS won't add columns). */
const ADDED_COLUMNS: Array<[table: string, column: string, decl: string]> = [['entries', 'refs', 'TEXT'], ['repos', 'links_version', 'INTEGER']];
function migrate(db: DB): void {
  for (const [table, column, decl] of ADDED_COLUMNS) {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    if (!cols.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${decl}`);
  }
  // Embedding rows from before providers existed stored a bare Ollama model name; make them "ollama:<model>".
  db.exec("UPDATE embeddings SET model = 'ollama:' || model WHERE instr(model, ':') = 0");
}
