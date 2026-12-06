# Cross-repo links: design

## Model
Two layers, one owner each.

1. **Endpoints** (`link_endpoints`) are per-file facts: "this file *provides* X" or "this file *consumes* X", where X is a normalized key.
   They are produced by the parser pass (`src/links/extract.ts`) and owned by the file exactly like `entries`. When the file is re-parsed
   they are replaced, and when it is deleted they go too. Each endpoint carries evidence: file, line, snippet, and the enclosing symbol's entry key.
   Repo-level endpoints (path `''`) say what a repo *is*: `repo:owner/name` and `svc:<name>`.
2. **Links** (`links`) are a pure function of endpoints: provider × consumer pairs from *different* repos whose keys match,
   with a kind, a confidence and a reason. Links reference both endpoints with `ON DELETE CASCADE`, so replacing or deleting an endpoint
   removes exactly the links that touched it.

Matching goes through **buckets** (`link_buckets`): coarse lookup keys (an HTTP route's method plus its last literal segment, a MinHash band, a package name).
A per-kind matcher then verifies each candidate pair and scores it.

| Link kind | Provider side (from) | Consumer side (to) | Key |
|---|---|---|---|
| `package` | manifest that publishes a name (package.json `name`, gemspec, pyproject, csproj, pom, Package.swift, go.mod `module`), or the repo itself | dependency / workspace / git-URL dependency / submodule | `npm:@acme/ui`, `repo:owner/name` |
| `http` | server route (Express/Nest/Fastify/Rails/Django/Flask/Spring/ASP.NET/Next API) or OpenAPI operation | client call (fetch/axios/HttpClient/RestTemplate/WebClient/requests/httpx/Faraday/Net::HTTP/URLSession) | `GET /users/{}` |
| `contract` | `.proto` service, GraphQL schema field, JSON Schema `$id`, OpenAPI spec | gRPC stub/impl, GraphQL operation, `$ref` | `grpc:CartService`, `graphql:Query.orders` |
| `rpc` | gRPC server implementation | gRPC client stub | `grpc:CartService` |
| `data` | table definer (DDL, migration, ORM model) | SQL/ORM/collection use | `table:order` |
| `message` | producer (Kafka, SQS/SNS, RabbitMQ, Redis publish) | consumer/listener | `topic:order.created` |
| `config` | env var setter (.env example, compose, k8s) or service definer (compose/k8s service, repo name) | env var reader, service URL/host reference | `env:STRIPE_KEY`, `svc:cartservice` |
| `copy` | near-duplicate function/method (MinHash, Jaccard ≥ 0.8) | its twin | MinHash bands |

Symmetric kinds (two repos both *use* a table, an env var, or a copy) use role `uses`. Those links are oriented by repo URI.

## Incremental
- `replaceFile` deletes the file's endpoints (which cascades to their links and buckets) and inserts the new ones with `resolved = 0`.
- After a repo's pass, `resolveLinks` matches every endpoint with `resolved = 0` against all other repos' endpoints and marks it resolved.
  Unchanged files are never re-read, and a crash leaves unresolved rows that the next run picks up.
- `UNIQUE(from_endpoint, to_endpoint, kind)` + `INSERT OR IGNORE` make resolution idempotent.
- `repos.links_version` versions the extractors. When it is behind, the next index re-extracts endpoints for every file of that repo (`rcb links --rebuild` forces it).

## Ontology
`data` links carry the table's term (singular, normalized), the two sides' columns, and the columns only one side has.
`impact_of` and `cross_repo_links` show `terms.has_variation` next to them, so a disagreement between repos is visible where the link is.

## Secrets
Env endpoints store names only. Snippets for `.env*`, compose and k8s env lines are cut to `NAME=` and never include the value.
