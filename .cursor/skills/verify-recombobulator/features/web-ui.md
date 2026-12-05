# Web UI

`rcb ui` serves http://127.0.0.1:4777 with five tabs: Graph (code map per repo, ontology graph), Tables (entries/screens/fields/terms/term_senses/repos/runs, server-side sort/filter/paging), Screens (inspector with rule badges), Ontology (term cards), and Search & Build (hybrid search with source, plan context pack).

## Sub-features
JSON API: `/api/stats`, `/api/table/<name>?q=&repo=&kind=&sort=&dir=&limit=&offset=`, `/api/graph?view=code|ontology&repo=`, `/api/screen?key=`, `/api/term?term=`, `/api/search?q=&mode=`, `/api/source?key=`, `/api/plan?goal=`.

## How to get to it (user POV)
`./bin/rcb.ts ui` and open http://127.0.0.1:4777.

## Driving it with ui-check (Playwright)
`scripts/ui-check.ts <url> <dir>` must print all PASS and "no JS errors: none".

## Gotchas
- Binds 127.0.0.1 only.
- Over SSH there is no rAF, so screenshots are best-effort (see SKILL.md).
