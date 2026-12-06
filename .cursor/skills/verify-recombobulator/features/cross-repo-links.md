# Cross-repo links

Edges between repos and between files/symbols in different repos, stored in `link_endpoints` and `links`, with kind, confidence, reason and file/line/snippet evidence on both sides. Design: `docs/cross-repo-links.md`.

## Sub-features
- Kinds: package, http, contract, rpc, data, message, config, copy.
- Incremental: changed files replace their endpoints, and only pending endpoints are matched after each repo pass.
- Surfaces: `rcb links|impact|trace`, MCP `cross_repo_links` / `impact_of` / `trace`, the `plan_build` "Linked code in other repos" section, and the UI **Links** tab (repo graph colored by kind, with edge/node drill-down to evidence and a table view).

## How to get to it (user POV)
`./bin/rcb.ts links --graph`, or open the UI at `#links` (`#links-table` for the table).

## Proof
1. `node --liftoff-only --test test/links.test.ts`: every kind with evidence, impact, trace, plan, idempotent rerun, incremental change, delete, and version bump.
2. `node --liftoff-only scripts/link-fixture.ts`: prints counts for all 8 kinds (≈51 links) into `data/fixtures/links.db`.
3. Spot-check: pick a link in `rcb links`, open both `file:line`s with `git -C data/repos/<owner>/<name>.git show HEAD:<file>`, and confirm the snippet.
4. `scripts/mcp-smoke.ts` / `scripts/ui-check.ts` (run by `verify.sh`, which indexes the fixture alongside the main repo).

## Gotchas
- A matcher change without a `MATCH_VERSION` bump leaves stale links in existing DBs (use `rcb links --resolve`).
- Unrelated sample repos produce structural coincidences (`POST /users` exists in many apps), which stay below 0.8 confidence. Filter with `--min`.
