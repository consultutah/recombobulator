// Server routes from the tree-sitter parse for Java (Spring MVC), C# (ASP.NET Core controllers and minimal
// APIs) and Python (Flask / FastAPI decorators, Django urls.py). Same route symbol shape as Rails/Node.
import type Parser from 'web-tree-sitter';
import type { SymbolFact } from '../domain.ts';
import { joinPath, routeSymbol } from './routes.ts';

type Node = Parser.SyntaxNode;
const walk = (n: Node, fn: (n: Node) => void) => { fn(n); for (const c of n.namedChildren) if (c) walk(c, fn); };
const unq = (s: string | undefined | null) => s?.trim().replace(/^[@$]?("|')/, '').replace(/("|')$/, '') ?? null;
const firstString = (s: string) => s.match(/"([^"]*)"|'([^']*)'/)?.slice(1).find((x) => x !== undefined) ?? null;

export function springRoutes(root: Node): SymbolFact[] {
  const out: SymbolFact[] = [];
  const MAP: Record<string, string> = { GetMapping: 'get', PostMapping: 'post', PutMapping: 'put', PatchMapping: 'patch', DeleteMapping: 'delete' };
  walk(root, (cls) => {
    if (cls.type !== 'class_declaration') return;
    const mods = cls.namedChildren.find((c) => c?.type === 'modifiers')?.text ?? '';
    if (!/@(Rest)?Controller\b/.test(mods)) return;
    const prefix = mods.match(/@RequestMapping\s*\(([^)]*)\)/)?.[1];
    const base = prefix ? firstString(prefix) : null;
    const cname = cls.childForFieldName('name')?.text ?? null;
    for (const m of cls.childForFieldName('body')?.namedChildren ?? []) {
      if (m?.type !== 'method_declaration') continue;
      const mm = m.namedChildren.find((c) => c?.type === 'modifiers')?.text ?? '';
      for (const a of mm.matchAll(/@(GetMapping|PostMapping|PutMapping|PatchMapping|DeleteMapping|RequestMapping)\b(?:\s*\(([^)]*)\))?/g)) {
        const args = a[2] ?? '';
        const verb = MAP[a[1]!] ?? (args.match(/RequestMethod\.(\w+)/)?.[1]?.toLowerCase() ?? 'all');
        const paths = [...(args.match(/(?:value|path)\s*=\s*\{([^}]*)\}/)?.[1] ?? args.match(/^\s*\{([^}]*)\}/)?.[1] ?? '').matchAll(/"([^"]*)"/g)].map((x) => x[1]!);
        const p = paths.length ? paths : [firstString(args.replace(/RequestMethod\.\w+/g, '')) ?? ''];
        for (const path of p) out.push(routeSymbol({ verb, path: joinPath(base, path), handler: `${cname}.${m.childForFieldName('name')?.text}`, controller: cname, framework: 'spring', line: m.startPosition.row + 1, endLine: m.endPosition.row + 1 }));
      }
    }
  });
  return out;
}

