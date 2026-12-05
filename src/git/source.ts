// Everything that touches git or GitHub. Repos are bare partial clones: we read blobs at a
// commit instead of a working tree, so "index at sha X" and "diff X..Y" are exact and cheap.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { MAX_FILE_BYTES, REPOS_DIR } from '../config.ts';

export interface RepoInfo {
  uri: string;
  owner: string;
  name: string;
  cloneUrl: string;
  defaultBranch: string | null;
  description: string | null;
  isPrivate: boolean | null;
  primaryLanguage: string | null;
}

export interface TreeFile { path: string; blobSha: string; size: number }
export interface DiffChange { status: 'A' | 'M' | 'D'; path: string }

function run(cmd: string, args: string[], opts: { cwd?: string; input?: string | Buffer; noLazyFetch?: boolean } = {}): Buffer {
  const r = spawnSync(cmd, args, {
    cwd: opts.cwd,
    input: opts.input,
    maxBuffer: 1024 * 1024 * 1024,
    // In a partial clone, blobs over the filter are absent; never fetch them one by one.
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.noLazyFetch ? { GIT_NO_LAZY_FETCH: '1' } : {}) },
  });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')} failed (${r.status}): ${r.stderr.toString().trim()}`);
  return r.stdout;
}
const git = (cwd: string, ...args: string[]) => run('git', args, { cwd }).toString().trim();

export function ghAvailable(): boolean {
  const r = spawnSync('gh', ['auth', 'status'], { stdio: 'ignore' });
  return r.status === 0;
}

/** All repos owned by a GitHub org or user. Uses gh when signed in (sees private repos), else the public REST API. */
export async function listOwnerRepos(owner: string, opts: { includeForks?: boolean; includeArchived?: boolean } = {}): Promise<RepoInfo[]> {
  type GhRepo = { name: string; url: string; description: string; isPrivate: boolean; isFork: boolean; isArchived: boolean; primaryLanguage: { name: string } | null; defaultBranchRef: { name: string } | null };
  let repos: GhRepo[];
  if (ghAvailable()) {
    const out = run('gh', ['repo', 'list', owner, '--limit', '1000', '--json', 'name,url,description,isPrivate,isFork,isArchived,primaryLanguage,defaultBranchRef']);
    repos = JSON.parse(out.toString()) as GhRepo[];
  } else {
    repos = [];
    for (const kind of ['orgs', 'users']) {
      for (let page = 1; ; page++) {
        const res = await fetch(`https://api.github.com/${kind}/${owner}/repos?per_page=100&page=${page}`, { headers: { 'User-Agent': 'recombobulator' } });
        if (res.status === 404) break;
        if (!res.ok) throw new Error(`GitHub API ${res.status} listing ${owner}`);
        const batch = (await res.json()) as Array<{ name: string; html_url: string; description: string; private: boolean; fork: boolean; archived: boolean; language: string | null; default_branch: string }>;
        repos.push(...batch.map((b) => ({ name: b.name, url: b.html_url, description: b.description, isPrivate: b.private, isFork: b.fork, isArchived: b.archived, primaryLanguage: b.language ? { name: b.language } : null, defaultBranchRef: { name: b.default_branch } })));
        if (batch.length < 100) break;
      }
      if (repos.length) break;
    }
  }
  return repos
    .filter((r) => (opts.includeForks || !r.isFork) && (opts.includeArchived || !r.isArchived))
    .map((r) => ({
      uri: r.url,
      owner,
      name: r.name,
      cloneUrl: `${r.url}.git`,
      defaultBranch: r.defaultBranchRef?.name ?? null,
      description: r.description || null,
      isPrivate: r.isPrivate,
      primaryLanguage: r.primaryLanguage?.name ?? null,
    }));
}

