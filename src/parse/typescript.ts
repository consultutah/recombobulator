// JS/TS/JSX/TSX via the TypeScript compiler API: symbols, JSX screens + fields + visibility rules, routes.
import ts from 'typescript';
import { nodeServerRoutes } from '../frameworks/node-routes.ts';
import { emptyFacts, type ConditionFact, type FieldFact, type FileFacts, type Platform, type ScreenFact, type SymbolFact } from '../domain.ts';
import { cleanComment, codeOf, cond, isDomainType, negate, signatureOf, snippet } from './util.ts';

const HTML_CONTROLS = new Set(['input', 'select', 'textarea', 'button']);
const LIB_CONTROLS = new Set(['TextInput', 'Switch', 'Picker', 'Checkbox', 'CheckBox', 'Radio', 'RadioGroup', 'Select', 'TextField', 'Button', 'IconButton', 'Slider', 'DatePicker', 'TimePicker', 'Input', 'Textarea', 'TextArea', 'Toggle', 'Autocomplete', 'Combobox', 'NumberInput', 'PasswordInput', 'SearchBar', 'SegmentedControl', 'Rating', 'Upload', 'FileInput', 'Dropdown', 'MultiSelect']);
const VALUE_PROPS = ['value', 'checked', 'selectedValue', 'defaultValue', 'isChecked', 'selected'];
const CHANGE_PROPS = ['onChange', 'onChangeText', 'onValueChange', 'onCheckedChange', 'onSelect', 'onToggle'];

const scriptKind = (lang: string) => ({ typescript: ts.ScriptKind.TS, tsx: ts.ScriptKind.TSX, javascript: ts.ScriptKind.JSX, jsx: ts.ScriptKind.JSX })[lang] ?? ts.ScriptKind.TSX;

type FnLike = ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression | ts.MethodDeclaration;