export function aspnetRoutes(root: Node, text: string): SymbolFact[] {
  const out: SymbolFact[] = [];
  walk(root, (n) => {
    if (n.type === 'class_declaration') {
      const attrs = n.namedChildren.filter((c) => c?.type === 'attribute_list').map((c) => c.text).join(' ');
      const bases = n.childForFieldName('bases')?.text ?? n.namedChildren.find((c) => c?.type === 'base_list')?.text ?? '';
      if (!/\[ApiController|\bController(Base)?\b/.test(attrs + bases)) return;
      const cname = n.childForFieldName('name')?.text ?? '';
      const ctrl = cname.replace(/Controller$/, '');
      const prefix = (firstString(attrs.match(/\[Route\(([^)]*)\)/)?.[1] ?? '') ?? '').replace('[controller]', ctrl);
      for (const m of n.childForFieldName('body')?.namedChildren ?? []) {
        if (m?.type !== 'method_declaration') continue;
        const ma = m.namedChildren.filter((c) => c?.type === 'attribute_list').map((c) => c.text).join(' ');
        if (/\[NonAction\]/.test(ma)) continue;
        const action = m.childForFieldName('name')?.text ?? '';
        const hits = [...ma.matchAll(/\bHttp(Get|Post|Put|Patch|Delete)(?:\s*\(([^)]*)\))?/g)];
        const route = firstString(ma.match(/\[Route\(([^)]*)\)/)?.[1] ?? '');
        for (const h of hits.length ? hits : /public/.test(m.text.slice(0, 80)) && /\bController\b/.test(bases) && !/ApiController/.test(attrs) ? [[ '', 'Get', '' ] as unknown as RegExpMatchArray] : []) {
          const sub = firstString(h[2] ?? '') ?? route ?? (hits.length ? '' : action === 'Index' ? '' : action);
          const path = sub.startsWith('/') || sub.startsWith('~/') ? sub.replace(/^~/, '') : joinPath(prefix || (hits.length ? null : ctrl), sub);
          out.push(routeSymbol({ verb: h[1]!.toLowerCase(), path: path.replace('[action]', action).replace('[controller]', ctrl), handler: `${cname}.${action}`, controller: cname, framework: 'aspnet', line: m.startPosition.row + 1, endLine: m.endPosition.row + 1 }));
        }
      }
    }
    // minimal APIs: app.MapGet("/x", handler) / group.MapPost(..)
    if (n.type === 'invocation_expression' && /\.Map(Get|Post|Put|Patch|Delete|Methods)\s*\(/.test(n.childForFieldName('function')?.text ?? '') && /Map(Get|Post)/.test(text)) {
      const verb = n.childForFieldName('function')!.text.match(/\.Map(\w+)$/)?.[1]?.toLowerCase() ?? 'all';
      const args = n.childForFieldName('arguments')?.namedChildren.filter(Boolean) ?? [];
      const p = unq(args[0]?.text);
      if (p !== null && p.startsWith('/')) out.push(routeSymbol({ verb: verb === 'methods' ? 'all' : verb, path: p, handler: args[1]?.text.slice(0, 60) ?? null, controller: null, framework: 'aspnet-minimal', line: n.startPosition.row + 1 }));
    }
  });
  return out;
}

export function pythonRoutes(root: Node, path: string, text: string): SymbolFact[] {
  const out: SymbolFact[] = [];
  const isFlask = /\bflask\b/i.test(text);
  const isFastApi = /\bfastapi\b/i.test(text);
  if (isFlask || isFastApi) {
    walk(root, (n) => {
      if (n.type !== 'decorated_definition') return;
      const fn = n.childForFieldName('definition');
      for (const d of n.namedChildren.filter((c) => c?.type === 'decorator')) {
        const m = d.text.match(/^@(\w+(?:\.\w+)*)\.(route|get|post|put|patch|delete|api_route|websocket)\s*\(\s*(?:rule\s*=\s*)?(["'])([^"']*)\3([^)]*)\)?/s);
        if (!m) continue;
        const methods = m[2] === 'route' || m[2] === 'api_route' ? [...(m[5]!.match(/methods\s*=\s*\[([^\]]*)\]/)?.[1] ?? "'GET'").matchAll(/["'](\w+)["']/g)].map((x) => x[1]!.toLowerCase()) : [m[2] === 'websocket' ? 'get' : m[2]!];
        for (const v of methods) out.push(routeSymbol({ verb: v, path: m[4] || '/', handler: fn?.childForFieldName('name')?.text ?? null, controller: null, framework: isFastApi ? 'fastapi' : 'flask', line: n.startPosition.row + 1, endLine: n.endPosition.row + 1 }));
      }
    });
  }
  if (/(^|\/)urls\.py$/.test(path) && /django/.test(text)) {
    walk(root, (n) => {
      if (n.type !== 'call') return;
      const f = n.childForFieldName('function')?.text;
      if (f !== 'path' && f !== 're_path' && f !== 'url') return;
      const args = n.childForFieldName('arguments')?.namedChildren.filter(Boolean) ?? [];
      const p = args[0]?.type === 'string' ? args[0].text.replace(/^[rbu]*["']|["']$/g, '') : null;
      const view = args[1]?.text ?? null;
      if (p === null || !view || /^include\(/.test(view)) return;
      out.push(routeSymbol({ verb: 'all', path: '/' + p.replace(/^\^|\$$/g, ''), handler: view.replace(/\.as_view\(.*\)$/s, '').slice(0, 80), controller: null, framework: 'django', line: n.startPosition.row + 1 }));
    });
  }
  return out;
}