/** Parse "owner/name", a GitHub URL, or a local path / file:// URL into a RepoInfo. */
export function repoFromSpec(spec: string): RepoInfo {
  const local = spec.startsWith('file://') ? spec.slice(7) : fs.existsSync(spec) ? path.resolve(spec) : null;
  if (local) {
    const name = path.basename(local).replace(/\.git$/, '');
    return { uri: `file://${local}`, owner: 'local', name, cloneUrl: local, defaultBranch: null, description: null, isPrivate: null, primaryLanguage: null };
  }
  const m = spec.match(/^(?:https:\/\/github\.com\/)?([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/);
  if (!m) throw new Error(`Not a repo spec: ${spec}`);
  const [, owner, name] = m as unknown as [string, string, string];
  return { uri: `https://github.com/${owner}/${name}`, owner, name, cloneUrl: `https://github.com/${owner}/${name}.git`, defaultBranch: null, description: null, isPrivate: null, primaryLanguage: null };
}

export const clonePath = (repo: { owner: string; name: string }) => path.join(REPOS_DIR, repo.owner, `${repo.name}.git`);

/** Ensure a bare partial clone exists. Idempotent: a half-finished clone lives under *.tmp and is discarded. */
export function ensureClone(repo: RepoInfo): string {
  const dir = clonePath(repo);
  if (fs.existsSync(path.join(dir, 'HEAD'))) return dir;
  const tmp = `${dir}.tmp`;
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const helper = repo.cloneUrl.startsWith('https://github.com/') && ghAvailable() ? ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential'] : [];
  run('git', [...helper, 'clone', '--bare', '--quiet', `--filter=blob:limit=${MAX_FILE_BYTES}`, repo.cloneUrl, tmp]);
  if (helper.length) {
    // Scoped to this clone's own config so later fetches authenticate; global git config is untouched.
    git(tmp, 'config', 'credential.helper', '');
    git(tmp, 'config', '--add', 'credential.helper', '!gh auth git-credential');
  }
  fs.renameSync(tmp, dir);
  return dir;
}

export function defaultBranch(dir: string): string {
  return git(dir, 'symbolic-ref', '--short', 'HEAD');
}

/** Fetch the branch and return its tip sha. */
export function fetchBranch(dir: string, branch: string): string {
  git(dir, 'fetch', '--quiet', `--filter=blob:limit=${MAX_FILE_BYTES}`, 'origin', `+refs/heads/${branch}:refs/heads/${branch}`);
  return git(dir, 'rev-parse', `refs/heads/${branch}`);
}

export const resolveRev = (dir: string, rev: string): string => git(dir, 'rev-parse', `${rev}^{commit}`);

/** Files at a commit with sizes. Blobs missing from the partial clone (over the size filter) get size Infinity. */
export function lsTree(dir: string, sha: string): TreeFile[] {
  const out = run('git', ['ls-tree', '-r', '-z', sha], { cwd: dir }).toString();
  const files: TreeFile[] = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    const [, type, blobSha] = rec.slice(0, tab).split(/\s+/) as [string, string, string];
    if (type !== 'blob') continue;
    files.push({ path: rec.slice(tab + 1), blobSha, size: Infinity });
  }
  const sizes = run('git', ['cat-file', '--batch-check=%(objectname) %(objectsize)'], { cwd: dir, input: [...new Set(files.map((f) => f.blobSha))].join('\n') + '\n', noLazyFetch: true }).toString();
  const bySha = new Map<string, number>();
  for (const line of sizes.split('\n')) {
    const [s1, n] = line.split(' ');
    if (s1 && n && n !== 'missing') bySha.set(s1, Number(n));
  }
  for (const f of files) f.size = bySha.get(f.blobSha) ?? Infinity;
  return files;
}

export function diffNames(dir: string, from: string, to: string): DiffChange[] {
  const out = run('git', ['diff', '--name-status', '-z', '--no-renames', from, to], { cwd: dir }).toString();
  const parts = out.split('\0').filter(Boolean);
  const changes: DiffChange[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const s = parts[i]!.charAt(0);
    changes.push({ status: s === 'D' ? 'D' : s === 'A' ? 'A' : 'M', path: parts[i + 1]! });
  }
  return changes;
}

/** Read many blobs in one git process. */
export function readBlobs(dir: string, shas: string[]): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  if (!shas.length) return out;
  const buf = run('git', ['cat-file', '--batch'], { cwd: dir, input: shas.join('\n') + '\n', noLazyFetch: true });
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    const header = buf.subarray(i, nl).toString();
    const [sha, type, size] = header.split(' ') as [string, string, string];
    i = nl + 1;
    if (type === 'missing' || size === undefined) continue;
    const n = Number(size);
    out.set(sha, buf.subarray(i, i + n));
    i += n + 1;
  }
  return out;
}

export function showFile(dir: string, sha: string, filePath: string): string {
  return run('git', ['show', `${sha}:${filePath}`], { cwd: dir }).toString();
}

export function readmeAt(dir: string, sha: string, tree: TreeFile[]): string | null {
  const f = tree.find((t) => /^readme(\.md|\.markdown|\.txt|\.rst)?$/i.test(t.path));
  return f ? showFile(dir, sha, f.path) : null;
}
