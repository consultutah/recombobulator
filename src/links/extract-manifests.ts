// `package` endpoints: what a manifest publishes (provides) and what it depends on (consumes),
// plus git-URL dependencies and submodules resolved to `repo:owner/name`.
import { type EndpointFact, snippetOf } from './model.ts';

const lineOf = (text: string, idx: number) => text.slice(0, Math.max(0, idx)).split('\n').length;
const lineText = (text: string, line: number) => text.split('\n')[line - 1] ?? '';
const pypi = (n: string) => n.toLowerCase().replace(/[-_.]+/g, '-');

/** github:o/r, git+https://github.com/o/r.git, git@github.com:o/r, https://github.com/o/r/tree/x, o/r#ref (npm shorthand) → 'o/r' */
export function repoFromUrl(s: string, allowShorthand = false): string | null {
  const m = s.match(/(?:github(?:\.com)?[:/]|^github:)([\w.-]+)\/([\w.-]+?)(?:\.git)?(?:[/#?].*)?$/i);
  if (m) return `${m[1]}/${m[2]}`.toLowerCase();
  if (allowShorthand) { const k = s.match(/^([\w.-]+)\/([\w.-]+?)(?:#.*)?$/); if (k) return `${k[1]}/${k[2]}`.toLowerCase(); }
  return null;
}

function ep(text: string, kind: 'package', role: 'provides' | 'consumes', key: string, needle: string | number, meta?: Record<string, unknown>): EndpointFact {
  const line = typeof needle === 'number' ? needle : Math.max(1, lineOf(text, text.indexOf(needle)));
  return { kind, role, key, line, snippet: snippetOf(lineText(text, line)), meta };
}

export function manifestEndpoints(path: string, text: string): EndpointFact[] {
  const base = path.split('/').pop()!;
  const out: EndpointFact[] = [];
  const dep = (key: string, needle: string | number, via = 'dependency') => out.push(ep(text, 'package', 'consumes', key, needle, { via }));
  const pub = (key: string, needle: string | number) => out.push(ep(text, 'package', 'provides', key, needle));
  if (base === 'package.json') {
    let j: Record<string, unknown>;
    try { j = JSON.parse(text); } catch { return out; }
    if (typeof j.name === 'string' && !j.private) pub(`npm:${j.name}`, `"name"`);
    else if (typeof j.name === 'string') pub(`npm:${j.name}`, `"name"`); // private packages can still be consumed by git URL or workspace
    for (const sec of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      for (const [name, spec] of Object.entries((j[sec] as Record<string, string> | undefined) ?? {})) {
        const needle = `"${name}"`;
        const r = typeof spec === 'string' && !/^(npm:|file:|link:|workspace:|[\^~<>=*\d])/.test(spec) ? repoFromUrl(spec, true) : null;
        if (r) dep(`repo:${r}`, needle, 'git dependency');
        dep(`npm:${name}`, needle, sec === 'dependencies' ? 'dependency' : sec.replace('Dependencies', ' dependency'));
      }
    }
  } else if (base === 'Gemfile' || base.endsWith('.gemspec')) {
    const n = text.match(/\.name\s*=\s*["']([\w.-]+)["']/);
    if (n) pub(`gem:${n[1]!.toLowerCase()}`, n[0]);
    for (const m of text.matchAll(/^\s*(?:gem|\w+\.add_(?:runtime_|development_)?dependency)\s*\(?\s*["']([\w.-]+)["']([^\n]*)/gm)) {
      const line = lineOf(text, m.index!);
      dep(`gem:${m[1]!.toLowerCase()}`, line);
      const g = m[2]!.match(/(?:git|github):\s*["']([^"']+)["']|:(?:git|github)\s*=>\s*["']([^"']+)["']/);
      const r = g ? repoFromUrl(g[1] ?? g[2]!, true) : null;
      if (r) dep(`repo:${r}`, line, 'git dependency');
    }
  } else if (/^(requirements[\w.-]*\.txt|constraints\.txt)$/.test(base) || /(^|\/)requirements\/[\w.-]+\.txt$/.test(path)) {
    text.split('\n').forEach((l, i) => {
      const t = l.replace(/#.*/, '').trim();
      if (!t || t.startsWith('-')) { const r = t.match(/git\+\S+/); if (r) { const o = repoFromUrl(r[0].replace(/^git\+/, '')); if (o) dep(`repo:${o}`, i + 1, 'git dependency'); } return; }
      const r = t.match(/git\+(\S+)/);
      if (r) { const o = repoFromUrl(r[1]!); if (o) dep(`repo:${o}`, i + 1, 'git dependency'); }
      const n = t.match(/^([A-Za-z0-9][\w.-]*)/);
      if (n && !r) dep(`pypi:${pypi(n[1]!)}`, i + 1);
    });
  } else if (base === 'pyproject.toml' || base === 'setup.py' || base === 'setup.cfg' || base === 'Pipfile') {
    const n = text.match(/^\s*name\s*[=:]\s*["']?([\w.-]+)/m) ?? text.match(/\bname\s*=\s*["']([\w.-]+)["']/);
    if (n && base !== 'Pipfile') pub(`pypi:${pypi(n[1]!)}`, n[0]);
    const block = (re: RegExp) => { const m = text.match(re); return m ? { body: m[1]!, at: m.index! + m[0].indexOf(m[1]!) } : null; };
    const list = block(/(?:^|\n)\s*(?:dependencies|install_requires)\s*=\s*\[([\s\S]*?)\]/);
    if (list) for (const m of list.body.matchAll(/["']([A-Za-z0-9][\w.-]*)(?:\s*@\s*(git\+[^"']+))?[^"']*["']/g)) {
      const line = lineOf(text, list.at + m.index!);
      if (m[2]) { const o = repoFromUrl(m[2].replace(/^git\+/, '')); if (o) dep(`repo:${o}`, line, 'git dependency'); }
      dep(`pypi:${pypi(m[1]!)}`, line);
    }
    const tbl = block(/\[(?:tool\.poetry\.dependencies|packages)\]\n([\s\S]*?)(?=\n\[|$)/);
    if (tbl) for (const m of tbl.body.matchAll(/^([A-Za-z0-9][\w.-]*)\s*=\s*(.*)$/gm)) {
      if (m[1] === 'python') continue;
      const line = lineOf(text, tbl.at + m.index!);
      const g = m[2]!.match(/git\s*=\s*["']([^"']+)["']/);
      if (g) { const o = repoFromUrl(g[1]!); if (o) dep(`repo:${o}`, line, 'git dependency'); }
      dep(`pypi:${pypi(m[1]!)}`, line);
    }
  } else if (/\.(csproj|fsproj|vbproj)$/.test(base)) {
    const id = text.match(/<PackageId>\s*([\w.-]+)\s*<\/PackageId>/) ?? text.match(/<AssemblyName>\s*([\w.-]+)\s*<\/AssemblyName>/);
    pub(`nuget:${(id?.[1] ?? base.replace(/\.\w+$/, '')).toLowerCase()}`, id ? id[0] : 1);
    for (const m of text.matchAll(/<PackageReference\s+Include="([\w.-]+)"/g)) dep(`nuget:${m[1]!.toLowerCase()}`, lineOf(text, m.index!));
    for (const m of text.matchAll(/<ProjectReference\s+Include="([^"]+)"/g)) dep(`nuget:${m[1]!.split(/[\\/]/).pop()!.replace(/\.\w+proj$/, '').toLowerCase()}`, lineOf(text, m.index!), 'project reference');
  } else if (base === 'pom.xml') {
    const noDeps = text.replace(/<(parent|dependencies|dependencyManagement|build|plugins|profiles)>[\s\S]*?<\/\1>/g, (s) => s.replace(/[^\n]/g, ' '));
    const parentG = text.match(/<parent>[\s\S]*?<groupId>\s*([\w.-]+)\s*<\/groupId>/)?.[1];
    const g = noDeps.match(/<groupId>\s*([\w.-]+)\s*<\/groupId>/)?.[1] ?? parentG;
    const a = noDeps.match(/<artifactId>\s*([\w.-]+)\s*<\/artifactId>/);
    if (g && a) pub(`maven:${g}:${a[1]}`, lineOf(text, a.index!));
    for (const m of text.matchAll(/<dependency>\s*<groupId>\s*([\w.-]+)\s*<\/groupId>\s*<artifactId>\s*([\w.-]+)\s*<\/artifactId>/g)) dep(`maven:${m[1]}:${m[2]}`, lineOf(text, m.index!));
  } else if (/^build\.gradle(\.kts)?$/.test(base)) {
    for (const m of text.matchAll(/\b(?:implementation|api|compile|compileOnly|runtimeOnly|testImplementation)\s*\(?\s*["']([\w.-]+):([\w.-]+)(?::[^"']*)?["']/g)) dep(`maven:${m[1]}:${m[2]}`, lineOf(text, m.index!));
  } else if (base === 'Package.swift') {
    const n = text.match(/Package\s*\(\s*name:\s*"([^"]+)"/);
    if (n) pub(`swift:${n[1]!.toLowerCase()}`, n[0]);
    for (const m of text.matchAll(/\.package\s*\(\s*(?:name:\s*"[^"]*",\s*)?url:\s*"([^"]+)"/g)) { const r = repoFromUrl(m[1]!); if (r) dep(`repo:${r}`, lineOf(text, m.index!), 'swift package'); }
  } else if (base === 'go.mod') {
    const mod = text.match(/^module\s+(\S+)/m);
    if (mod) pub(`go:${mod[1]}`, mod[0]);
    for (const m of text.matchAll(/^\s*(?:require\s+)?([\w.-]+\.[\w.-]+\/[\w./-]+)\s+v[\w.+-]+/gm)) {
      const line = lineOf(text, m.index!);
      const r = /^github\.com\//.test(m[1]!) ? repoFromUrl(m[1]!) : null;
      if (r) dep(`repo:${r}`, line, 'go module');
      dep(`go:${m[1]}`, line, 'go module');
    }
  } else if (base === '.gitmodules') {
    for (const m of text.matchAll(/url\s*=\s*(\S+)/g)) { const r = repoFromUrl(m[1]!); if (r) dep(`repo:${r}`, lineOf(text, m.index!), 'submodule'); }
  }
  return out;
}

/** What a repo is, independent of files: other repos refer to it by URL or by service name. */
export function repoEndpoints(owner: string, name: string): EndpointFact[] {
  const svc = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return [
    { kind: 'package', role: 'provides', key: `repo:${owner}/${name}`.toLowerCase(), line: 0, snippet: `${owner}/${name}` },
    { kind: 'config', role: 'provides', key: `svc:${svc}`, line: 0, snippet: `repository ${name}`, meta: { via: 'repo name' } },
  ];
}
