// Express / Fastify / Koa-router / Hono routes and NestJS controllers from the TypeScript AST.
import ts from 'typescript';
import type { SymbolFact } from '../domain.ts';
import { HTTP_VERBS, joinPath, routeSymbol } from './routes.ts';

const VERBS = new Set<string>(HTTP_VERBS);
const NEST_VERBS: Record<string, string> = { Get: 'get', Post: 'post', Put: 'put', Patch: 'patch', Delete: 'delete', Head: 'head', Options: 'options', All: 'all' };

const str = (n: ts.Node | undefined): string | null => (n && (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) ? n.text : null);

function handlerName(n: ts.Node | undefined, sf: ts.SourceFile): string | null {
  if (!n) return null;
  if (ts.isIdentifier(n)) return n.text;
  if (ts.isPropertyAccessExpression(n)) return n.getText(sf);
  if (ts.isCallExpression(n)) return handlerName(n.expression, sf) ?? 'inline';
  return 'inline';
}

export function nodeServerRoutes(sf: ts.SourceFile, text: string): SymbolFact[] {
  const out: SymbolFact[] = [];
  const hasServerLib = /from\s+['"](express|fastify|koa-router|@koa\/router|hono|@nestjs\/common|restify)['"]|require\(\s*['"](express|fastify|koa-router|@koa\/router|hono|restify)['"]\s*\)/.test(text);
  const line = (n: ts.Node) => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

  const visit = (n: ts.Node) => {
    // NestJS: @Controller('users') class X { @Get(':id') findOne() {} }
    if (ts.isClassDeclaration(n) && n.name) {
      const decos = ts.getDecorators(n) ?? [];
      const ctrl = decos.map((d) => d.expression).find((e) => ts.isCallExpression(e) && ts.isIdentifier(e.expression) && e.expression.text === 'Controller') as ts.CallExpression | undefined;
      if (ctrl) {
        const a0 = ctrl.arguments[0];
        const prefix = str(a0) ?? (a0 && ts.isObjectLiteralExpression(a0) ? str((a0.properties.find((p) => p.name?.getText(sf) === 'path') as ts.PropertyAssignment | undefined)?.initializer) : null);
        for (const m of n.members) {
          if (!ts.isMethodDeclaration(m) || !m.name) continue;
          for (const d of ts.getDecorators(m) ?? []) {
            const e = d.expression;
            if (!ts.isCallExpression(e) || !ts.isIdentifier(e.expression)) continue;
            const verb = NEST_VERBS[e.expression.text];
            if (!verb) continue;
            out.push(routeSymbol({ verb, path: joinPath(prefix, str(e.arguments[0])), handler: `${n.name.text}.${m.name.getText(sf)}`, controller: n.name.text, framework: 'nestjs', line: line(m), endLine: sf.getLineAndCharacterOfPosition(m.getEnd()).line + 1 }));
          }
        }
      }
    }
    if (hasServerLib && ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
      const method = n.expression.name.text;
      // app.get('/x', h) / router.post('/x', mw, h) / fastify.get('/x', opts, h)
      if (VERBS.has(method)) {
        const p = str(n.arguments[0]);
        if (p !== null && (p.startsWith('/') || p === '*')) {
          const prefix = routePrefix(n.expression.expression);
          out.push(routeSymbol({ verb: method, path: joinPath(prefix, p), handler: handlerName(n.arguments[n.arguments.length - 1], sf), controller: null, framework: frameworkOf(text), line: line(n) }));
        } else if (n.arguments.length && !p) {
          // app.route('/books').get(h).post(h): walk down the chain to the .route('/books') call
          const rp = routePrefix(n.expression.expression);
          if (rp) out.push(routeSymbol({ verb: method, path: joinPath(rp), handler: handlerName(n.arguments[n.arguments.length - 1], sf), controller: null, framework: frameworkOf(text), line: line(n) }));
        }
      }
      // fastify.route({ method: 'GET', url: '/x', handler })
      if (method === 'route' && n.arguments[0] && ts.isObjectLiteralExpression(n.arguments[0])) {
        const props = new Map(n.arguments[0].properties.filter(ts.isPropertyAssignment).map((p) => [p.name.getText(sf), p.initializer]));
        const url = str(props.get('url') ?? props.get('path'));
        const m = props.get('method');
        const verbs = m && ts.isArrayLiteralExpression(m) ? m.elements.map((e) => str(e)).filter((x): x is string => !!x) : [str(m) ?? 'get'];
        if (url) for (const v of verbs) out.push(routeSymbol({ verb: v.toLowerCase(), path: joinPath(url), handler: handlerName(props.get('handler'), sf), controller: null, framework: 'fastify', line: line(n) }));
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
}

function routePrefix(e: ts.Expression): string | null {
  for (let cur: ts.Expression = e; ts.isCallExpression(cur) && ts.isPropertyAccessExpression(cur.expression); cur = cur.expression.expression) {
    if (cur.expression.name.text === 'route') return str(cur.arguments[0]);
  }
  return null;
}

function frameworkOf(text: string): string {
  const m = text.match(/['"](express|fastify|koa-router|@koa\/router|hono|restify)['"]/);
  return m ? m[1]!.replace('@koa/router', 'koa-router') : 'node';
}
