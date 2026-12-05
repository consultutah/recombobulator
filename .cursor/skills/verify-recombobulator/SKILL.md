---
name: verify-recombobulator
description: Prove recombobulator works end to end (indexer CLI, incremental update, screen/field extraction, ontology, MCP server over stdio, local web UI) on an isolated data dir. Use after any change to src/, before committing, or when something looks off.
---

# Verify recombobulator

Surfaces: the `rcb` CLI (primary), the MCP server (`rcb mcp`, stdio), and the web UI (`rcb ui`, http://127.0.0.1:4777). All three read one SQLite DB.

Always verify on an **isolated** data dir. Never point a verification run at `data/recombobulator.db`, which is the user's real index.

## Launch

One command does everything below and leaves evidence:

```bash
scripts/verify.sh                 # default repo consultutah/crm
scripts/verify.sh owner/name      # any repo spec: owner/name, https URL, or local path
```

It sets `RCB_DATA_DIR`/`RCB_DB` to `.cache/verify-<ts>/` and `RCB_REPOS_DIR=data/repos`, so existing bare clones are reused and the real DB is untouched. Ready means `index` printed a `full … parsed N` line and `GET /api/stats` on the verify port answers.

Manual launch, if you need to drive one piece:

```bash
export RCB_DATA_DIR=$PWD/.cache/verify-manual RCB_DB=$PWD/.cache/verify-manual/v.db RCB_REPOS_DIR=$PWD/data/repos
./bin/rcb.ts index --repo consultutah/crm
./bin/rcb.ts ontology && ./bin/rcb.ts embed
./bin/rcb.ts ui --port 4799 &      # ready when stderr prints "UI on http://127.0.0.1:4799" (~4 s)
```

Node must run with `--liftoff-only`. `bin/rcb.ts` re-execs itself with it, and the npm scripts pass it. Without it, tree-sitter grammars crash V8 ("Fatal process out of memory: Zone").

## Doctor

Run this read-only check first when anything looks wrong:

```bash
./bin/rcb.ts status | head -40                         # counts per table, purpose sources, repos + indexed sha
curl -s -m 2 http://127.0.0.1:11434/api/tags | head -c 200   # Ollama up? (needed for embed/summarize, not for indexing)
lsof -nP -iTCP:4799 -sTCP:LISTEN                       # is the port ours (node … rcb.ts ui)?
```

`status` must show non-zero `entries`, `screens`, `fields`. If `embeddings` is 0, semantic search falls back to keyword.

## Drive

- **CLI:** `./bin/rcb.ts search "invoice payment" --mode hybrid`, `./bin/rcb.ts plan "customer portal to pay invoices"`, `./bin/rcb.ts sql "select kind, count(*) from entries group by 1"`.
- **MCP:** `node scripts/mcp-smoke.ts` spawns `rcb mcp` over stdio with the SDK client, lists tools and calls `search_code`, `get_source`, `list_screens`/`get_screen`, `list_term_variations`/`ontology_lookup`, `query_sql` (including a rejected write), `plan_build`, and `prompts/list`. Every line is PASS or FAIL.
- **Web UI:** `PLAYWRIGHT_BROWSERS_PATH=.cache/ms-playwright node scripts/ui-check.ts http://127.0.0.1:4799 <evidence-dir>` drives every tab in headless Chromium. Stable handles are `#tabs button[data-t=graph|tables|screens|ontology|build]`, `#tname`, `#tq`, `#tbl th[data-c=…]`, `#stbl a[data-k]`, `#sside .badge`, `#olist .card`, `#q`/`#qgo`/`#qres a[data-k]`, `#goal`/`#plango`/`#planout`, and `window.__cy` (the Cytoscape instance).
- **Incremental update on real history:** `./bin/rcb.ts index --repo consultutah/crm --rev <older sha>` then `./bin/rcb.ts update --repo consultutah/crm`. Both lines must say `incremental`, list only the files in `git diff`, and the third run must say `noop`.

Display-less sessions (SSH, launchd) never fire `requestAnimationFrame`. That is why ui-check clicks through DOM events and polls on an interval, and why screenshots are best-effort (usually 0 captured over SSH). Do not "fix" ui-check by switching back to `page.click()` or `waitForSelector`, which hang there.

## Evidence

- `scripts/verify.sh` writes `evidence/verify-<ts>/`: `summary.log` (every step + PASS/FAIL), `index.log`, `status.json`, `mcp.log`, `ui-check.log`, `ui-stats.json`, `tests.log`, and `ui/*.png` when a display exists.
- A proof shows the action **and** the resulting state. Examples: index stats line plus `status.json` counts; MCP call plus returned rows; UI check plus `ui-stats.json`. For incremental claims, include the `changed:` list next to `git diff --name-only old new`.
- `evidence/` is git-ignored on purpose. Copy what you need into the PR or report.

## Cleanup

`scripts/verify.sh` kills the UI server it started (its own PID only) and deletes `.cache/verify-<ts>/` on exit, success or failure, but keeps `evidence/verify-<ts>/`. For a manual launch, kill the PID you started (`kill %1` or the PID from `$!`) and `rm -rf .cache/verify-manual`. Never `pkill node`: the user may be running the real UI or MCP server.

## Helpers

| Script | What it does |
| --- | --- |
| `scripts/verify.sh [repo]` | Full isolated run, exit 1 on any FAIL |
| `scripts/mcp-smoke.ts` | MCP over stdio, PASS/FAIL per tool |
| `scripts/ui-check.ts [url] [dir]` | Headless Chromium through every tab |
| `npm test` | Behavior tests on a throwaway git repo (incremental, idempotency, ontology, parsers) |

Feature map: [features/README.md](features/README.md). Keep it current with `/maintain-verification-skill`.
