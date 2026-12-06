# recombobulator

Working name (see `src/config.ts`, `APP_NAME`). Indexes every repo in a GitHub org or user into one SQLite DB, then serves it as a graph, as tables, and over MCP, so an agent can build new things from the existing system.

Written for agents as well as people: read [AGENTS.md](AGENTS.md) for architecture and invariants and `.cursor/skills/verify-recombobulator/` for the verification skill.

## What it stores
- `entries`: one row per **repo, file, class, function or method**: `indexed_at`, `repo_uri`, `file_path`, `class_name`, `symbol_name` (any of the last three may be NULL), `purpose`, plus `purpose_source` (`llm|docstring|heuristic|github`) and `purpose_model`.
- `screens`, `fields`, `field_conditions`: every UI screen (web templates, SPA components, desktop and mobile toolkits; see Coverage), its input controls, and what shows, hides, disables, requires or makes each field read-only (expression, state it depends on, how it was found).
- `terms`, `term_senses`, `term_relations`: the ontology. A term whose attribute sets differ between parts of the system is flagged `has_variation`.
- `link_endpoints`, `links`: **cross-repo links**. Each endpoint is one fact in one file (a route served, an HTTP call, a package published or depended on, a table defined or queried, a topic produced or consumed, an env var or service name, a copied function body). Each link pairs endpoints in two repos with a kind, a confidence, a reason, and file/line/snippet evidence on both sides. See [docs/cross-repo-links.md](docs/cross-repo-links.md).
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
| Cross-repo links | `./bin/rcb.ts links [--repo crm] [--kind http] [--min 0.6]`, `links --graph`, `links --counts` |
| What breaks elsewhere if this changes | `./bin/rcb.ts impact shop-api "POST /api/orders"` (or a handler, table, topic, env var, package) |
| Follow a screen across repos | `./bin/rcb.ts trace Checkout` (screen → API call → route/handler → tables/messages → other repos) |
| Status / read-only SQL | `./bin/rcb.ts status`, `./bin/rcb.ts sql "select kind, count(*) from entries group by 1"` |
| **Web UI** | `./bin/rcb.ts ui` then open http://127.0.0.1:4777 (Ctrl-C to stop) |
| **MCP (stdio)** | `./bin/rcb.ts mcp` |
| MCP over HTTP | `./bin/rcb.ts mcp --http 4778` (endpoint `http://127.0.0.1:4778/mcp`) |

Private repos work when `gh` is signed in, since `gh` is the clone credential helper (set per clone, never globally).

## LLM providers

One interface drives summaries, ontology meanings, plan drafts and embeddings. Pick a backend with `--provider vendor:model`, the `RCB_PROVIDER` env var, or `"provider"` in `recombobulator.config.json` (in that order). Run `./bin/rcb.ts providers` to see every vendor and whether its key is set. Key values are never printed.

| Vendor | Example spec | Key env var | Embeddings |
|---|---|---|---|
| Anthropic Claude (Messages API) | `anthropic:claude-haiku-4-5`, `anthropic:claude-sonnet-4-5` | `ANTHROPIC_API_KEY` | no (falls back to Ollama) |
| OpenAI / ChatGPT models (Chat Completions) | `openai:gpt-5-mini` | `OPENAI_API_KEY` | `openai:text-embedding-3-small` |
| xAI Grok (OpenAI-compatible, api.x.ai) | `xai:grok-4-fast-non-reasoning` | `XAI_API_KEY` | no |
| OpenRouter (any slug) | `openrouter:anthropic/claude-haiku-4.5`, `openrouter:meta-llama/llama-3.3-70b-instruct` | `OPENROUTER_API_KEY` | `openrouter:openai/text-embedding-3-small` |
| Any OpenAI-compatible server (vLLM, LM Studio, Together…) | `compat:<model>` + `RCB_COMPAT_BASE_URL=http://host/v1` | `RCB_COMPAT_API_KEY` (optional) | yes |
| Local Ollama | `ollama:qwen2.5-coder:3b` | none | `ollama:embeddinggemma` (default) |
| Any CLI reading stdin | `cli:claude -p` | the CLI's own login | no |

