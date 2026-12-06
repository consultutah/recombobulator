// XML-defined UIs: one small tolerant XML parser (elements, attributes, text, line numbers; skips comments,
// CDATA, PIs, doctype) and four extractors over it: XAML (WPF / WinUI / MAUI / Xamarin.Forms / Avalonia),
// JavaFX FXML, Qt Designer .ui and Android layout XML. Fields carry ids (x:Name / fx:id / objectName /
// @+id) so code-behind toggles (setVisible, IsEnabled = ..., setVisibility) join to them repo-wide.
import type { ConditionEffect, ConditionFact, FieldFact, Platform, ScreenFact } from '../domain.ts';
import { cond, negate } from '../parse/util.ts';

export interface XEl { name: string; local: string; attrs: Map<string, string>; line: number; children: XEl[]; parent: XEl | null; text: string }

const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

export function parseXml(text: string): XEl | null {
  const root: XEl = { name: '#doc', local: '#doc', attrs: new Map(), line: 0, children: [], parent: null, text: '' };
  let cur = root;
  let line = 1;
  let i = 0;
  const advance = (to: number) => { for (let k = i; k < to; k++) if (text.charCodeAt(k) === 10) line++; i = to; };
  while (i < text.length) {
    const lt = text.indexOf('<', i);
    if (lt < 0) break;
    if (lt > i) cur.text += decode(text.slice(i, lt));
    advance(lt);
    if (text.startsWith('<!--', i)) { const e = text.indexOf('-->', i); advance(e < 0 ? text.length : e + 3); continue; }
    if (text.startsWith('<![CDATA[', i)) { const e = text.indexOf(']]>', i); cur.text += text.slice(i + 9, e < 0 ? text.length : e); advance(e < 0 ? text.length : e + 3); continue; }
    if (text.startsWith('<?', i) || text.startsWith('<!', i)) { const e = text.indexOf('>', i); advance(e < 0 ? text.length : e + 1); continue; }
    if (text.startsWith('</', i)) {
      const e = text.indexOf('>', i);
      const name = text.slice(i + 2, e).trim();
      let n: XEl | null = cur;
      while (n && n !== root && n.name !== name) n = n.parent;
      if (n && n !== root) cur = n.parent!;
      advance(e < 0 ? text.length : e + 1);
      continue;
    }
    // start tag: scan to the closing '>' outside quotes
    let j = i + 1;
    let q = '';
    for (; j < text.length; j++) { const ch = text[j]!; if (q) { if (ch === q) q = ''; } else if (ch === '"' || ch === "'") q = ch; else if (ch === '>') break; }
    const raw = text.slice(i + 1, j);
    const selfClose = raw.endsWith('/');
    const body = selfClose ? raw.slice(0, -1) : raw;
    const nm = body.match(/^[^\s/>]+/)?.[0] ?? '';
    const el: XEl = { name: nm, local: nm.split(':').pop()!, attrs: new Map(), line, children: [], parent: cur, text: '' };
    for (const m of body.slice(nm.length).matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) el.attrs.set(m[1]!, decode(m[3] ?? m[4] ?? ''));
    cur.children.push(el);
    advance(Math.min(j + 1, text.length));
    if (!selfClose) cur = el;
  }
  return root.children.find((c) => !c.name.startsWith('?')) ?? null;
}

const walk = (el: XEl, fn: (e: XEl) => void) => { fn(el); for (const c of el.children) walk(c, fn); };

// ---------- XAML ----------

const XAML_CONTROLS = new Set('TextBox PasswordBox ComboBox CheckBox RadioButton Button ToggleButton RepeatButton Slider DatePicker TimePicker CalendarDatePicker RichTextBox NumericUpDown AutoCompleteBox ToggleSwitch MaskedTextBox SplitButton DropDownButton Entry Editor Picker Switch Stepper SearchBar ImageButton RadioButtonGroup DatePicker'.split(' '));
const XAML_ROOT_KIND: Record<string, string> = { Window: 'window', Page: 'page', UserControl: 'component', ContentPage: 'page', ContentView: 'component', TabbedPage: 'page', FlyoutPage: 'page', CarouselPage: 'page', NavigationPage: 'page', Shell: 'shell', ReactiveWindow: 'window', ReactiveUserControl: 'component', ReactiveContentPage: 'page', ReactivePage: 'page', Popup: 'dialog', Dialog: 'dialog', MetroWindow: 'window', FluentWindow: 'window' };

