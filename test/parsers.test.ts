// Parser behavior on small inputs: what screens/fields/rules come out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseFile } from '../src/parse/index.ts';

const ctx = { platformHint: 'web' as const };
const rules = (f: { conditions: Array<{ effect: string; expression: string }> }) => f.conditions.map((c) => `${c.effect}:${c.expression}`);

test('SwiftUI: if-blocks and .disabled become field rules', async () => {
  const f = await parseFile('App/DoseForm.swift', 'import SwiftUI\nstruct DoseForm: View {\n @State var name = ""\n var body: some View {\n  Form {\n   if showAdvanced { TextField("Name", text: $name).disabled(isLocked) } else { Toggle("Simple", isOn: $simple) }\n  }\n }\n}\n', ctx);
  const s = f.screens[0]!;
  assert.equal(s.framework, 'swiftui');
  const name = s.fields.find((x) => x.binding === 'name')!;
  assert.deepEqual(rules(name).sort(), ['disabled:isLocked', 'shown:showAdvanced']);
  assert.deepEqual(rules(s.fields.find((x) => x.binding === 'simple')!), ['shown:!showAdvanced']);
});

test('HTML: attribute rules, template blocks, labels and script toggles', async () => {
  const f = await parseFile('site/edit.html', `<title>Edit</title><body><label for="p">Price</label><input id="p" name="price">
  <div v-if="isAgent"><input name="fee" :disabled="!editing"></div>{% if site.news %}<input name="news">{% endif %}
  <script>const b = document.getElementById('p'); b.disabled = listing.sold;</script></body>`, ctx);
  const s = f.screens[0]!;
  assert.equal(s.fields.find((x) => x.name === 'price')!.label, 'Price');
  assert.deepEqual(rules(s.fields.find((x) => x.name === 'fee')!).sort(), ['disabled:!editing', 'shown:isAgent']);
  assert.deepEqual(rules(s.fields.find((x) => x.name === 'news')!), ['shown:site.news']);
  assert.deepEqual(f.domToggles.map((t) => `${t.domId}:${t.condition.effect}:${t.condition.expression}`), ['p:disabled:listing.sold']);
});

test('React Router and React Navigation routes are extracted', async () => {
  const f = await parseFile('src/App.tsx', `export function App(){ return <Routes><Route path="/pay" element={<PayPage/>}/></Routes> }
  export function Nav(){ return <Stack.Navigator><Stack.Screen name="Home" component={HomeScreen}/></Stack.Navigator> }`, ctx);
  assert.deepEqual(f.routes, [{ route: '/pay', component: 'PayPage' }, { route: 'Home', component: 'HomeScreen' }]);
});