export function extractTs(filePath: string, text: string, lang: string): FileFacts {
  const sf = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKind(lang));
  const facts = emptyFacts(lang);
  const line = (pos: number) => sf.getLineAndCharacterOfPosition(pos).line + 1;
  const docOf = (n: ts.Node): string | null => {
    const ranges = ts.getLeadingCommentRanges(text, n.getFullStart()) ?? [];
    const raw = ranges.map((r) => text.slice(r.pos, r.end)).join('\n');
    return raw ? cleanComment(raw) : null;
  };
  const first = sf.statements[0];
  if (first) {
    const ranges = ts.getLeadingCommentRanges(text, 0) ?? [];
    const raw = ranges.map((r) => text.slice(r.pos, r.end)).join('\n');
    if (raw && (ranges.length > 1 || line(first.getStart()) - line(ranges.at(-1)!.end) > 0 || /@file|@module|@fileoverview/.test(raw))) facts.doc = cleanComment(raw);
  }
  const typeRefsOf = (n: ts.Node): string[] => {
    const out = new Set<string>();
    const walk = (x: ts.Node) => {
      if (ts.isTypeReferenceNode(x)) {
        const name = x.typeName.getText(sf).split('.').at(-1)!;
        if (isDomainType(name)) out.add(name);
      }
      if (ts.isExpressionWithTypeArguments(x)) {
        const name = x.expression.getText(sf).split('.').at(-1)!;
        if (isDomainType(name)) out.add(name);
      }
      ts.forEachChild(x, walk);
    };
    walk(n);
    return [...out];
  };
  const components = new Map<string, ts.Node>();
  const push = (s: Omit<SymbolFact, 'startLine' | 'endLine' | 'code' | 'signature'> & { node: ts.Node; docNode?: ts.Node }) => {
    const { node, docNode, ...rest } = s;
    const code = node.getText(sf);
    facts.symbols.push({ ...rest, doc: rest.doc ?? docOf(docNode ?? node), signature: signatureOf(code), startLine: line(node.getStart()), endLine: line(node.getEnd()), ...codeOf(code) });
  };
  const fn = (name: string, node: ts.Node, owner: string | null, fnNode: FnLike | null, docNode?: ts.Node) => {
    push({ kind: owner ? 'method' : 'function', className: owner, name, flavor: fnNode && ts.isArrowFunction(fnNode) ? 'arrow' : 'function', doc: null, members: [], typeRefs: fnNode ? typeRefsOf(fnNode).slice(0, 10) : [], bases: [], node, docNode });
    if (!owner && /^[A-Z]/.test(name) && fnNode && containsJsx(fnNode)) components.set(name, fnNode);
  };
  const unwrapFn = (e: ts.Expression | undefined): FnLike | null => {
    if (!e) return null;
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return e;
    if (ts.isCallExpression(e)) for (const a of e.arguments) { const f = unwrapFn(a); if (f) return f; } // memo(), forwardRef(), styled HOCs
    if (ts.isParenthesizedExpression(e) || ts.isAsExpression(e)) return unwrapFn(e.expression);
    return null;
  };
  const memberNames = (ms: ts.NodeArray<ts.Node>) => ms.map((m) => (m as { name?: ts.Node }).name?.getText(sf)).filter((x): x is string => !!x && !/^\[/.test(x));

  const visit = (n: ts.Node) => {
    if (ts.isFunctionDeclaration(n) && n.name) return fn(n.name.text, n, null, n);
    if (ts.isVariableStatement(n)) {
      for (const d of n.declarationList.declarations) {
        const f = unwrapFn(d.initializer);
        if (f && ts.isIdentifier(d.name)) fn(d.name.text, d, null, f, n);
        else if (d.initializer && ts.isObjectLiteralExpression(d.initializer) && ts.isIdentifier(d.name)) {
          for (const p of d.initializer.properties) {
            const pf = ts.isMethodDeclaration(p) ? p : ts.isPropertyAssignment(p) ? unwrapFn(p.initializer) : null;
            if (pf && p.name && ts.isIdentifier(p.name)) fn(p.name.text, p, d.name.text, pf);
          }
        }
      }
      return;
    }
    if (ts.isClassDeclaration(n) && n.name) {
      const cls = n.name.text;
      const members = memberNames(n.members.filter((m) => ts.isPropertyDeclaration(m)) as unknown as ts.NodeArray<ts.Node>);
      const ctor = n.members.find(ts.isConstructorDeclaration);
      ctor?.parameters.forEach((p) => p.modifiers?.length && members.push(p.name.getText(sf)));
      const bases = (n.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.expression.getText(sf)));
      push({ kind: 'class', className: cls, name: null, flavor: 'class', doc: null, members, typeRefs: typeRefsOf(n).slice(0, 20), bases, node: n });
      for (const m of n.members) {
        if ((ts.isMethodDeclaration(m) || ts.isGetAccessor(m) || ts.isSetAccessor(m)) && m.name) fn(m.name.getText(sf), m, cls, ts.isMethodDeclaration(m) ? m : null);
        else if (ts.isConstructorDeclaration(m)) fn('constructor', m, cls, null);
        else if (ts.isPropertyDeclaration(m) && unwrapFn(m.initializer)) fn(m.name.getText(sf), m, cls, unwrapFn(m.initializer));
      }
      if (/Component|PureComponent/.test(bases.join(' ')) && containsJsx(n)) components.set(cls, n);
      return;
    }
    if (ts.isInterfaceDeclaration(n)) {
      push({ kind: 'class', className: n.name.text, name: null, flavor: 'interface', doc: null, members: memberNames(n.members as unknown as ts.NodeArray<ts.Node>), typeRefs: typeRefsOf(n).slice(0, 20), bases: (n.heritageClauses ?? []).flatMap((h) => h.types.map((t) => t.expression.getText(sf))), node: n });
      return;
    }
    if (ts.isTypeAliasDeclaration(n) && ts.isTypeLiteralNode(n.type)) {
      push({ kind: 'class', className: n.name.text, name: null, flavor: 'type', doc: null, members: memberNames(n.type.members as unknown as ts.NodeArray<ts.Node>), typeRefs: typeRefsOf(n).slice(0, 20), bases: [], node: n });
      return;
    }
    if (ts.isEnumDeclaration(n)) {
      push({ kind: 'class', className: n.name.text, name: null, flavor: 'enum', doc: null, members: n.members.map((m) => m.name.getText(sf)), typeRefs: [], bases: [], node: n });
      return;
    }
    // CommonJS / prototype style: exports.foo = function, Foo.prototype.bar = function, module.exports = function
    if (ts.isExpressionStatement(n) && ts.isBinaryExpression(n.expression) && n.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const f = unwrapFn(n.expression.right);
      const left = n.expression.left.getText(sf);
      if (f) {
        const proto = left.match(/^([\w$]+)\.prototype\.([\w$]+)$/);
        const exp = left.match(/^(?:module\.)?exports\.([\w$]+)$/);
        if (proto) fn(proto[2]!, n, proto[1]!, f);
        else if (exp) fn(exp[1]!, n, null, f);
        else if (/^[\w$.]+$/.test(left)) fn(left.split('.').at(-1)!, n, left.includes('.') ? left.split('.').slice(0, -1).join('.') : null, f);
        return;
      }
    }
    if (ts.isModuleDeclaration(n) || ts.isModuleBlock(n) || ts.isExportAssignment(n)) ts.forEachChild(n, visit);
    if (ts.isExportAssignment(n)) { const f = unwrapFn(n.expression); if (f && !ts.isIdentifier(n.expression)) fn('default', n, null, f); }
  };
  sf.statements.forEach(visit);

  if (sf.languageVariant === ts.LanguageVariant.JSX || /<[A-Za-z]/.test(text)) {
    const platform: Platform = /from\s+['"]react-native['"]|require\(['"]react-native['"]\)/.test(text) ? 'mobile' : /from\s+['"]electron['"]/.test(text) ? 'desktop' : /chrome\.(runtime|tabs|storage)\b/.test(text) ? 'extension' : 'web';
    facts.routes = extractRoutes(sf);
    for (const [name, node] of components) {
      const screen = jsxScreen(sf, name, node, filePath, platform);
      if (screen) facts.screens.push(screen);
    }
  }
  facts.symbols.push(...nodeServerRoutes(sf, text));
  return facts;
}