**Add a key and run a live test (one command):**

```sh
echo 'ANTHROPIC_API_KEY=sk-ant-...' >> .env.local     # gitignored; or export it in your shell
./bin/rcb.ts llm-test --provider anthropic:claude-haiku-4-5
# → reply (… ms): {"ok": true, ...}
#   anthropic:claude-haiku-4-5: 1 calls, 0 cached, 0 retries, 0 failed, 31 in / 12 out tokens, $0.0001
```

Same shape for `openai:…`, `xai:…`, `openrouter:…`. Add `--model openai:text-embedding-3-small` to `llm-test` to check an embedding provider too. Then `./bin/rcb.ts summarize --provider anthropic:claude-haiku-4-5 --limit 300`, or `./bin/rcb.ts embed --provider openai:text-embedding-3-small`.

What every call gets:
- **Retries**: 429, 5xx and network errors retry with exponential backoff and jitter (up to 5 retries, honoring `Retry-After`). Other 4xx errors fail fast.
- **Concurrency limit**: 4 in flight by default (1 for Ollama). Change it with `--concurrency N` or `"concurrency"` in the config.
- **Cache**: identical prompts (keyed by sha256 of provider, options and prompt) come from the `llm_cache` table and are never billed twice. Summaries and embeddings also skip entries whose content hash hasn't changed.
- **Token and cost log**: one `llm_calls` row per call or cache hit, tied to the run, and a summary line on stderr. Cost uses OpenRouter's reported cost when present, otherwise an approximate price table (`src/llm/pricing.ts`, which you can override with `"pricing"` in the config). Unknown models log tokens with cost `null`. See spend with `./bin/rcb.ts sql "SELECT provider, sum(input_tokens), sum(output_tokens), sum(cost_usd) FROM llm_calls GROUP BY 1"`.

Example `recombobulator.config.json` (keys are rejected here; use the env or `.env.local`):

```json
{ "provider": "openrouter:anthropic/claude-haiku-4.5", "embed": "ollama:embeddinggemma", "concurrency": 6,
  "pricing": { "openrouter:some/new-model": [0.5, 1.5] } }
```

Verified with `test/llm.test.ts`: a local mock server speaks each vendor's wire format (Anthropic Messages; OpenAI-style chat/embeddings for OpenAI, xAI, OpenRouter, compat). The tests check request shape, auth header presence, retries, the concurrency cap, the cache, the cost log and that keys never leak. They also run against live Ollama when it's up. No paid vendor has been called yet: that needs your key.

Updating on a schedule: `./bin/rcb.ts update && ./bin/rcb.ts ontology` from cron or launchd. An update costs about 3 s per repo (mostly the `git fetch`), plus parse time for changed files only.

## Large files

Every source file is indexed in full, whatever its size.
- Clones are partial (`--filter=blob:limit=512k`) only to avoid downloading big binaries. Any source file over that size is fetched on demand in one batched `git fetch` before parsing.
- Blobs stream one at a time from a single `git cat-file --batch` process, so memory is bounded by the largest file, not the batch.
- Each symbol gets its own entry, purpose and embedding. A symbol longer than the 4,000-char stored snippet also gets a hash of its full body, so an edit at line 5,999 of a 6,000-line function still marks it changed.
- `summarize` rolls a large file up map-reduce style: chunks of 40 symbols are condensed first, then the file summary sees every chunk.
- Only these are skipped, and each skip is logged in `skipped_files` (path, size, reason) plus a per-repo count after `index`:

| Reason | What | Index anyway |
|---|---|---|
| `binary` | NUL bytes in the first 8 KB | never |
| `vendored` | `node_modules/`, `vendor/`, `third_party/`, `Pods/`, `site-packages/`, `.venv/`… | `--include vendored` |
| `generated` | `dist/`, `build/`, `out/`, `obj/`, `.next/`…, `*.d.ts`, `*.g.cs`, `*_pb2.py`, hashed `assets/*-<hash>.js`, files headed `@generated` / `<auto-generated>` / `DO NOT EDIT`. WinForms `*.Designer.cs` and pyuic `ui_*.py` are kept because they define screens. | `--include generated` |
| `minified` | `*.min.js`, or average line over 300 chars, or any line over 5,000 | `--include minified` |
| `lockfile` | `package-lock.json`, `yarn.lock`, `Gemfile.lock`, `*.lock`… | `--include lockfile` |