/** "{Binding Path=X, Converter=...}" / "{Binding X}" / "{x:Bind VM.X}" / "{Binding ElementName=a, Path=b}" / "{Binding !X}" (Avalonia) */
export function xamlBinding(v: string): { path: string; inverted: boolean; converter: string | null } | null {
  const m = v.trim().match(/^\{\s*(?:x:Bind|Binding|TemplateBinding|ReflectionBinding|CompiledBinding)\b\s*([^}]*)\}?/);
  if (!m) return null;
  const parts = m[1]!.split(',').map((s) => s.trim()).filter(Boolean);
  let path = '';
  let element: string | null = null;
  let converter: string | null = null;
  for (const p of parts) {
    const kv = p.match(/^(\w+)\s*=\s*(.+)$/);
    if (!kv) { path = p; continue; }
    if (kv[1] === 'Path') path = kv[2]!;
    else if (kv[1] === 'ElementName') element = kv[2]!;
    else if (kv[1] === 'Converter') converter = kv[2]!.replace(/^\{StaticResource\s+|\}$/g, '');
  }
  let inverted = /invers|invert|negat|\bnot|false/i.test(converter ?? '');
  if (path.startsWith('!')) { inverted = !inverted; path = path.slice(1); }
  return { path: element ? `${element}.${path || 'value'}` : path || '.', inverted, converter };
}

const VIS_PROPS: Record<string, ConditionEffect> = { Visibility: 'shown', IsVisible: 'shown', IsEnabled: 'enabled', IsReadOnly: 'readonly' };

function xamlPropCondition(prop: string, value: string, via: string): ConditionFact | null {
  const effect = VIS_PROPS[prop];
  if (!effect) return null;
  const b = xamlBinding(value);
  if (b) {
    const expr = (b.inverted ? negate(b.path) : b.path) + (b.converter ? ` (via ${b.converter})` : '');
    return cond(effect, expr, via);
  }
  const v = value.trim();
  if (prop === 'Visibility') return /^(Collapsed|Hidden)$/.test(v) ? cond('hidden', 'true', via) : null;
  if (/^false$/i.test(v)) return cond(effect === 'shown' ? 'hidden' : effect === 'enabled' ? 'disabled' : effect, 'true', via);
  if (prop === 'IsReadOnly' && /^true$/i.test(v)) return cond('readonly', 'true', via);
  return null;
}

/** <X.Triggers>/<Style.Triggers> DataTrigger/Trigger + Setter → conditions on the owning element. */
function xamlTriggers(el: XEl): ConditionFact[] {
  const out: ConditionFact[] = [];
  walk(el, (t) => {
    if (t !== el && XAML_CONTROLS.has(t.local)) return;
    if (!/^(DataTrigger|Trigger|MultiDataTrigger)$/.test(t.local)) return;
    let p = t.parent;
    let owner: XEl | null = null;
    while (p && p !== el.parent) { if (!p.local.includes('.') && p.local !== 'Style' && !/Trigger/.test(p.local)) { owner = p; break; } p = p.parent; }
    if (owner !== el) return;
    const when = t.local === 'Trigger' ? `${t.attrs.get('Property')} == ${t.attrs.get('Value')}` : `${xamlBinding(t.attrs.get('Binding') ?? '')?.path ?? t.attrs.get('Binding')} == ${t.attrs.get('Value')}`;
    for (const s of t.children.filter((c) => c.local === 'Setter')) {
      const prop = s.attrs.get('Property') ?? '';
      const val = s.attrs.get('Value') ?? '';
      if (prop === 'Visibility') out.push(cond(/Collapsed|Hidden/.test(val) ? 'hidden' : 'shown', when, 'xaml-trigger'));
      else if (prop === 'IsVisible') out.push(cond(/false/i.test(val) ? 'hidden' : 'shown', when, 'xaml-trigger'));
      else if (prop === 'IsEnabled') out.push(cond(/false/i.test(val) ? 'disabled' : 'enabled', when, 'xaml-trigger'));
      else if (prop === 'IsReadOnly') out.push(cond('readonly', when, 'xaml-trigger'));
    }
  });
  return out;
}

