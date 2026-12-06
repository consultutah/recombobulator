import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
// Full source for an entry or a file range, read from the bare clone at the indexed commit.
import { type DB, get } from './db/db.ts';
import { clonePath, showFile } from './git/source.ts';

export interface SourceSlice { repo_uri: string; file_path: string; commit: string; start_line: number; end_line: number; total_lines: number; text: string }

export function getSource(db: DB, q: { key?: string; repo?: string; path?: string; startLine?: number; endLine?: number; maxLines?: number }): SourceSlice {
  let repoUri = q.repo;
  let path = q.path;
  let start = q.startLine;
  let end = q.endLine;
  if (q.key) {
    const e = get(db, 'SELECT repo_uri, file_path, start_line, end_line FROM entries WHERE key = ?', q.key);
    if (!e) throw new Error(`no entry ${q.key}`);
    repoUri = String(e.repo_uri);
    path = (e.file_path as string) ?? undefined;
    start ??= (e.start_line as number) ?? undefined;
    end ??= (e.end_line as number) ?? undefined;
  }
  if (!repoUri || !path) throw new Error('need key, or repo + path');
  const repo = get(db, "SELECT uri, owner, name, indexed_sha FROM repos WHERE uri = ? OR uri LIKE '%/' || ?", repoUri, repoUri);
  if (!repo?.indexed_sha) throw new Error(`repo not indexed: ${repoUri}`);
  // The bare clone lives under REPOS_DIR. A local repo (file:// URI) can also be read in place when this process's
  // REPOS_DIR differs from the one it was indexed with.
  let dir = clonePath({ owner: String(repo.owner), name: String(repo.name) });
  const uri = String(repo.uri);
  if (!fs.existsSync(dir) && uri.startsWith('file://')) dir = fileURLToPath(uri);
  const text = showFile(dir, String(repo.indexed_sha), path);
  const lines = text.split('\n');
  const s = Math.max(1, start ?? 1);
  const max = q.maxLines ?? 400;
  const e2 = Math.min(lines.length, end ?? lines.length, s + max - 1);
  return { repo_uri: String(repo.uri), file_path: path, commit: String(repo.indexed_sha), start_line: s, end_line: e2, total_lines: lines.length, text: lines.slice(s - 1, e2).join('\n') };
}