`--include all` takes all four. You can also set `"include": [...]` in `recombobulator.config.json`, which MCP `update_index` honors too. After changing it, run `index --full` once so files that were already skipped get revisited.

`test/largefiles.test.ts` indexes a synthetic 50,000-line TypeScript file (2,000 functions) and a 50,000-line Python class (2,500 methods), both fetched on demand through a real partial clone. It checks exact symbol counts, exact end-of-file line numbers, the six skip reasons, the long-body hash, and `--include`. The two files index in about 1.2 s.

## Coverage: languages and UI toolkits

Every language below is parsed with a real parser (TypeScript compiler API for TS/JS, tree-sitter for the rest). Regex is only used for GDScript and SQL `CREATE TABLE`. The counts come from indexing 21 public sample apps (`scripts/samples.txt`, `scripts/index-samples.sh`, then `scripts/coverage-report.ts`), on December 5, 2026. Each toolkit was spot-checked against its source.

**Symbols** (classes / functions + methods) and **routes**:

| Language | Sample files | Classes | Functions + methods | Server routes found |
|---|---:|---:|---:|---|
| C# | 2,123 | 2,042 | 3,462 | ASP.NET `[Route]`/`[Http*]` + minimal APIs: 25 (eShopOnWeb) |
| Python | 878 | 1,012 | 3,987 | Django `urls.py`: 70; Flask/FastAPI decorators: 33 |
| Java | 356 | 369 | 1,380 | Spring `@RequestMapping`/`@GetMapping`…: 35 (both petclinics) |
| Ruby | 264 | 240 | 503 | Rails `routes.rb` (resources, nesting, namespace, verbs, root, mount): 41; models 18, controllers 16, actions 46, jobs 6, mailers 1 |
| TypeScript / TSX / JavaScript | 327 | 154 | 662 | Express/Fastify/Koa/Hono incl. `app.route()` chains: 20; NestJS decorators: 21 |

**Screens, fields and rules** (a rule is shown / hidden / disabled / required / read-only with its condition):

| Language | Toolkit | Sample | Screens | Fields | Rules |
|---|---|---|---:|---:|---:|
| TS/JS | React (web) | consultutah org index | 56 | 236 | 408 |
| TS/JS | React Native | infinitered/ignite | 43 | 19 | 3 |
| TS/JS | Angular (`@if`, `*ngIf`, `[disabled]`, `ngSwitch`, mat-/ion- controls) | angular-realworld | 8 | 20 | 25 |
| TS/JS | Vue SFC (`v-if`/`v-show`/`:disabled`, `v-model`) | vue-realworld | 20 | 28 | 14 |
| TS/JS | Svelte (`{#if}`, `disabled={x}`, `bind:value`, SvelteKit routes) | sveltejs/realworld | 17 | 29 | 14 |
| Ruby | Rails ERB + form helpers (`form_with`, `*_tag`, simple_form) | CodeTriage | 4 | 2 | 0 |
| Ruby | Rails Slim | CodeTriage | 16 | 26 | 13 |
| Ruby | Rails HAML | fixture test only | n/a | n/a | n/a |
| Python | Django templates + `forms.py` (required by default, `Meta.fields`) | djangoproject.com | 63 | 64 | 18 |
| Python | Flask/Jinja + WTForms validators | microblog | 13 | 24 | 13 |
| Python | Tkinter (widgets, `config(state=)`, `pack_forget`) | pythonguis-examples | 22 | 46 | 2 |
| Python | PyQt / PySide (code-built widgets, `setEnabled`/`setVisible`) | pythonguis-examples | 166 | 528 | 31 |
| Python | Qt Designer `.ui` | pythonguis-examples | 40 | 392 | 8 |
| Python | Streamlit | streamlit/llm-examples | 7 | 16 | 4 |
| C# | WPF XAML (bindings, converters, triggers) | MaterialDesignInXaml, ReactiveMvvm | 232 | 306 | 52 |
| C# | .NET MAUI / Xamarin.Forms / WinUI / Avalonia XAML | dotnet-maui-samples, ReactiveMvvm | 59 | 74 | 20 |
| C# | WinForms `*.Designer.cs` + code-behind toggles | ReactiveUI.Winforms.Samples, others | 6 | 28 | 0 |
| C# | Blazor `.razor` (`@if`, `disabled=@x`, `@bind`, `@code`) | eShopOnWeb, others | 22 | 41 | 22 |
| C# | Razor Pages / MVC `.cshtml` (`asp-for`, tag helpers) | eShopOnWeb | 28 | 45 | 13 |
| Java | Swing (code-built, `setEnabled`/`setVisible`) | Java-JavaFx-Swing projects | 67 | 406 | 94 |
| Java | JavaFX FXML + controller toggles | openjfx/samples | 32 | 17 | 0 (the source has none) |
| Java | Android XML layouts + `findViewById` toggles | views-widgets-samples | 120 | 157 | 0 (visibility only on non-input views) |
| Java | JSP/JSTL + Spring `form:` tags | spring-framework-petclinic | 11 | 7 | 4 |
| Java | Thymeleaf (`th:if`/`th:unless`/`th:switch`, `th:field`) | spring-petclinic | 12 | 19 | 2 |