export function extractXamlScreen(filePath: string, text: string): ScreenFact | null {
  const root = parseXml(text);
  if (!root || /^(ResourceDictionary|Application|Styles|Style)$/.test(root.local)) return null;
  const ns = [...root.attrs.entries()].filter(([k]) => k.startsWith('xmlns')).map(([, v]) => v).join(' ');
  const framework = /dotnet\/2021\/maui/.test(ns) ? 'maui' : /xamarin\.com\/schemas\/2014\/forms/.test(ns) ? 'xamarin-forms' : /avaloniaui/i.test(ns) || filePath.endsWith('.axaml') ? 'avalonia' : /using:/.test(ns) && root.local === 'Page' ? 'winui' : 'wpf';
  const platform: Platform = framework === 'maui' || framework === 'xamarin-forms' ? 'mobile' : 'desktop';
  const fields: FieldFact[] = [];
  const visit = (el: XEl, inherited: ConditionFact[]) => {
    if (el.local.includes('.') && !/\.(Content|Children|Items)$/.test(el.local)) return; // property elements (Button.Style, Grid.RowDefinitions)
    const own: ConditionFact[] = [];
    for (const [k, v] of el.attrs) { const c = xamlPropCondition(k.split('.').pop()!, v, 'xaml-binding'); if (c) own.push(c); }
    const triggers = xamlTriggers(el);
    if (XAML_CONTROLS.has(el.local)) {
      const a = el.attrs;
      const domId = a.get('x:Name') ?? a.get('Name') ?? null;
      const bindAttr = ['Text', 'SelectedItem', 'SelectedValue', 'SelectedIndex', 'IsChecked', 'IsToggled', 'Value', 'Date', 'Time', 'SelectedDate', 'Password', 'Command'].find((k) => xamlBinding(a.get(k) ?? ''));
      const binding = bindAttr ? `${bindAttr}=${xamlBinding(a.get(bindAttr)!)!.path}` : null;
      const label = [...a.entries()].find(([k]) => /(^|\.)(Hint|Watermark|Placeholder|PlaceholderText|Header|Title)$/.test(k))?.[1] ?? (typeof a.get('Content') === 'string' && !xamlBinding(a.get('Content')!) ? a.get('Content')! : null) ?? (el.local.includes('Button') && a.get('Text') && !xamlBinding(a.get('Text')!) ? a.get('Text')! : null) ?? (el.text.trim() || null);
      fields.push({ name: domId ?? binding?.split('=')[1] ?? label ?? el.local, label, control: el.local, binding, line: el.line, domId, conditions: [...own, ...triggers, ...inherited] });
    }
    const next = own.length || triggers.length ? [...inherited, ...own, ...triggers] : inherited;
    for (const c of el.children) visit(c, XAML_CONTROLS.has(el.local) ? inherited : next);
  };
  visit(root, []);
  const cls = root.attrs.get('x:Class')?.split('.').pop();
  return { name: cls ?? filePath.split('/').pop()!.replace(/\.a?xaml$/, ''), screenKind: XAML_ROOT_KIND[root.local] ?? 'view', platform, framework, route: root.attrs.get('Route') ?? null, startLine: root.line, fields };
}

// ---------- JavaFX FXML ----------

const FX_CONTROLS = new Set('TextField PasswordField TextArea ComboBox ChoiceBox CheckBox RadioButton ToggleButton Button MenuButton SplitMenuButton DatePicker ColorPicker Slider Spinner Hyperlink JFXTextField JFXPasswordField JFXButton JFXComboBox JFXCheckBox JFXToggleButton JFXDatePicker'.split(' '));

