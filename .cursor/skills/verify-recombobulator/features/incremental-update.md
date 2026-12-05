# Incremental update

`rcb update` re-indexes only files changed since each repo's `repos.indexed_sha`, using `git diff --name-status old..new` on the bare clone. Per-file blob shas and per-symbol content hashes mean unchanged symbols keep their purpose (including LLM-written ones) and their `indexed_at`.

## Sub-features
- `--rev <sha>` indexes any commit, backward or forward, also incrementally.
- `--full` re-reads everything but converges to identical rows.
- Crash safety: `indexed_sha` advances only after the whole repo is done, and reruns skip files whose blob sha is already stored.

## How to get to it (user POV)
`./bin/rcb.ts update` (all repos) or `./bin/rcb.ts update --repo consultutah/crm`. Over MCP: the `update_index` tool.

## Driving it with the CLI
```bash
git --git-dir=data/repos/consultutah/crm.git log --oneline -4
./bin/rcb.ts index --repo consultutah/crm --rev <3-commits-back>   # "incremental <tip>→<old>"
./bin/rcb.ts update --repo consultutah/crm                          # "incremental <old>→<tip>", same files
./bin/rcb.ts update --repo consultutah/crm                          # "noop"
```
The `changed:` list must equal `git diff --name-only <old> <tip>`, minus unsupported files. Entry count must return to its starting value.

## Gotchas
- About 3 s of every update is the `git fetch` round trip. A no-op costs the same.
- A purpose survives only when the symbol's content hash is unchanged. Edited symbols fall back to heuristic until the next `summarize`.
