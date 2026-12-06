// Rails form helpers inside ERB tags (f.text_field :email, disabled: !admin?, required: true; text_field_tag;
// simple_form f.input), parsed with the Ruby grammar — not regex — so nested hashes/ternaries are handled.
import type Parser from 'web-tree-sitter';
import type { ConditionFact, FieldFact } from '../domain.ts';
import { parseWith } from '../parse/treesitter.ts';
import { cond } from '../parse/util.ts';

type Node = Parser.SyntaxNode;
const BUILDER = new Set('text_field email_field password_field number_field telephone_field phone_field url_field search_field date_field datetime_field datetime_local_field time_field month_field week_field color_field range_field text_area textarea check_box checkbox radio_button select collection_select collection_check_boxes collection_radio_buttons grouped_collection_select time_zone_select date_select datetime_select time_select file_field rich_text_area rich_textarea submit button input association'.split(' '));
const TAGS = /^(text_field|email_field|password_field|number_field|text_area|textarea|check_box|checkbox|radio_button|select|submit|button|date_field|search_field|file_field|telephone_field|url_field|range_field|color_field)_tag$/;

const sym = (n: Node | null | undefined): string | null => {
  if (!n) return null;
  if (n.type === 'simple_symbol') return n.text.slice(1);
  if (n.type === 'string') return n.namedChildren.filter((c) => c?.type === 'string_content').map((c) => c.text).join('');
  return null;
};

function pairs(args: Node[]): Map<string, Node> {
  const m = new Map<string, Node>();
  const add = (p: Node) => {
    const k = (p.childForFieldName('key')?.text ?? '').replace(/^:|:$/g, '');
    const v = p.childForFieldName('value');
    if (!k || !v) return;
    if (/^(html|input_html|data)$/.test(k) && v.type === 'hash') {
      for (const q of v.namedChildren) if (q?.type === 'pair') add(q);
    } else m.set(k, v);
  };
  for (const a of args) {
    if (a.type === 'pair') add(a);
    else if (a.type === 'hash') for (const p of a.namedChildren) if (p?.type === 'pair') add(p);
  }
  return m;
}

export async function erbFormFields(text: string, h: { conditionsAt: (off: number) => ConditionFact[]; lineAt: (off: number) => number }): Promise<FieldFact[]> {
  const out: FieldFact[] = [];
  const labels = new Map<string, string>();
  for (const m of text.matchAll(/<%=?-?([\s\S]*?)-?%>/g)) {
    const code = m[1]!;
    if (!/(_field|_area|check_?box|radio_button|select|submit|button|\.input|\.association|\.label|_tag)\b/.test(code)) continue;
    let tree: Parser.Tree;
    try { tree = await parseWith('ruby', code.replace(/\bdo\s*(\|[^|]*\|)?\s*$/, '')); } catch { continue; }
    const visit = (n: Node) => {
      if (n.type === 'call') {
        const method = n.childForFieldName('method')?.text ?? '';
        const recv = n.childForFieldName('receiver');
        const args = n.childForFieldName('arguments')?.namedChildren.filter(Boolean) ?? [];
        const isBuilder = recv && BUILDER.has(method) && /^\w+$/.test(recv.text);
        const isTag = !recv && TAGS.test(method);
        if (recv && method === 'label' && /^\w+$/.test(recv.text)) { const nm = sym(args[0]); const t = sym(args[1]); if (nm) labels.set(nm, t ?? nm.replace(/_/g, ' ')); }
        if (isBuilder || isTag) {
          const control = isTag ? method.replace(/_tag$/, '') : method;
          const p = pairs(args);
          const first = sym(args[0]);
          const isButton = /^(submit|button)$/.test(control);
          const conditions: ConditionFact[] = [];
          for (const [k, eff] of [['disabled', 'disabled'], ['required', 'required'], ['readonly', 'readonly'], ['hidden', 'hidden']] as const) {
            const v = p.get(k);
            if (v && v.text !== 'false' && v.text !== 'nil') conditions.push(cond(eff, v.text === 'true' ? 'true' : v.text, 'rails-form-helper'));
          }
          if (/(^|\s)(hidden|d-none)(\s|$)/.test(sym(p.get('class')) ?? '')) conditions.push(cond('hidden', 'class (initially)', 'rails-form-helper'));
          conditions.push(...h.conditionsAt(m.index!));
          const name = isButton ? (first ?? control) : (first ?? control);
          out.push({
            name, label: sym(p.get('placeholder')) ?? sym(p.get('label')) ?? (isButton ? first : null), control: `rails:${control}`,
            binding: !isButton && first ? `${isTag ? '' : recv!.text + '.'}${first}` : null,
            line: h.lineAt(m.index!), domId: sym(p.get('id')) ?? null, conditions,
          });
          return;
        }
      }
      for (const c of n.namedChildren) if (c) visit(c);
    };
    visit(tree.rootNode);
    tree.delete();
  }
  for (const f of out) if (!f.label && labels.has(f.name)) f.label = labels.get(f.name)!;
  return out;
}