export function extractFxmlScreen(filePath: string, text: string): ScreenFact | null {
  const root = parseXml(text);
  if (!root) return null;
  const fields: FieldFact[] = [];
  const fxCond = (k: string, v: string): ConditionFact | null => {
    const expr = v.match(/^\$\{(.*)\}$/)?.[1]?.trim();
    if (k === 'disable') return expr ? cond('disabled', expr, 'fxml-binding') : /true/i.test(v) ? cond('disabled', 'true', 'fxml') : null;
    if (k === 'visible') return expr ? cond('shown', expr, 'fxml-binding') : /false/i.test(v) ? cond('hidden', 'true', 'fxml') : null;
    if (k === 'editable') return expr ? cond('readonly', negate(expr), 'fxml-binding') : /false/i.test(v) ? cond('readonly', 'true', 'fxml') : null;
    return null;
  };
  const visit = (el: XEl, inherited: ConditionFact[]) => {
    const own = [...el.attrs].map(([k, v]) => fxCond(k, v)).filter((c): c is ConditionFact => !!c);
    if (FX_CONTROLS.has(el.local)) {
      const a = el.attrs;
      const domId = a.get('fx:id') ?? null;
      fields.push({ name: domId ?? a.get('text') ?? el.local, label: a.get('promptText') ?? a.get('text') ?? null, control: el.local, binding: a.get('onAction') ?? null, line: el.line, domId, conditions: [...own, ...inherited] });
      return;
    }
    for (const c of el.children) visit(c, own.length ? [...inherited, ...own] : inherited);
  };
  visit(root, []);
  const ctrl = root.attrs.get('fx:controller')?.split('.').pop();
  return { name: ctrl?.replace(/Controller$/, '') ?? filePath.split('/').pop()!.replace(/\.fxml$/, ''), screenKind: 'view', platform: 'desktop', framework: 'javafx', route: null, startLine: root.line, fields };
}

// ---------- Qt Designer .ui ----------

const QT_CONTROLS = new Set('QLineEdit QTextEdit QPlainTextEdit QPushButton QToolButton QCheckBox QRadioButton QComboBox QFontComboBox QSpinBox QDoubleSpinBox QSlider QDial QDateEdit QTimeEdit QDateTimeEdit QCalendarWidget QKeySequenceEdit QCommandLinkButton QListWidget QTableWidget QTreeWidget'.split(' '));

export function extractQtUiScreen(filePath: string, text: string): ScreenFact | null {
  const root = parseXml(text);
  if (!root || root.local !== 'ui') return null;
  const prop = (w: XEl, name: string): string | null => {
    const p = w.children.find((c) => c.local === 'property' && c.attrs.get('name') === name);
    const v = p?.children[0];
    return v ? (v.text.trim() || v.children.map((c) => c.text).join('').trim() || null) : null;
  };
  const fields: FieldFact[] = [];
  const buddies = new Map<string, string>();
  walk(root, (w) => { if (w.local === 'widget' && w.attrs.get('class') === 'QLabel') { const b = prop(w, 'buddy'); const t = prop(w, 'text'); if (b && t) buddies.set(b, t.replace(/&/g, '')); } });
  const visit = (el: XEl, inherited: ConditionFact[]) => {
    if (el.local === 'widget') {
      const own: ConditionFact[] = [];
      if (prop(el, 'enabled') === 'false') own.push(cond('disabled', 'true', 'qt-designer'));
      if (prop(el, 'visible') === 'false') own.push(cond('hidden', 'true', 'qt-designer'));
      if (prop(el, 'readOnly') === 'true') own.push(cond('readonly', 'true', 'qt-designer'));
      const cls = el.attrs.get('class') ?? '';
      const name = el.attrs.get('name') ?? cls;
      if (QT_CONTROLS.has(cls)) {
        fields.push({ name, label: prop(el, 'text')?.replace(/&/g, '') ?? prop(el, 'placeholderText') ?? buddies.get(name) ?? null, control: cls, binding: null, line: el.line, domId: name, conditions: [...own, ...inherited] });
        return;
      }
      for (const c of el.children) visit(c, own.length ? [...inherited, ...own] : inherited);
      return;
    }
    for (const c of el.children) visit(c, inherited);
  };
  visit(root, []);
  const top = root.children.find((c) => c.local === 'widget');
  const cls = root.children.find((c) => c.local === 'class')?.text.trim();
  const kind = /Dialog/.test(top?.attrs.get('class') ?? '') ? 'dialog' : /MainWindow/.test(top?.attrs.get('class') ?? '') ? 'window' : 'view';
  return { name: cls ?? filePath.split('/').pop()!.replace(/\.ui$/, ''), screenKind: kind, platform: 'desktop', framework: 'qt-designer', route: null, startLine: top?.line ?? 1, fields };
}