function containsJsx(n: ts.Node): boolean {
  let found = false;
  const walk = (x: ts.Node) => {
    if (found) return;
    if (ts.isJsxElement(x) || ts.isJsxSelfClosingElement(x) || ts.isJsxFragment(x)) { found = true; return; }
    ts.forEachChild(x, walk);
  };
  walk(n);
  return found;
}

function attrs(sf: ts.SourceFile, el: ts.JsxOpeningLikeElement): Map<string, string> {
  const out = new Map<string, string>();
  for (const a of el.attributes.properties) {
    if (!ts.isJsxAttribute(a)) continue;
    const name = a.name.getText(sf);
    const init = a.initializer;
    if (!init) out.set(name, 'true');
    else if (ts.isStringLiteral(init)) out.set(name, JSON.stringify(init.text));
    else if (ts.isJsxExpression(init) && init.expression) out.set(name, init.expression.getText(sf));
  }
  return out;
}

const unq = (s: string | undefined) => (s && /^["'`].*["'`]$/.test(s) ? s.slice(1, -1) : s);

function jsxScreen(sf: ts.SourceFile, name: string, comp: ts.Node, filePath: string, platform: Platform): ScreenFact | null {
  const fields: FieldFact[] = [];
  const visit = (x: ts.Node) => {
    if (ts.isJsxSelfClosingElement(x) || ts.isJsxOpeningElement(x)) {
      const tag = x.tagName.getText(sf);
      const a = attrs(sf, x);
      const short = tag.split('.').at(-1)!;
      const isControl = HTML_CONTROLS.has(tag) || LIB_CONTROLS.has(short) || (/^[A-Z]/.test(short) && (VALUE_PROPS.some((p) => a.has(p)) && CHANGE_PROPS.some((p) => a.has(p))));
      if (isControl && !(tag === 'input' && unq(a.get('type')) === 'hidden')) {
        const elementNode = ts.isJsxOpeningElement(x) ? x.parent : x;
        const childText = ts.isJsxOpeningElement(x) ? x.parent.children.map((c) => (ts.isJsxText(c) ? c.text.trim() : '')).join(' ').trim() : '';
        const label = unq(a.get('label') ?? a.get('placeholder') ?? a.get('aria-label') ?? a.get('accessibilityLabel') ?? a.get('title')) ?? (childText || null);
        const binding = a.get('value') ?? a.get('checked') ?? a.get('selectedValue') ?? a.get('isChecked') ?? a.get('defaultValue') ?? null;
        const fieldName = unq(a.get('name') ?? a.get('id') ?? a.get('testID') ?? a.get('data-testid')) ?? (binding && /^[\w.]+$/.test(binding) ? binding : null) ?? label ?? short;
        fields.push({
          name: fieldName.slice(0, 120), label: label?.slice(0, 200) ?? null, control: tag === 'input' ? `input[${unq(a.get('type')) ?? 'text'}]` : tag,
          binding, line: sf.getLineAndCharacterOfPosition(x.getStart()).line + 1, domId: unq(a.get('id')) ?? null,
          conditions: [...propConditions(a), ...ancestorConditions(sf, elementNode, comp)],
        });
      }
    }
    ts.forEachChild(x, visit);
  };
  visit(comp);
  const pageLike = /(^|\/)(pages|screens|views|routes|app)\//.test(filePath) || /(Screen|Page|View)$/.test(name);
  if (!fields.length && !pageLike) return null;
  const kind = /(Modal|Dialog|Sheet|Drawer|Popover)$/.test(name) ? 'dialog' : /(Screen)$/.test(name) || /(^|\/)screens\//.test(filePath) ? 'screen' : pageLike ? 'page' : 'component';
  const nextRoute = filePath.match(/(?:^|\/)(?:src\/)?(?:pages|app)\/(.*?)(?:\/page|\/index)?\.(t|j)sx?$/)?.[1];
  return {
    name, screenKind: kind, platform, framework: platform === 'mobile' ? 'react-native' : 'react',
    route: nextRoute !== undefined ? '/' + nextRoute.replace(/^index$/, '') : null,
    startLine: sf.getLineAndCharacterOfPosition(comp.getStart()).line + 1, fields,
  };
}

function propConditions(a: Map<string, string>): ConditionFact[] {
  const out: ConditionFact[] = [];
  const v = (k: string) => a.get(k);
  for (const k of ['disabled', 'isDisabled']) if (v(k)) out.push(cond('disabled', v(k)!, 'prop'));
  if (v('editable')) out.push(cond('readonly', negate(v('editable')!), 'prop'));
  for (const k of ['readOnly', 'isReadOnly']) if (v(k)) out.push(cond('readonly', v(k)!, 'prop'));
  for (const k of ['hidden', 'aria-hidden']) if (v(k)) out.push(cond('hidden', v(k)!, 'prop'));
  for (const k of ['required', 'isRequired']) if (v(k)) out.push(cond('required', v(k)!, 'prop'));
  const style = v('style') ?? '';
  const none = style.match(/display\s*:\s*([^,}]*?)\?\s*['"]none['"]/);
  if (none) out.push(cond('hidden', none[1]!, 'style'));
  const cls = v('className') ?? '';
  const hid = cls.match(/([^`${}]+?)\s*\?\s*['"][^'"]*\b(hidden|d-none|invisible|sr-only)\b/);
  if (hid) out.push(cond('hidden', hid[1]!.replace(/^[\s(]+/, ''), 'className'));
  return out;
}

function within(n: ts.Node, container: ts.Node | undefined): boolean {
  return !!container && n.getStart() >= container.getStart() && n.getEnd() <= container.getEnd();
}

function ancestorConditions(sf: ts.SourceFile, el: ts.Node, comp: ts.Node): ConditionFact[] {
  const out: ConditionFact[] = [];
  let child: ts.Node = el;
  for (let p = el.parent; p && p !== comp.parent; child = p, p = p.parent) {
    if (ts.isBinaryExpression(p) && p.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && child === p.right) out.push(cond('shown', p.left.getText(sf), 'jsx-and'));
    if (ts.isConditionalExpression(p)) {
      if (child === p.whenTrue) out.push(cond('shown', p.condition.getText(sf), 'ternary'));
      if (child === p.whenFalse) out.push(cond('shown', negate(p.condition.getText(sf)), 'ternary'));
    }
    if (ts.isIfStatement(p)) {
      if (child === p.thenStatement) out.push(cond('shown', p.expression.getText(sf), 'if'));
      if (child === p.elseStatement) out.push(cond('shown', negate(p.expression.getText(sf)), 'if'));
    }
    if (ts.isBlock(p) && (p.parent === comp || ts.isFunctionLike(p.parent))) {
      // guard clauses before the statement that renders this element: `if (loading) return <Spinner/>`
      for (const s of p.statements) {
        if (s === child) break;
        if (ts.isIfStatement(s) && !s.elseStatement && returns(s.thenStatement)) out.push(cond('shown', negate(s.expression.getText(sf)), 'early-return'));
      }
    }
  }
  return out;
}

function returns(s: ts.Statement): boolean {
  return ts.isReturnStatement(s) || (ts.isBlock(s) && s.statements.some((x) => ts.isReturnStatement(x)));
}

function extractRoutes(sf: ts.SourceFile): Array<{ route: string; component: string }> {
  const out: Array<{ route: string; component: string }> = [];
  const compName = (expr: string | undefined) => expr?.match(/<\s*([A-Z][\w.]*)/)?.[1] ?? (expr && /^[A-Z][\w.]*$/.test(expr) ? expr : null);
  const visit = (x: ts.Node) => {
    if (ts.isJsxSelfClosingElement(x) || ts.isJsxOpeningElement(x)) {
      const tag = x.tagName.getText(sf);
      const a = attrs(sf, x);
      if (/(^|\.)Route$/.test(tag)) {
        const c = compName(a.get('element') ?? a.get('component') ?? a.get('Component'));
        if (c) out.push({ route: unq(a.get('path')) ?? (a.has('index') ? '/' : ''), component: c });
      }
      if (/\.Screen$/.test(tag)) {
        const c = compName(a.get('component'));
        if (c) out.push({ route: unq(a.get('name')) ?? c, component: c });
      }
    }
    if (ts.isObjectLiteralExpression(x)) {
      const get = (k: string) => x.properties.find((p): p is ts.PropertyAssignment => ts.isPropertyAssignment(p) && p.name.getText(sf) === k)?.initializer.getText(sf);
      const path = get('path');
      const c = compName(get('element') ?? get('component') ?? get('Component'));
      if (path && c) out.push({ route: unq(path)!, component: c });
    }
    ts.forEachChild(x, visit);
  };
  visit(sf);
  return out;
}
