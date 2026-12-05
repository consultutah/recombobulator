# recombobulator

Working name (see `src/config.ts`, `APP_NAME`). Indexes every repo in a GitHub org or user into one SQLite DB, then serves it as a graph, as tables, and over MCP, so an agent can build new things from the existing system.

Written for agents as well as people: read [AGENTS.md](AGENTS.md) for architecture and invariants and `.cursor/skills/verify-recombobulator/` for the verification skill.

## What it stores
- `entries`: one row per **repo, file, class, function or method**: `indexed_at`, `repo_uri`, `file_path`, `class_name`, `symbol_name` (any of the last three may be NULL), `purpose`, plus `purpose_source` (`llm|docstring|heuristic|github`) and `purpose_model`.
- `screens`, `fields`, `field_conditions`: every UI screen (React / React Native, SwiftUI, HTML/Vue/template), its input controls, and what shows, hides, disables, requires or makes each field read-only (expression, state it depends on, how it was found).
- `terms`, `term_senses`, `term_relations`: the ontology. A term whose attribute sets differ between parts of the system is flagged `has_variation`.
- `repos.indexed_sha` plus per-file blob shas drive incremental updates.

## Setup (once)
Needs Node 24, git, and optionally Ollama and gh. Everything stays in this folder.
```bash
cd "/Volumes/My Passport/recombobulator"
npm install                       # cache is .cache/npm (see .npmrc)
ollama pull embeddinggemma        # semantic search (optional; keyword search works without)
ollama pull qwen2.5-coder:3b      # LLM purposes / ontology meanings / plan drafts (optional)
```

## Run it
All commands: `./bin/rcb.ts <command>` (or `npm run rcb -- <command>`).

| Goal | Command |
| --- | --- |
| Index a whole org or user | `./bin/rcb.ts index consultutah` (also `--repos a,b`, `--limit N`, `--include-forks`) |
| Index one repo | `./bin/rcb.ts index --repo consultutah/crm` (also a URL or a local path) |
| Update only what changed | `./bin/rcb.ts update` (all) or `update --repo consultutah/crm` |
| Index a specific commit | `./bin/rcb.ts index --repo consultutah/crm --rev <sha>` |
| LLM-written purposes (resumable) | `./bin/rcb.ts summarize --provider ollama:qwen2.5-coder:3b --limit 300` |
| Semantic vectors | `./bin/rcb.ts embed` |
| Ontology (add `--provider` for LLM meanings) | `./bin/rcb.ts ontology` |
| Search | `./bin/rcb.ts search "reminder notification" [--mode hybrid\|keyword\|semantic]` |
| Plan a build (context pack) | `./bin/rcb.ts plan "customer portal to pay invoices" [--provider ...]` |
| Status / read-only SQL | `./bin/rcb.ts status`, `./bin/rcb.ts sql "select kind, count(*) from entries group by 1"` |
| **Web UI** | `./bin/rcb.ts ui` then open http://127.0.0.1:4777 (Ctrl-C to stop) |
| **MCP (stdio)** | `./bin/rcb.ts mcp` |
| MCP over HTTP | `./bin/rcb.ts mcp --http 4778` (endpoint `http://127.0.0.1:4778/mcp`) |

Providers: `none` (default for indexing: docstrings + heuristics), `ollama:<model>`, `cli:<command>` (prompt on stdin, e.g. `cli:claude -p`). Private repos work when `gh` is signed in, since `gh` is the clone credential helper (set per clone, never globally).

Updating on a schedule: `./bin/rcb.ts update && ./bin/rcb.ts ontology` from cron or launchd. An update costs about 3 s per repo (mostly the `git fetch`), plus parse time for changed files only.

## Cursor MCP config
Add to `~/.cursor/mcp.json` (or the project's `.cursor/mcp.json`):
```json
{
  "mcpServers": {
    "recombobulator": {
      "command": "/opt/homebrew/bin/node",
      "args": ["--liftoff-only", "/Volumes/My Passport/recombobulator/bin/rcb.ts", "mcp"],
      "env": { "PATH": "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" }
    }
  }
}
```
Tools: `plan_build` (start here), `search_code`, `get_source`, `file_outline`, `list_repos`, `list_screens`, `get_screen`, `field_rules_for`, `ontology_lookup`, `list_term_variations`, `recent_changes`, `query_sql`, `update_index`. Resource `rcb://schema`. Prompt `build_from_existing`.

How "build a new app" works: `plan_build` takes a goal and returns a context pack: the relevant existing code with source, screens and field rules to mirror, and domain terms (⚠ where meaning varies). The calling agent builds from that using its own knowledge for the gaps. The tool does not generate the app itself. Add `draft: true` to also get a plan from the local LLM.

## Verify
```bash
npm run typecheck && npm test      # 7 behavior tests on a throwaway git repo
scripts/verify.sh [repo]           # isolated end to end: index, update, ontology, embed, MCP smoke, UI check
```

## Honest gaps
- **Purposes are mostly heuristic.** On a fresh index, most rows say things like "Updates inventory item on DoseWiseStore". Only the rows you run `summarize` on get LLM purposes (117 of 6,619 in the test index, written by a 3B model, so quality is modest). A bigger model via `cli:claude -p` will be far better; it has not been tried.
- **Ontology is name- and attribute-based.** Variation detection compares member names across same-named types. It does not understand semantics, misses variation expressed only in behavior, and can flag unrelated types that share a name. LLM meanings from the 3B model are generic for some terms.
- **Screens cover:** React/React Native (JSX/TSX), SwiftUI, HTML/Vue/Jinja/Liquid/ERB-style templates. Not covered: Android XML/Compose, Flutter, Angular templates beyond common attributes, UIKit/storyboards, Godot scenes, Qt/WPF/WinForms. Visibility set imperatively inside arbitrary event handlers is not captured, and conditions are recorded as source text, not evaluated.
- **Languages:** Ruby and GDScript use line regexes, not real grammars. Ruby's tree-sitter grammar crashes. No Objective-C, C/C++, Scala, Dart symbols (files are listed only).
- **Skipped on purpose:** files over 512 KB, binaries, hashed bundles and minified code, `node_modules`/vendor/build dirs.
- **No cross-repo call graph.** Relations are type references between ontology terms only.
- **Incremental updates diff the default branch only.** Branches, PRs, force-pushes that drop `indexed_sha` (falls back to a full pass) and renames (treated as delete + add) are basic.
- **Node must run with `--liftoff-only`** (tree-sitter-wasms crashes V8's optimizing tier on Node 24). `bin/rcb.ts` handles this. Tree-sitter is pinned to web-tree-sitter 0.20.8 for the same reason.
- **Screenshots of the UI could not be captured** in this headless SSH session (no display). The UI was verified by driving it with Playwright through DOM events and by curl, not by looking at it. Expect visual rough edges.
- **Security:** UI and MCP-HTTP bind to 127.0.0.1 only, with no auth. `query_sql` and the UI read-only. `update_index` is the only MCP tool that writes.
- **Scale:** not tried beyond 21 repos (about 6.6k entries). Semantic search is brute-force cosine in memory, which is fine to roughly 100k entries.