// ---------- Android layout XML ----------

const ANDROID_CONTROLS = new Set('EditText TextInputEditText AutoCompleteTextView MultiAutoCompleteTextView MaterialAutoCompleteTextView Button MaterialButton AppCompatButton ImageButton FloatingActionButton ExtendedFloatingActionButton CheckBox MaterialCheckBox AppCompatCheckBox RadioButton MaterialRadioButton Switch SwitchCompat SwitchMaterial MaterialSwitch ToggleButton Spinner AppCompatSpinner SeekBar AppCompatSeekBar Slider RangeSlider RatingBar NumberPicker DatePicker TimePicker CheckedTextView Chip'.split(' '));

export function extractAndroidLayoutScreen(filePath: string, text: string): ScreenFact | null {
  const root = parseXml(text);
  if (!root) return null;
  const fields: FieldFact[] = [];
  const idOf = (v: string | undefined) => v?.replace(/^@\+?id\//, '') ?? null;
  const androidCond = (k: string, v: string): ConditionFact | null => {
    const local = k.replace(/^android:/, '');
    const expr = v.match(/^@\{(.*)\}$/s)?.[1]?.trim();
    if (local === 'visibility') {
      if (expr) {
        const t = expr.match(/^(.*?)\?\s*View\.VISIBLE\s*:\s*View\.(GONE|INVISIBLE)$/s);
        const f = expr.match(/^(.*?)\?\s*View\.(GONE|INVISIBLE)\s*:\s*View\.VISIBLE$/s);
        return cond('shown', t ? t[1]!.trim() : f ? negate(f[1]!.trim()) : expr, 'android-databinding');
      }
      return /gone|invisible/.test(v) ? cond('hidden', 'true', 'android-xml') : null;
    }
    if (local === 'enabled') return expr ? cond('enabled', expr, 'android-databinding') : /false/.test(v) ? cond('disabled', 'true', 'android-xml') : null;
    if (local === 'focusable' && /false/.test(v) && k.startsWith('android:')) return null;
    return null;
  };
  const visit = (el: XEl, inherited: ConditionFact[], hint: string | null) => {
    if (el.local === 'data' || el.local === 'variable' || el.local === 'import') return;
    const own = [...el.attrs].filter(([k]) => k.startsWith('android:')).map(([k, v]) => androidCond(k, v)).filter((c): c is ConditionFact => !!c);
    const local = el.local.split('.').pop()!;
    if (ANDROID_CONTROLS.has(local)) {
      const a = el.attrs;
      const domId = idOf(a.get('android:id'));
      const binding = [...a.entries()].find(([k, v]) => /android:(text|checked|value|selectedItemPosition)/.test(k) && /^@=?\{/.test(v))?.[1]?.replace(/^@=?\{|\}$/g, '') ?? null;
      fields.push({ name: domId ?? a.get('android:text') ?? local, label: a.get('android:hint') ?? hint ?? (a.get('android:text') && !/^@\{/.test(a.get('android:text')!) ? a.get('android:text')! : null) ?? a.get('android:contentDescription') ?? null, control: local, binding, line: el.line, domId, conditions: [...own, ...inherited] });
      return;
    }
    const nextHint = /TextInputLayout$/.test(local) ? el.attrs.get('android:hint') ?? hint : hint;
    for (const c of el.children) visit(c, own.length ? [...inherited, ...own] : inherited, nextHint);
  };
  visit(root, [], null);
  const layout = root.local === 'layout' ? root.children.find((c) => c.local !== 'data') ?? root : root;
  const base = filePath.split('/').pop()!.replace(/\.xml$/, '');
  const kind = /^activity_/.test(base) ? 'screen' : /^fragment_/.test(base) ? 'view' : /^dialog_/.test(base) ? 'dialog' : /^(item_|list_item|row_)/.test(base) ? 'component' : 'view';
  if (!fields.length && kind === 'component') return null;
  return { name: base, screenKind: kind, platform: 'mobile', framework: 'android-views', route: null, startLine: layout.line, fields };
}
