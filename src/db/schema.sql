-- recombobulator schema v1. Applied idempotently on every open.
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS repos (
  uri            TEXT PRIMARY KEY,          -- https://github.com/owner/name
  owner          TEXT NOT NULL,
  name           TEXT NOT NULL,
  default_branch TEXT,
  description    TEXT,
  primary_language TEXT,
  is_private     INTEGER,
  clone_url      TEXT NOT NULL,
  indexed_sha    TEXT,                       -- last commit fully indexed; updates diff from here
  indexed_at     TEXT
);

-- The core table: one row per repo, file, class, or function/method.
-- file_path, class_name, symbol_name are NULL when the row describes something coarser.
CREATE TABLE IF NOT EXISTS entries (
  id             INTEGER PRIMARY KEY,
  key            TEXT NOT NULL UNIQUE,       -- repo|kind|path|class|name (see domain.entryKey)
  indexed_at     TEXT NOT NULL,              -- ISO-8601 UTC; bumped only when content changes
  repo_uri       TEXT NOT NULL REFERENCES repos(uri) ON DELETE CASCADE,
  file_path      TEXT,
  class_name     TEXT,
  symbol_name    TEXT,
  kind           TEXT NOT NULL CHECK (kind IN ('repo','file','class','function','method')),
  flavor         TEXT,
  language       TEXT,
  signature      TEXT,
  start_line     INTEGER,
  end_line       INTEGER,
  doc            TEXT,
  code           TEXT,                       -- truncated snippet; full source via git
  members        TEXT,                       -- JSON array (classes)
  refs           TEXT,                       -- JSON array: referenced domain types + bases (classes)
  content_hash   TEXT NOT NULL,
  purpose        TEXT,
  purpose_source TEXT CHECK (purpose_source IN ('llm','docstring','heuristic','github')),
  purpose_model  TEXT,
  purpose_hash   TEXT,                       -- content_hash the purpose was written for
  commit_sha     TEXT
);
CREATE INDEX IF NOT EXISTS entries_indexed_at ON entries(indexed_at);
CREATE INDEX IF NOT EXISTS entries_repo_file ON entries(repo_uri, file_path);
CREATE INDEX IF NOT EXISTS entries_symbol ON entries(symbol_name);
CREATE INDEX IF NOT EXISTS entries_class ON entries(class_name);
CREATE INDEX IF NOT EXISTS entries_kind ON entries(kind);

CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
  file_path, class_name, symbol_name, signature, doc, purpose,
  content='entries', content_rowid='id', tokenize='porter unicode61'
);
CREATE TRIGGER IF NOT EXISTS entries_ai AFTER INSERT ON entries BEGIN
  INSERT INTO entries_fts(rowid, file_path, class_name, symbol_name, signature, doc, purpose)
  VALUES (new.id, new.file_path, new.class_name, new.symbol_name, new.signature, new.doc, new.purpose);
END;
CREATE TRIGGER IF NOT EXISTS entries_ad AFTER DELETE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, file_path, class_name, symbol_name, signature, doc, purpose)
  VALUES ('delete', old.id, old.file_path, old.class_name, old.symbol_name, old.signature, old.doc, old.purpose);
END;
CREATE TRIGGER IF NOT EXISTS entries_au AFTER UPDATE ON entries BEGIN
  INSERT INTO entries_fts(entries_fts, rowid, file_path, class_name, symbol_name, signature, doc, purpose)
  VALUES ('delete', old.id, old.file_path, old.class_name, old.symbol_name, old.signature, old.doc, old.purpose);
  INSERT INTO entries_fts(rowid, file_path, class_name, symbol_name, signature, doc, purpose)
  VALUES (new.id, new.file_path, new.class_name, new.symbol_name, new.signature, new.doc, new.purpose);
END;

-- Per-file bookkeeping so unchanged files are skipped (idempotent, resumable).
CREATE TABLE IF NOT EXISTS files (
  repo_uri   TEXT NOT NULL REFERENCES repos(uri) ON DELETE CASCADE,
  path       TEXT NOT NULL,
  blob_sha   TEXT NOT NULL,
  language   TEXT,
  bytes      INTEGER,
  parsed     INTEGER NOT NULL,               -- 1 parsed, 0 file row only, -1 parse failed (retried every run)
  dom_toggles TEXT,                           -- JSON DomToggle[] for cross-file joins
  routes     TEXT,                            -- JSON route map
  PRIMARY KEY (repo_uri, path)
);

