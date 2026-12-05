# Screens, fields, and visibility rules

Every screen (React/React Native components and pages, SwiftUI `View` structs, HTML/Vue/Jinja/Liquid templates) with its input controls, and the rules that show, hide, disable, require or make each field read-only.

## Sub-features
- JSX: `cond && <X/>`, ternaries, `if` blocks, guard-clause early returns, `disabled`/`editable`/`readOnly`/`hidden`/`required` props, `style display:none`, `className` toggles. Routes come from `<Route>`, `Stack.Screen` and `{path, element}` objects.
- SwiftUI: enclosing `if`/`else`/`switch`, plus `.disabled()`, `.hidden()`, `.opacity(cond ? 0 : 1)` and `.allowsHitTesting()`.
- HTML: `hidden`/`disabled`/`required`, `v-if`/`v-else`/`v-show`, `x-show`, `ng-if`/`*ngIf`/`[disabled]`, Knockout `data-bind`, `{% if %}`/`{{#if}}`, and script toggles (`getElementById('x').disabled = …`, `classList.toggle('hidden', …)`, jQuery `.prop`/`.toggle`) joined to fields by DOM id.

## How to get to it (user POV)
UI → Screens tab → click a screen. MCP: `list_screens`, `get_screen`, `field_rules_for`.

## Driving it with ui-check / MCP
`scripts/ui-check.ts` clicks `#stbl a[data-k]` and expects `#sside .badge` elements. MCP smoke calls `get_screen` on the screen with the most fields and expects rules > 0.

## Gotchas
- Imperative visibility inside event handlers that isn't one of the script patterns above isn't captured.
- `if` conditions from SwiftUI `if let x = …` are recorded as written.