Toggles set in code (`btn.setEnabled(x)`, `x.Visibility = …`, `entry.config(state=DISABLED)`) are joined to the field with that id in the same file or a same-stem sibling (`Form1.cs` ↔ `Form1.Designer.cs`), else the same directory, else one unambiguous file. Loop variables and parameters are ignored.

**Not covered:** Jetpack Compose and Kotlin-built Android UI, Flutter, UIKit/storyboards, Xamarin.Android/iOS native views, Godot scenes, Objective-C, C/C++, Scala and Dart symbols (files listed only). Partly covered: Razor `CanExecute`/command enablement, MVVM commands that disable buttons, and visibility set by CSS classes or styles are not followed; `ng-template`/`ngTemplateOutlet` indirection is not resolved. Rule conditions are source text and are never evaluated.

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
Tools: `plan_build` (start here), `search_code`, `cross_repo_links`, `impact_of`, `trace`, `get_source`, `file_outline`, `list_repos`, `list_screens`, `get_screen`, `field_rules_for`, `ontology_lookup`, `list_term_variations`, `recent_changes`, `query_sql`, `update_index`. Resource `rcb://schema`. Prompt `build_from_existing`.

How "build a new app" works: `plan_build` takes a goal and returns a context pack: the relevant existing code with source, screens and field rules to mirror, and domain terms (⚠ where meaning varies). The calling agent builds from that using its own knowledge for the gaps. The tool does not generate the app itself. Add `draft: true` to also get a plan from the local LLM.

## Cross-repo links
Links are detected while indexing, with no extra command. Each file's endpoints are replaced with the file, and links are a join over endpoints with cascade deletes. After each repo pass only *pending* endpoints (new or changed files) are matched, so an update re-resolves just the links touching changed files. Reruns are idempotent (`UNIQUE(from, to, kind)`).

| Kind | Provider → consumer | Matched by |
| --- | --- | --- |
| `package` | repo that publishes a package (npm/workspaces, gemspec, pyproject/setup, csproj PackageId, pom, Package.swift, go.mod) → repo that depends on it (also git URLs, ProjectReference, Gradle deps, submodules) | package name or `repo:owner/name` |
| `http` | server route (Express/Nest/Next/Rails/Django/Flask/FastAPI/Spring/ASP.NET…) → client call (fetch, axios, HttpClient, RestTemplate/WebClient, Retrofit/Refit/Feign, Net::HTTP/Faraday, URLSession, Go http) | method + path with params normalized to `{}`, base URLs stripped |
| `contract` | OpenAPI / protobuf / GraphQL / JSON Schema definition → its implementer or client | operation, service, root field or `$id` |
| `rpc` | gRPC service implementation → gRPC client | service name |
| `data` | table definition (SQL DDL, migrations, Prisma, DDL in code strings) → queries/ORM models in other repos; detail lists columns only one side has | singular table term (shared with the ontology) |
| `message` | producer → consumer: Kafka, SQS/SNS, RabbitMQ, Redis pub/sub, NestJS microservices | topic/queue/channel |
| `config` | Compose/K8s service or `.env` → code that reads the env var or calls `http://service` | env var **name** (values never stored) or service name |
| `copy` | function bodies copied between repos | exact normalized hash, else MinHash Jaccard ≥ 0.8 |