CREATE TABLE IF NOT EXISTS embeddings (
  entry_key    TEXT PRIMARY KEY REFERENCES entries(key) ON DELETE CASCADE,
  model        TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  dim          INTEGER NOT NULL,
  vec          BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS screens (
  id          INTEGER PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE,          -- repo|path|name
  repo_uri    TEXT NOT NULL REFERENCES repos(uri) ON DELETE CASCADE,
  file_path   TEXT NOT NULL,
  name        TEXT NOT NULL,
  screen_kind TEXT NOT NULL,
  platform    TEXT NOT NULL,
  framework   TEXT NOT NULL,
  route       TEXT,
  start_line  INTEGER,
  indexed_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS screens_repo_file ON screens(repo_uri, file_path);

CREATE TABLE IF NOT EXISTS fields (
  id        INTEGER PRIMARY KEY,
  screen_id INTEGER NOT NULL REFERENCES screens(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  label     TEXT,
  control   TEXT NOT NULL,
  binding   TEXT,
  dom_id    TEXT,
  line      INTEGER
);
CREATE INDEX IF NOT EXISTS fields_screen ON fields(screen_id);

CREATE TABLE IF NOT EXISTS field_conditions (
  id         INTEGER PRIMARY KEY,
  field_id   INTEGER NOT NULL REFERENCES fields(id) ON DELETE CASCADE,
  effect     TEXT NOT NULL CHECK (effect IN ('shown','hidden','disabled','enabled','required','readonly')),
  expression TEXT NOT NULL,
  depends_on TEXT NOT NULL,                   -- JSON array of state/flag names
  via        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS field_conditions_field ON field_conditions(field_id);

-- Ontology: derived wholesale from entries + screens by `rcb ontology` (cheap to rebuild).
CREATE TABLE IF NOT EXISTS terms (
  term            TEXT PRIMARY KEY,           -- normalized, e.g. 'user'
  display         TEXT NOT NULL,              -- most common spelling, e.g. 'User'
  kinds           TEXT NOT NULL,              -- JSON: entity, ui, service, field ...
  n_contexts      INTEGER NOT NULL,
  n_senses        INTEGER NOT NULL,
  variation_score REAL NOT NULL,              -- 0 = same meaning everywhere, 1 = disjoint meanings
  has_variation   INTEGER NOT NULL,
  summary         TEXT,
  summary_source  TEXT
);
CREATE TABLE IF NOT EXISTS term_senses (
  id          INTEGER PRIMARY KEY,
  term        TEXT NOT NULL REFERENCES terms(term) ON DELETE CASCADE,
  context     TEXT NOT NULL,                  -- repo or repo/area where this meaning lives
  role        TEXT NOT NULL,                  -- entity | ui | service | field | other
  spellings   TEXT NOT NULL,                  -- JSON: names seen (UserModel, UserView)
  attributes  TEXT NOT NULL,                  -- JSON: member / field names
  evidence    TEXT NOT NULL,                  -- JSON: entry or screen keys
  meaning     TEXT,
  meaning_source TEXT
);
CREATE INDEX IF NOT EXISTS term_senses_term ON term_senses(term);
CREATE TABLE IF NOT EXISTS term_relations (
  from_term TEXT NOT NULL,
  rel       TEXT NOT NULL,                    -- has | is_a | shown_on | uses
  to_term   TEXT NOT NULL,
  context   TEXT NOT NULL,
  evidence  TEXT,
  PRIMARY KEY (from_term, rel, to_term, context)
);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY,
  command     TEXT NOT NULL,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  status      TEXT NOT NULL,                  -- running | ok | failed
  stats       TEXT
);

-- LLM prompt cache: key = sha256(provider, options, prompt). Identical prompts are never billed twice.
CREATE TABLE IF NOT EXISTS llm_cache (
  key         TEXT PRIMARY KEY,
  provider    TEXT NOT NULL,
  kind        TEXT,
  response    TEXT NOT NULL,
  created_at  TEXT NOT NULL
);

-- One row per LLM/embedding call (or cache hit): the per-run token and cost log.
CREATE TABLE IF NOT EXISTS llm_calls (
  id            INTEGER PRIMARY KEY,
  run_id        INTEGER,
  at            TEXT NOT NULL,
  provider      TEXT NOT NULL,
  kind          TEXT,
  cached        INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER,
  output_tokens INTEGER,
  cost_usd      REAL,
  ms            INTEGER,
  retries       INTEGER,
  status        TEXT
);
CREATE INDEX IF NOT EXISTS llm_calls_run ON llm_calls(run_id);

-- Files deliberately not indexed, and why (binary | vendored | generated | minified | lockfile).
-- Size is never a reason. Re-index with --include vendored,generated,minified,lockfile (or all) and --full to pull them in.
CREATE TABLE IF NOT EXISTS skipped_files (
  repo_uri  TEXT NOT NULL REFERENCES repos(uri) ON DELETE CASCADE,
  path      TEXT NOT NULL,
  blob_sha  TEXT,
  bytes     INTEGER,
  reason    TEXT NOT NULL,
  PRIMARY KEY (repo_uri, path)
);

-- Cross-repo links (docs/cross-repo-links.md). Endpoints are per-file facts owned like entries; links are derived.
CREATE TABLE IF NOT EXISTS link_endpoints (
  id         INTEGER PRIMARY KEY,
  repo_uri   TEXT NOT NULL REFERENCES repos(uri) ON DELETE CASCADE,
  file_path  TEXT NOT NULL,                   -- '' for repo-level endpoints (repo:owner/name, svc:name)
  line       INTEGER,
  entry_key  TEXT,                            -- enclosing symbol (entries.key), when there is one
  kind       TEXT NOT NULL,                   -- package | http | contract | rpc | data | message | config | copy
  role       TEXT NOT NULL CHECK (role IN ('provides','consumes','uses')),
  key        TEXT NOT NULL,                   -- normalized identity, e.g. 'GET /users/{}', 'table:order'
  snippet    TEXT,
  meta       TEXT,                            -- JSON, kind-specific (columns, method, host, minhash)
  resolved   INTEGER NOT NULL DEFAULT 0       -- 0 until matched against other repos' endpoints
);
CREATE INDEX IF NOT EXISTS link_endpoints_file ON link_endpoints(repo_uri, file_path);
CREATE INDEX IF NOT EXISTS link_endpoints_key ON link_endpoints(kind, key);
CREATE INDEX IF NOT EXISTS link_endpoints_unresolved ON link_endpoints(resolved) WHERE resolved = 0;
CREATE TABLE IF NOT EXISTS link_buckets (
  bucket      TEXT NOT NULL,                  -- coarse lookup key (kind-prefixed)
  endpoint_id INTEGER NOT NULL REFERENCES link_endpoints(id) ON DELETE CASCADE,
  PRIMARY KEY (bucket, endpoint_id)
);
CREATE INDEX IF NOT EXISTS link_buckets_endpoint ON link_buckets(endpoint_id);
CREATE TABLE IF NOT EXISTS links (
  id            INTEGER PRIMARY KEY,
  kind          TEXT NOT NULL,
  from_endpoint INTEGER NOT NULL REFERENCES link_endpoints(id) ON DELETE CASCADE,  -- provider / definer / producer
  to_endpoint   INTEGER NOT NULL REFERENCES link_endpoints(id) ON DELETE CASCADE,  -- consumer / user
  from_repo     TEXT NOT NULL,
  to_repo       TEXT NOT NULL,
  confidence    REAL NOT NULL,                -- 0..1
  reason        TEXT NOT NULL,                -- why the matcher accepted the pair
  detail        TEXT,                         -- JSON (term + column diff for data, jaccard for copy, ...)
  created_at    TEXT NOT NULL,
  UNIQUE (from_endpoint, to_endpoint, kind)
);
CREATE INDEX IF NOT EXISTS links_repos ON links(from_repo, to_repo);
CREATE INDEX IF NOT EXISTS links_to ON links(to_endpoint);
