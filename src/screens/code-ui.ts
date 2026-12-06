// UIs built in code, read from the tree-sitter parse (Python / Java / C#):
//   Tkinter (+ttk, customtkinter, ttkbootstrap), PyQt/PySide (hand-written and pyuic output), Streamlit,
//   Django forms / WTForms (Flask-WTF), Java Swing, WinForms *.Designer.cs.
// Plus code toggles in any of those languages — setVisible / setEnabled / setDisable / setHidden /
// setEditable / setVisibility(View.GONE) / disableProperty().bind(..) / x.Visible = .. / x.IsEnabled = .. /
// Tk config(state=..) / pack_forget() — emitted as DomToggles keyed by widget id, so they join to fields
// declared in XML/XAML/FXML/.ui files or in code. A toggle inside an `if` carries that branch's condition.
import type Parser from 'web-tree-sitter';
import type { ConditionEffect, ConditionFact, DomToggle, FieldFact, Platform, ScreenFact } from '../domain.ts';
import { cond, negate } from '../parse/util.ts';

type Node = Parser.SyntaxNode;
type Lang = 'python' | 'java' | 'c_sharp';

interface Call { node: Node; recv: string | null; method: string; args: Node[]; kwargs: Map<string, Node> }

const CALL_TYPES: Record<Lang, string> = { python: 'call', java: 'method_invocation', c_sharp: 'invocation_expression' };
const NEW_TYPES: Record<Lang, string> = { python: 'call', java: 'object_creation_expression', c_sharp: 'object_creation_expression' };

function walk(n: Node, fn: (n: Node) => void) { fn(n); for (const c of n.namedChildren) if (c) walk(c, fn); }

function asCall(n: Node, lang: Lang): Call | null {
  if (n.type !== CALL_TYPES[lang]) return null;
  let recv: string | null = null;
  let method = '';
  if (lang === 'python') {
    const f = n.childForFieldName('function');
    if (!f) return null;
    if (f.type === 'attribute') { recv = f.childForFieldName('object')?.text ?? null; method = f.childForFieldName('attribute')?.text ?? ''; }
    else method = f.text;
  } else if (lang === 'java') {
    recv = n.childForFieldName('object')?.text ?? null;
    method = n.childForFieldName('name')?.text ?? '';
  } else {
    const f = n.childForFieldName('function');
    if (f?.type === 'member_access_expression') { recv = f.childForFieldName('expression')?.text ?? null; method = f.childForFieldName('name')?.text ?? ''; }
    else method = f?.text ?? '';
  }
  const argList = n.childForFieldName('arguments');
  const args: Node[] = [];
  const kwargs = new Map<string, Node>();
  for (const a of argList?.namedChildren ?? []) {
    if (!a) continue;
    if (a.type === 'keyword_argument') { const k = a.childForFieldName('name')?.text; const v = a.childForFieldName('value'); if (k && v) kwargs.set(k, v); }
    else if (a.type === 'argument') { const nc = a.namedChildren.filter(Boolean); const nm = a.childForFieldName('name') ?? (nc.length > 1 && nc[0]?.type === 'name_colon' ? nc[0] : null); const v = nc[nc.length - 1]; if (nm && v) kwargs.set(nm.text.replace(/:$/, ''), v); else if (v) args.push(v); }
    else if (a.type !== 'comment') args.push(a);
  }
  return { node: n, recv, method, args, kwargs };
}

/** Constructor class name: new JButton(..) / new TextBox() / QLineEdit(..) / tk.Entry(..) → last segment. */
function newClass(n: Node, lang: Lang): { cls: string; args: Node[]; kwargs: Map<string, Node> } | null {
  if (lang === 'python') {
    const c = asCall(n, lang);
    if (!c) return null;
    return /^[A-Z]/.test(c.method) ? { cls: c.method, args: c.args, kwargs: c.kwargs } : null;
  }
  if (n.type !== NEW_TYPES[lang]) return null;
  const t = n.childForFieldName('type')?.text ?? '';
  const args = (n.childForFieldName('arguments')?.namedChildren ?? []).filter(Boolean).map((a) => (a.type === 'argument' ? a.namedChildren[a.namedChildren.length - 1] ?? a : a));
  return { cls: t.replace(/<.*$/, '').split('.').pop()!, args, kwargs: new Map() };
}

