// SwiftUI: every `struct X: View` is a screen; input controls inside `body` are fields.
// Visibility comes from enclosing `if` / `else` blocks; enablement from `.disabled(...)` etc.
import type Parser from 'web-tree-sitter';
import type { ConditionFact, FieldFact, ScreenFact } from '../domain.ts';
import { cond, negate } from '../parse/util.ts';
import type { TsTree } from '../parse/treesitter.ts';

type Node = Parser.SyntaxNode;

export const SWIFT_CONTROLS = new Set(['TextField', 'SecureField', 'TextEditor', 'Toggle', 'Picker', 'DatePicker', 'Stepper', 'Slider', 'ColorPicker', 'Button', 'NavigationLink', 'Link', 'Menu', 'PhotosPicker', 'ShareLink', 'Label']);
const SKIP_CONTROLS_AS_FIELDS = new Set(['Label']);

/** modifier name -> how it maps to a condition */
const MODIFIERS: Record<string, (args: string) => ConditionFact | null> = {
  disabled: (a) => cond('disabled', a, 'swift-modifier'),
  hidden: () => cond('hidden', 'true', 'swift-modifier'),
  opacity: (a) => (/[?<>=!]/.test(a) ? cond('hidden', `opacity(${a}) == 0`, 'swift-modifier') : null),
  allowsHitTesting: (a) => cond('enabled', a, 'swift-modifier'),
};

function controlName(call: Node): string | null {
  const head = call.namedChildren[0];
  return head?.type === 'simple_identifier' && SWIFT_CONTROLS.has(head.text) ? head.text : null;
}

function argsText(call: Node): string {
  const va = call.namedChildren.find((c) => c.type === 'call_suffix')?.namedChildren.find((c) => c.type === 'value_arguments');
  return va ? va.text.replace(/^\(|\)$/g, '') : '';
}

function ifCondition(ifNode: Node): string {
  const parts: string[] = [];
  for (const c of ifNode.children) {
    if (c.type === 'if') continue;
    if (c.type === '{') break;
    parts.push(c.text);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

/** True when `inner` sits in the else branch of `ifNode`. */
function inElse(ifNode: Node, inner: Node): boolean {
  const elseTok = ifNode.children.find((c) => c.type === 'else');
  return !!elseTok && inner.startIndex > elseTok.startIndex;
}

function fieldFor(call: Node, control: string, screenRoot: Node): FieldFact {
  const args = argsText(call);
  const text = call.text;
  const label = args.match(/^\s*"((?:\\.|[^"])*)"/)?.[1] ?? text.match(/(?:Text|Label)\(\s*"((?:\\.|[^"])*)"/)?.[1] ?? text.match(/systemName:\s*"([^"]+)"/)?.[1]?.concat(' icon') ?? null;
  const action = args.match(/action:\s*([\w.]+)/)?.[1] ?? text.match(/\{\s*(?:[\w]+\.)*(\w+)\(/)?.[1] ?? null;
  const binding = args.match(/\$([\w.]+)/)?.[1] ?? null;
  const conditions: ConditionFact[] = [];
  // chained modifiers: call_expression(navigation_expression(call, .mod), call_suffix(args))
  let cur: Node = call;
  while (cur.parent?.type === 'navigation_expression' && cur.parent.parent?.type === 'call_expression') {
    const nav = cur.parent;
    const mod = nav.namedChildren.find((c) => c.type === 'navigation_suffix')?.text.replace(/^\./, '') ?? '';
    const modCall = nav.parent!;
    const rule = MODIFIERS[mod]?.(argsText(modCall));
    if (rule) conditions.push(rule);
    cur = modCall;
  }
  // enclosing if / else blocks up to the view
  for (let p: Node | null = call.parent; p && p.id !== screenRoot.id; p = p.parent) {
    if (p.type === 'if_statement') {
      const c = ifCondition(p);
      if (c) conditions.push(cond('shown', inElse(p, call) ? negate(c) : c, 'if'));
    }
    if (p.type === 'switch_entry') conditions.push(cond('shown', p.text.split(':')[0]!.trim(), 'switch'));
  }
  return { name: binding ?? label ?? (action ? `${control}:${action}` : control), label, control, binding, line: call.startPosition.row + 1, domId: null, conditions };
}

export function extractSwiftUIScreens(t: TsTree): ScreenFact[] {
  const screens: ScreenFact[] = [];
  const visit = (n: Node) => {
    if (n.type === 'class_declaration' && n.child(0)?.type === 'struct') {
      const inherits = n.namedChildren.filter((c) => c.type === 'inheritance_specifier').map((c) => c.text);
      if (inherits.includes('View')) {
        const name = n.namedChildren.find((c) => c.type === 'type_identifier')?.text ?? 'View';
        const fields: FieldFact[] = [];
        const walk = (x: Node) => {
          if (x.type === 'call_expression') {
            const control = controlName(x);
            if (control && !SKIP_CONTROLS_AS_FIELDS.has(control)) fields.push(fieldFor(x, control, n));
          }
          for (const c of x.namedChildren) walk(c);
        };
        walk(n);
        const kind = /(Screen|Page)$/.test(name) ? 'screen' : /(Sheet|Dialog|Alert|Modal)$/.test(name) ? 'dialog' : /(Row|Cell|Card|Button|Badge|Icon)$/.test(name) ? 'component' : 'view';
        screens.push({ name, screenKind: kind, platform: 'apple', framework: 'swiftui', route: null, startLine: n.startPosition.row + 1, fields });
      }
    }
    for (const c of n.namedChildren) visit(c);
  };
  visit(t.tree.rootNode);
  return screens;
}
