# Org / repo indexing

Indexes every repo in a GitHub org or user (`rcb index <owner>`) or one repo (`--repo`). Each repo becomes a bare partial clone under `data/repos/`, and every supported file becomes `entries` rows (repo, file, class, function, method), each with a purpose.

## Sub-features
- Owner listing via `gh repo list` when signed in (private repos), else the public REST API. Forks and archived repos are skipped unless `--include-forks`.
- Languages: TS/JS/JSX/TSX (TypeScript compiler API); Ruby, Python, C#, Java (tree-sitter, bundled modern runtime) plus Swift, Go, Kotlin, Rust, PHP, Lua; framework routes (Express/Fastify/NestJS, Rails, Django/Flask/FastAPI, Spring, ASP.NET) as `flavor='route'` rows; GDScript (line regex); SQL `CREATE TABLE` as class rows; other text files as file rows. Coverage table: README.
- Purposes: docstring, then GitHub description / README, then a names-based heuristic. `rcb summarize --provider …` upgrades rows to LLM-written purposes.

## How to get to it (user POV)
`./bin/rcb.ts index consultutah` or `./bin/rcb.ts index --repo consultutah/crm`, then `./bin/rcb.ts status`.

## Driving it with the CLI
Run in an isolated data dir (see SKILL.md). Expect `full ∅→<sha> parsed N … failed 0`. Then `rcb sql "select kind, count(*) from entries where repo_uri like '%crm' group by 1"` returns repo=1 and non-zero file/class/function rows.

## Gotchas
- First clone time is network-bound (dosewise took ~195 s). Parsing is ~1–3 s per repo.
- No size limit: source blobs over the partial-clone filter are fetched on demand (`blobsFetched` in stats). Only binary, vendored, generated, minified and lockfiles are skipped, each logged in `skipped_files` with a reason; `--include` overrides. Check: `npm test` → `test/largefiles.test.ts` (50k-line files).
- A file that fails to parse is stored with `files.parsed = -1` and retried every run.