export const strValue = (n: Node | null | undefined): string | null => {
  if (!n) return null;
  if (/^(string|string_literal|verbatim_string_literal|interpreted_string_literal)$/.test(n.type)) return n.text.replace(/^[rubfRUBF@$]*("""|'''|"|')/, '').replace(/("""|'''|"|')$/, '');
  if (n.type === 'call' || n.type === 'invocation_expression' || n.type === 'method_invocation') { // _translate("Form", "Save") / tr("Save") / getString(..)
    const args = n.childForFieldName('arguments')?.namedChildren.filter(Boolean) ?? [];
    const s = args.map((a) => strValue(a.type === 'argument' ? a.namedChildren[0] : a)).filter(Boolean);
    return s.length ? s[s.length - 1]! : null;
  }
  return null;
};

/** Widget id from a receiver chain: self.ui.saveBtn → saveBtn; findViewById(R.id.save) → save; binding.save → save. */
function idFromRecv(recv: string | null, aliases: Map<string, string>): string | null {
  if (!recv) return null;
  const r = recv.match(/R\.id\.(\w+)/);
  if (r) return r[1]!;
  const clean = recv.replace(/^\(\s*\w+\s*\)\s*/, '').replace(/^(self|this|base)\./, '');
  const last = clean.split('.').pop()!.replace(/\(\)$/, '');
  if (!/^[A-Za-z_]\w*$/.test(last)) return null;
  return aliases.get(last) ?? last;
}

/** Conditions from enclosing if/elif/else branches (innermost first). */
function branchConditions(n: Node, lang: Lang, stopAt: Node | null = null): string[] {
  const out: string[] = [];
  let child = n;
  for (let p = n.parent; p && p !== stopAt; child = p, p = p.parent) {
    if (/^(function_definition|method_declaration|constructor_declaration|lambda|class_definition|class_declaration|local_function_statement)$/.test(p.type)) break;
    if (p.type === 'if_statement' || p.type === 'elif_clause') {
      const c = p.childForFieldName('condition')?.text.replace(/^\((.*)\)$/s, '$1').trim();
      if (!c) continue;
      const cons = p.childForFieldName('consequence');
      const inCons = cons && child.startIndex >= cons.startIndex && child.endIndex <= cons.endIndex;
      out.push(inCons ? c : negate(c));
    }
    if (p.type === 'else_clause' && lang === 'python') { /* handled by the parent if_statement on next iteration */ }
  }
  return out;
}

const enclosing = (n: Node, types: RegExp): Node | null => { for (let p = n.parent; p; p = p.parent) if (types.test(p.type)) return p; return null; };
const nameOfNode = (n: Node | null) => n?.childForFieldName('name')?.text ?? null;

// ---------- code toggles ----------

const BOOL = (s: string) => (/^(true|True)$/.test(s) ? true : /^(false|False)$/.test(s) ? false : null);

/** True when `name` is a loop variable or parameter in scope at `n`, so it stands for many widgets, not one. */
function boundLocally(n: Node, name: string): boolean {
  for (let p: Node | null = n.parent; p; p = p.parent) {
    if (/^(for_statement|for_in_clause|enhanced_for_statement|foreach_statement)$/.test(p.type)) {
      const v = p.childForFieldName('left') ?? p.childForFieldName('name');
      if (v && new RegExp(String.raw`(^|[\s,(])${name}($|[\s,)])`).test(v.text)) return true;
    }
    if (/^(function_definition|lambda|method_declaration|constructor_declaration|local_function_statement|lambda_expression)$/.test(p.type)) {
      const params = p.childForFieldName('parameters');
      if (params && params.namedChildren.some((c) => (c.childForFieldName('name')?.text ?? c.text.split(/[\s:=]/)[0]) === name || c.text.split(/\s+/).at(-1) === name)) return true;
    }
  }
  return false;
}

export function codeToggles(root: Node, lang: Lang): DomToggle[] {
  const out: DomToggle[] = [];
  const aliases = new Map<string, string>();
  walk(root, (n) => { // Button b = findViewById(R.id.save) / b = (Button) findViewById(R.id.save)
    if ((n.type === 'variable_declarator' || n.type === 'assignment_expression' || n.type === 'assignment') && /findViewById|R\.id\./.test(n.text)) {
      const name = (n.childForFieldName('name') ?? n.childForFieldName('left'))?.text.replace(/^(this|self)\./, '');
      const id = n.text.match(/R\.id\.(\w+)/)?.[1];
      if (name && id) aliases.set(name, id);
    }
  });
  const emit = (n: Node, recv: string | null, effectIfTrue: ConditionEffect, effectIfFalse: ConditionEffect, value: string) => {
    const id = idFromRecv(recv, aliases);
    if (!id) return;
    if (recv && /^\w+$/.test(recv) && boundLocally(n, recv)) return; // `for w in widgets: w.hide()` names no particular widget
    const where = nameOfNode(enclosing(n, /^(function_definition|method_declaration|constructor_declaration|local_function_statement)$/));
    const branches = branchConditions(n, lang);
    const b = BOOL(value.trim());
    let effect: ConditionEffect;
    let expr: string;
    if (b !== null) { effect = b ? effectIfTrue : effectIfFalse; expr = branches.length ? branches.reverse().join(' && ') : 'true'; }
    else { effect = effectIfTrue; expr = [...branches.reverse(), value.trim()].join(' && '); }
    out.push({ domId: id, condition: cond(effect, expr, `code:${lang}${where ? ` ${where}()` : ''}`) });
  };
  const visibilityValue = (v: string): { effect: ConditionEffect; expr: string } | null => {
    const t = v.match(/^(.*?)\?\s*(?:View\.)?VISIBLE\s*:\s*(?:View\.)?(GONE|INVISIBLE)$/s) ?? v.match(/^(.*?)\?\s*Visibility\.Visible\s*:\s*Visibility\.(Collapsed|Hidden)$/s);
    if (t) return { effect: 'shown', expr: t[1]!.trim() };
    const f = v.match(/^(.*?)\?\s*(?:View\.)?(GONE|INVISIBLE)\s*:\s*(?:View\.)?VISIBLE$/s) ?? v.match(/^(.*?)\?\s*Visibility\.(Collapsed|Hidden)\s*:\s*Visibility\.Visible$/s);
    if (f) return { effect: 'hidden', expr: f[1]!.trim() };
    if (/(GONE|INVISIBLE|Collapsed|Hidden)$/.test(v)) return { effect: 'hidden', expr: 'true' };
    if (/(VISIBLE|Visible)$/.test(v)) return { effect: 'shown', expr: 'true' };
    return null;
  };
  walk(root, (n) => {
    const c = asCall(n, lang);
    if (c) {
      const arg = c.args[0]?.text ?? '';
      switch (c.method) {
        case 'setVisible': return emit(n, c.recv, 'shown', 'hidden', arg);
        case 'setHidden': return emit(n, c.recv, 'hidden', 'shown', arg);
        case 'setEnabled': return emit(n, c.recv, 'enabled', 'disabled', arg);
        case 'setDisabled': case 'setDisable': return emit(n, c.recv, 'disabled', 'enabled', arg);
        case 'setEditable': return emit(n, c.recv, 'enabled', 'readonly', arg);
        case 'setReadOnly': return emit(n, c.recv, 'readonly', 'enabled', arg);
        case 'setVisibility': { const v = visibilityValue(arg); if (v) emit(n, c.recv, v.effect, v.effect, v.expr === 'true' ? 'true' : v.expr); return; }
        case 'hide': case 'pack_forget': case 'grid_forget': case 'grid_remove': case 'place_forget': if (lang === 'python' || c.method === 'hide') emit(n, c.recv, 'hidden', 'hidden', 'true'); return;
        case 'show': if (lang === 'python') emit(n, c.recv, 'shown', 'shown', 'true'); return;
        case 'config': case 'configure': {
          const st = c.kwargs.get('state')?.text;
          if (st) emit(n, c.recv, /DISABLED|disabled/.test(st) ? 'disabled' : /readonly/i.test(st) ? 'readonly' : 'enabled', 'enabled', 'true');
          return;
        }
        case 'bind': { // x.disableProperty().bind(expr) / visibleProperty() / editableProperty()
          const m = c.recv?.match(/^(.*)\.(disable|visible|editable|managed)Property\(\)$/);
          if (m && c.args[0]) emit(n, m[1]!, m[2] === 'disable' ? 'disabled' : m[2] === 'editable' ? 'enabled' : 'shown', 'hidden', c.args[0].text);
          return;
        }
      }
      return;
    }
    if (n.type === 'assignment_expression' || (lang === 'python' && n.type === 'assignment')) {
      const left = n.childForFieldName('left');
      const right = n.childForFieldName('right');
      if (!left || !right) return;
      // Tk: self.btn['state'] = 'disabled'
      if (left.type === 'subscript' && /['"]state['"]/.test(left.text)) { emit(n, left.childForFieldName('value')?.text ?? null, /disabled/i.test(right.text) ? 'disabled' : 'enabled', 'enabled', 'true'); return; }
      const m = left.text.match(/^(.*)\.(Visible|Enabled|ReadOnly|IsEnabled|IsVisible|IsReadOnly|Visibility|disabled|visible|hidden)$/);
      if (!m) return;
      const prop = m[2]!;
      if (prop === 'Visibility') { const v = visibilityValue(right.text); if (v) emit(n, m[1]!, v.effect, v.effect, v.expr); return; }
      const map: Record<string, [ConditionEffect, ConditionEffect]> = { Visible: ['shown', 'hidden'], IsVisible: ['shown', 'hidden'], visible: ['shown', 'hidden'], Enabled: ['enabled', 'disabled'], IsEnabled: ['enabled', 'disabled'], ReadOnly: ['readonly', 'enabled'], IsReadOnly: ['readonly', 'enabled'], disabled: ['disabled', 'enabled'], hidden: ['hidden', 'shown'] };
      const [t, f] = map[prop]!;
      emit(n, m[1]!, t, f, right.text);
    }
  });
  return out;
}

// ---------- code-built screens ----------

interface Kit { framework: string; platform: Platform; controls: Set<string>; screenBases: RegExp; labelKw: string[] }

const TK_CONTROLS = 'Entry Text Button Checkbutton Radiobutton Scale Spinbox Combobox Listbox OptionMenu Menubutton CTkEntry CTkTextbox CTkButton CTkCheckBox CTkSwitch CTkRadioButton CTkComboBox CTkOptionMenu CTkSlider CTkSegmentedButton DateEntry Meter Floodgauge';
const QT_CONTROLS = 'QLineEdit QTextEdit QPlainTextEdit QPushButton QToolButton QCheckBox QRadioButton QComboBox QFontComboBox QSpinBox QDoubleSpinBox QSlider QDial QDateEdit QTimeEdit QDateTimeEdit QCalendarWidget QKeySequenceEdit QCommandLinkButton QListWidget';
const SWING_CONTROLS = 'JTextField JPasswordField JFormattedTextField JTextArea JEditorPane JTextPane JComboBox JCheckBox JRadioButton JButton JToggleButton JSlider JSpinner JList JMenuItem JCheckBoxMenuItem';
const WINFORMS_CONTROLS = 'TextBox MaskedTextBox RichTextBox ComboBox ListBox CheckedListBox CheckBox RadioButton Button NumericUpDown DateTimePicker MonthCalendar TrackBar DomainUpDown';

const KITS: Record<string, Kit> = {
  tkinter: { framework: 'tkinter', platform: 'desktop', controls: new Set(TK_CONTROLS.split(' ')), screenBases: /^(tk\.|tkinter\.|ttk\.|ctk\.|customtkinter\.|ttkb?\.)?(Tk|Frame|Toplevel|LabelFrame|CTk|CTkFrame|CTkToplevel|Window)$/, labelKw: ['text', 'placeholder_text'] },
  qt: { framework: 'pyqt', platform: 'desktop', controls: new Set(QT_CONTROLS.split(' ')), screenBases: /(QWidget|QMainWindow|QDialog|QWizardPage|QWizard|QFrame|QGroupBox|QDockWidget)$/, labelKw: ['text'] },
  swing: { framework: 'swing', platform: 'desktop', controls: new Set(SWING_CONTROLS.split(' ')), screenBases: /^(JFrame|JDialog|JPanel|JInternalFrame|JApplet|JWindow)$/, labelKw: [] },
  winforms: { framework: 'winforms', platform: 'desktop', controls: new Set(WINFORMS_CONTROLS.split(' ')), screenBases: /(Form|UserControl)$/, labelKw: [] },
};

function kitFor(lang: Lang, text: string, path: string): Kit | null {
  if (lang === 'python') {
    if (/^\s*(from|import)\s+(PyQt[56]|PySide[26]|qtpy)\b/m.test(text)) return { ...KITS.qt!, framework: /PySide/.test(text) ? 'pyside' : 'pyqt' };
    if (/^\s*(from|import)\s+(tkinter|Tkinter|customtkinter|ttkbootstrap)\b/m.test(text)) return KITS.tkinter!;
  }
  if (lang === 'java' && /^\s*import\s+javax\.swing\b/m.test(text)) return KITS.swing!;
  if (lang === 'c_sharp' && (/\.Designer\.cs$/.test(path) && /System\.Windows\.Forms/.test(text))) return KITS.winforms!;
  return null;
}

/** Tkinter / PyQt / Swing / WinForms Designer screens. */
export function codeBuiltScreens(root: Node, lang: Lang, path: string, text: string): ScreenFact[] {
  const kit = kitFor(lang, text, path);
  if (!kit) return [];
  const screens = new Map<string, ScreenFact>();
  const base = path.split('/').pop()!.replace(/(\.Designer)?\.\w+$/, '');
  const screenOf = (n: Node): ScreenFact => {
    const cls = enclosing(n, /^(class_definition|class_declaration)$/);
    const name = nameOfNode(cls) ?? base;
    let s = screens.get(name);
    if (!s) {
      const kind = /Dialog/.test(cls?.text.slice(0, 200) ?? '') ? 'dialog' : /(MainWindow|JFrame|Tk\b|CTk\b|Form\b)/.test(cls?.text.slice(0, 200) ?? '') ? 'window' : 'view';
      s = { name, screenKind: kind, platform: kit.platform, framework: kit.framework, route: null, startLine: (cls?.startPosition.row ?? 0) + 1, fields: [] };
      screens.set(name, s);
    }
    return s;
  };
  const byId = new Map<string, FieldFact>();
  walk(root, (n) => {
    const nc = newClass(n, lang);
    if (!nc || !kit.controls.has(nc.cls)) return;
    // the variable it is assigned to
    const p = n.parent;
    let target: string | null = null;
    if (p?.type === 'assignment' || p?.type === 'assignment_expression') target = p.childForFieldName('left')?.text ?? null;
    else if (p?.type === 'variable_declarator') target = p.childForFieldName('name')?.text ?? null;
    else if (p?.type === 'equals_value_clause') target = p.parent?.childForFieldName('name')?.text ?? p.parent?.namedChildren[0]?.text ?? null;
    const domId = target ? target.replace(/^(self|this)\./, '').split('.').pop()! : null;
    const label = kit.labelKw.map((k) => strValue(nc.kwargs.get(k))).find(Boolean) ?? nc.args.map(strValue).find((s) => s && s.length < 80) ?? null;
    const conditions: ConditionFact[] = [];
    const st = nc.kwargs.get('state')?.text;
    if (st && /DISABLED|disabled/.test(st)) conditions.push(cond('disabled', 'true', `${kit.framework}-ctor`));
    if (st && /readonly/i.test(st)) conditions.push(cond('readonly', 'true', `${kit.framework}-ctor`));
    const f: FieldFact = { name: domId ?? label ?? nc.cls, label, control: nc.cls, binding: strValue(nc.kwargs.get('textvariable')) ?? nc.kwargs.get('textvariable')?.text ?? nc.kwargs.get('variable')?.text ?? nc.kwargs.get('command')?.text ?? null, line: n.startPosition.row + 1, domId, conditions };
    screenOf(n).fields.push(f);
    if (domId) byId.set(domId, f);
  });
  // labels/props set after construction: x.setText("Save") / x.Text = "Save" / x.setPlaceholderText(..) / x.setObjectName("..")
  walk(root, (n) => {
    const c = asCall(n, lang);
    if (c && /^(setText|setPlaceholderText|setToolTip|setTitle)$/.test(c.method)) {
      const f = byId.get(idFromRecv(c.recv, new Map()) ?? '');
      const s = strValue(c.args[0]);
      if (f && s && (!f.label || c.method === 'setText')) f.label = s.replace(/&/g, '');
    }
    if (lang === 'c_sharp' && n.type === 'assignment_expression') {
      const m = n.childForFieldName('left')?.text.match(/^(?:this\.)?(\w+)\.(Text|PlaceholderText)$/);
      const f = m ? byId.get(m[1]!) : undefined;
      const s = strValue(n.childForFieldName('right'));
      if (f && s && (m![2] === 'Text' || !f.label)) f.label = s;
    }
  });
  return [...screens.values()].filter((s) => s.fields.length);
}

// ---------- Streamlit ----------

const ST_WIDGETS = new Set('text_input number_input text_area selectbox multiselect slider select_slider checkbox toggle radio button form_submit_button date_input time_input file_uploader color_picker chat_input download_button camera_input data_editor pills segmented_control feedback link_button'.split(' '));

export function streamlitScreen(root: Node, path: string, text: string): ScreenFact | null {
  if (!/^\s*(import streamlit|from streamlit)\b/m.test(text)) return null;
  const fields: FieldFact[] = [];
  walk(root, (n) => {
    const c = asCall(n, 'python');
    if (!c || !ST_WIDGETS.has(c.method) || !c.recv) return;
    const label = strValue(c.args[0]) ?? strValue(c.kwargs.get('label'));
    const key = strValue(c.kwargs.get('key'));
    const conditions: ConditionFact[] = branchConditions(n, 'python').reverse().map((e) => cond('shown', e, 'streamlit-if'));
    const dis = c.kwargs.get('disabled')?.text;
    if (dis && dis !== 'False') conditions.push(cond('disabled', dis === 'True' ? 'true' : dis, 'streamlit-arg'));
    const p = n.parent;
    const binding = p?.type === 'assignment' ? p.childForFieldName('left')?.text ?? null : null;
    fields.push({ name: key ?? binding ?? label ?? c.method, label, control: `st.${c.method}`, binding, line: n.startPosition.row + 1, domId: key, conditions });
  });
  if (!fields.length) return null;
  const base = path.split('/').pop()!.replace(/\.py$/, '');
  const isPage = /(^|\/)pages\//.test(path);
  return { name: base.replace(/^\d+_/, '').replace(/_/g, ' '), screenKind: 'page', platform: 'web', framework: 'streamlit', route: isPage ? '/' + base.replace(/^\d+_/, '') : '/', startLine: 1, fields };
}

// ---------- Django forms / WTForms ----------

export function pythonFormScreens(root: Node, text: string): ScreenFact[] {
  if (!/\b(django|wtforms|flask_wtf)\b/.test(text)) return [];
  const out: ScreenFact[] = [];
  walk(root, (n) => {
    if (n.type !== 'class_definition') return;
    const bases = n.childForFieldName('superclasses')?.text ?? '';
    const isDjango = /\b(forms\.)?(Form|ModelForm)\b/.test(bases) && /django/.test(text);
    const isWtf = /\b(FlaskForm|Form)\b/.test(bases) && /(wtforms|flask_wtf)/.test(text);
    if (!isDjango && !isWtf) return;
    const framework = isDjango ? 'django-forms' : 'wtforms';
    const fields: FieldFact[] = [];
    const body = n.childForFieldName('body');
    for (const st of body?.namedChildren ?? []) {
      const asg = st?.type === 'expression_statement' ? st.namedChildren[0] : null;
      if (asg?.type === 'assignment') {
        const name = asg.childForFieldName('left')?.text;
        const right = asg.childForFieldName('right');
        const c = right ? asCall(right, 'python') : null;
        if (!name || !c || !/Field$|Choice|Select/.test(c.method)) continue;
        const conditions: ConditionFact[] = [];
        const req = c.kwargs.get('required')?.text;
        if (isDjango && req !== 'False') conditions.push(cond('required', 'true', 'django-form'));
        if (isWtf && /DataRequired|InputRequired/.test(c.kwargs.get('validators')?.text ?? '')) conditions.push(cond('required', 'true', 'wtforms-validator'));
        if (c.kwargs.get('disabled')?.text === 'True') conditions.push(cond('disabled', 'true', framework));
        const widget = c.kwargs.get('widget')?.text.match(/(\w+)(\(|$)/)?.[1];
        fields.push({ name, label: strValue(c.kwargs.get('label')) ?? strValue(c.args[0]), control: widget ? `${c.method}/${widget}` : c.method, binding: name, line: asg.startPosition.row + 1, domId: `id_${name}`, conditions });
      }
      // class Meta: model = X; fields = [...]
      if (st?.type === 'class_definition' && nameOfNode(st) === 'Meta') {
        const m = st.text.match(/fields\s*=\s*[[(]([^\])]*)[\])]/);
        for (const f of m?.[1]?.matchAll(/['"](\w+)['"]/g) ?? []) if (!fields.some((x) => x.name === f[1])) fields.push({ name: f[1]!, label: null, control: 'model-field', binding: f[1]!, line: st.startPosition.row + 1, domId: `id_${f[1]}`, conditions: [] });
      }
    }
    // __init__ tweaks: self.fields['x'].disabled = True / .required = False / .widget = HiddenInput()
    walk(n, (a) => {
      if (a.type !== 'assignment') return;
      const m = a.childForFieldName('left')?.text.match(/fields\[['"](\w+)['"]\]\.(disabled|required)$/);
      if (!m) return;
      const f = fields.find((x) => x.name === m[1]);
      const v = a.childForFieldName('right')?.text ?? '';
      const branches = branchConditions(a, 'python').reverse();
      if (!f) return;
      if (m[2] === 'disabled') f.conditions.push(cond(v === 'False' ? 'enabled' : 'disabled', [...branches, v === 'True' || v === 'False' ? '' : v].filter(Boolean).join(' && ') || 'true', 'form-init'));
      else if (v === 'False') f.conditions = f.conditions.filter((c) => c.effect !== 'required').concat(branches.length ? [cond('required', negate(branches.join(' && ')), 'form-init')] : []);
    });
    out.push({ name: nameOfNode(n) ?? 'Form', screenKind: 'form', platform: 'web', framework, route: null, startLine: n.startPosition.row + 1, fields });
  });
  return out;
}