Self-served calls stay local: a call whose own repo has a matching route, and a query on a table its own repo defines, are not linked elsewhere. Absolute URLs to public hosts link only when the host names the provider repo. Matcher changes bump `MATCH_VERSION` (recomputes links from stored endpoints). Extractor changes bump `LINKS_VERSION` (re-extracts each repo on its next update). Demo DB with all eight kinds: `node --liftoff-only scripts/link-fixture.ts`, then `RCB_DB=data/fixtures/links.db ./bin/rcb.ts ui` → **Links** tab.

## Verify
```bash
npm run typecheck && npm test      # 49 tests: parsers, every toolkit, providers (mock wire servers), 50k-line files, cross-repo links
scripts/verify.sh [repo]           # isolated end to end: index (+ the 8-repo link fixture), update, ontology, embed, MCP smoke, UI check
```

## Honest gaps
- **Purposes are mostly heuristic.** On a fresh index, most rows say things like "Updates inventory item on DoseWiseStore". Only the rows you run `summarize` on get LLM purposes (117 of 6,619 in the test index, written by a 3B model, so quality is modest). A bigger model (e.g. `--provider anthropic:claude-haiku-4-5` or any OpenRouter slug) should be far better. It has only been verified against the mock until a key is added.
- **Ontology is name- and attribute-based.** Variation detection compares member names across same-named types. It does not understand semantics, misses variation expressed only in behavior, and can flag unrelated types that share a name. LLM meanings from the 3B model are generic for some terms.
- **Screens:** see Coverage for what is and isn't covered. Visibility set inside arbitrary event handlers is only captured for the toggle calls listed there.
- **Languages:** GDScript still uses line regexes. Objective-C, C/C++, Scala and Dart files are listed but get no symbols.
- **Skipped on purpose (never for size):** binaries always. Vendored code, generated output, minified bundles and lockfiles are skipped by default. Each skip is logged with its reason in `skipped_files`, and `--include` brings them back (see Large files).
- **Cross-repo links are pattern-based.** Client calls, env reads and message topics come from regexes over source, not data flow, so a URL built across several functions, or a topic held in a config file, is missed. Gradle has no "publishes" side yet. Webhooks are matched only as ordinary HTTP routes. Socket.io/WebSocket events aren't extracted. OpenAPI paths match a server route only after the spec's `servers` prefix is applied. Two repos that both query a table neither defines get low-confidence `uses↔uses` links, which can be n×m between unrelated apps.
- **Incremental updates diff the default branch only.** Branches, PRs, force-pushes that drop `indexed_sha` (falls back to a full pass) and renames (treated as delete + add) are basic.
- **Two tree-sitter runtimes.** Ruby, Python, C#, Java and HTML use the bundled runtime in `@vscode/tree-sitter-wasm`. Swift, Kotlin, Go, Rust, PHP and Lua still use web-tree-sitter 0.20.8 + tree-sitter-wasms, which crashes V8's optimizing tier on Node 24, so Node runs with `--liftoff-only` (`bin/rcb.ts` handles this).
- **UI checks are automated:** `scripts/verify.sh` drives the UI with Playwright and saves screenshots to `evidence/`. There are no visual regression baselines.
- **Security:** UI and MCP-HTTP bind to 127.0.0.1 only, with no auth. `query_sql` and the UI read-only. `update_index` is the only MCP tool that writes.
- **Scale:** not tried beyond 21 repos (about 6.6k entries). Semantic search is brute-force cosine in memory, which is fine to roughly 100k entries.
