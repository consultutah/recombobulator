# AGENTS.md — recombobulator

Working name. The product name lives in `src/config.ts` (`APP_NAME`); change it there.

## What this is
recombobulator indexes every repo in a GitHub org or user into one SQLite DB (`data/recombobulator.db`):

- one `entries` row per repo, file, class, function and method, each with a purpose
- UI `screens`, their `fields`, and `field_conditions` (what shows, hides, disables, requires or makes each field read-only)
- an ontology (`terms`, `term_senses`, `term_relations`) that flags terms whose meaning varies across parts of the system

The DB is served three ways from the same modules: the CLI (`bin/rcb.ts`), an MCP server (`rcb mcp`), and a local web UI (`rcb ui`).

## Architecture (data flows top to bottom)
| Module | Owns |
| --- | --- |
| `src/domain.ts` | All shared types: `SymbolFact`, `ScreenFact`, `FieldFact`, `ConditionFact`, `FileFacts`, `entryKey()`. Start here. |
| `src/db/schema.sql`, `src/db/db.ts` | Schema (applied idempotently on open), additive column migrations (`ADDED_COLUMNS`), tx/run helpers. |
| `src/git/source.ts` | GitHub listing, bare partial clones, `lsTree`, `diffNames`, `readBlobs` (never lazy-fetches), `showFile`. |
| `src/parse/index.ts` | Extension → language → handler table. Add a language here. |
| `src/parse/skip.ts` | The only skip rules (binary/vendored/generated/minified/lockfile) — never size. |
| `src/llm/` | Provider layer: `vendors.ts` (one row per vendor), `wire.ts` (one fn per wire format), `client.ts` (retry, concurrency, cache, cost log). |
| `src/parse/typescript.ts` | JS/TS symbols + JSX screens/fields/rules + routes (TypeScript compiler API). |
| `src/parse/treesitter.ts` | Table-driven symbol extraction for Swift/Python/Go/Java/Kotlin/C#/Rust/PHP/Lua (`LANGS`). |
| `src/screens/swiftui.ts`, `src/screens/html.ts` | SwiftUI and HTML/Vue/template screens, plus script DOM toggles. |
| `src/indexer.ts` | `indexRepo()`: full or incremental, idempotent per file, `indexed_sha` advanced last, purposes preserved by content hash. |
| `src/purpose/` | Heuristic purposes, pluggable LLM providers (`none`, `ollama:<model>`, `cli:<command>`), resumable `summarize`. |
| `src/ontology/extract.ts` | Wholesale ontology rebuild (derived data). |
| `src/search/` | FTS5 keyword, Ollama-embedding semantic, hybrid RRF; read-only SQL. |
| `src/links/` | Cross-repo links. `extract*.ts`: per-file endpoints (pure functions of path + text + facts). `store.ts`: replace endpoints per file, then `resolveLinks()` (pending endpoints only, bucketed candidates, `match.ts` scores). `query.ts`: the read side (`listLinks`, `repoGraph`, `impactOf`, `trace`). Design: `docs/cross-repo-links.md`. |
| `src/plan.ts`, `src/source.ts` | `plan_build` context pack; full source from bare clones. |
| `src/mcp/server.ts` | MCP tools/resources/prompts: thin adapters, no logic. |
| `src/web/` | `node:http` JSON API + single-file UI (`public/index.html`, Cytoscape). |

## Invariants (don't break these)
- **Idempotent indexing:** running any `index`/`update` twice, or after a crash, converges to the same rows. Derive work from DB state (blob shas, `indexed_sha`), never from what a previous run meant to do.
- **Stable keys:** `entryKey(repo, kind, path, class, name)` identifies a row across runs. Changing its format orphans every LLM purpose.
- **Purpose provenance:** every row has `purpose` + `purpose_source` (`llm|docstring|heuristic|github`) + `purpose_model`. An LLM purpose is kept only while `content_hash` is unchanged.
- **MCP stdout is the protocol.** Log to stderr only.
- **`--liftoff-only`:** tree-sitter-wasms grammars crash V8's optimizing tier on Node 24. `bin/rcb.ts` re-execs with the flag. Any new entry point that parses must do the same.
- **The HTML scanner crashes on non-spec tags.** Always parse through `neutralizeTags()`, and call `resetParser()` after any parse error.
- **Links are derived, endpoints are owned:** endpoints belong to a file and are replaced with it; links cascade from endpoints. Never write links outside `resolveLinks()`. Bump `LINKS_VERSION` when an extractor changes and `MATCH_VERSION` when a matcher changes. Env endpoints store names only, never values.
- **Read-only surfaces stay read-only:** `query_sql` and the UI open the DB read-only. `update_index` is the only MCP tool that writes.

## Extending
- **New language:** add to `EXT_LANG` and `HANDLERS` in `src/parse/index.ts`. For tree-sitter, add a `LANGS` entry (node types for classes/functions/members). Add a parser test in `test/parsers.test.ts`.
- **New UI framework:** write `src/screens/<fw>.ts` returning `ScreenFact[]` and call it from the handler. Conditions go through `cond()`/`negate()` in `src/parse/util.ts`.
- **New MCP tool:** register it in `buildServer()` with a zod input schema, keep logic in a module, and add a call to `scripts/mcp-smoke.ts`.
- **New link pattern:** add it to the extractor for its kind in `src/links/extract-*.ts`, add a file to the acme fixture (`test/support/link-fixture.ts`) and an assertion in `test/links.test.ts`, then bump `LINKS_VERSION`.
- **New table/column:** edit `schema.sql`. For existing DBs, add to `ADDED_COLUMNS`.

## Verify (required before commit)
```bash
npm run typecheck && npm test        # fast
scripts/verify.sh                    # isolated end-to-end: index, ontology, embed, MCP smoke, UI check
```
The full procedure is in `.cursor/skills/verify-recombobulator/SKILL.md`. Never verify against `data/recombobulator.db`.

## Environment
- Everything stays on the Passport drive: deps in `node_modules/`, caches in `.cache/` (npm, Playwright), data in `data/`. The internal disk is nearly full.
- Ollama at 127.0.0.1:11434 (models on the Passport): `embeddinggemma` for search, `qwen2.5-coder:3b` for purposes/ontology/plan drafts.
- `gh` is used read-only for listing and as a per-clone git credential helper. Never change gh auth or global git config.
