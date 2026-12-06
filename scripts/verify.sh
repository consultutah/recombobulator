#!/usr/bin/env bash
# End-to-end verification on an ISOLATED data dir (never touches data/recombobulator.db):
# typecheck + tests, index a real repo, ontology, embeddings, then drive the MCP server and the web UI.
# Usage: scripts/verify.sh [repo-spec]   (default consultutah/crm; reuses clones in data/repos)
# Evidence: evidence/verify-<timestamp>/ (kept after cleanup)
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="/opt/homebrew/bin:/usr/local/bin:$PATH"
REPO="${1:-consultutah/crm}"
TS="$(date +%Y%m%d-%H%M%S)"
EVID="evidence/verify-$TS"
WORK=".cache/verify-$TS"
PORT="${RCB_VERIFY_PORT:-4799}"
mkdir -p "$EVID" "$WORK"
export RCB_DATA_DIR="$PWD/$WORK" RCB_DB="$PWD/$WORK/verify.db" RCB_REPOS_DIR="$PWD/data/repos" PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/ms-playwright"
UI_PID=""
cleanup() { [ -n "$UI_PID" ] && kill "$UI_PID" 2>/dev/null || true; rm -rf "$WORK"; }
trap cleanup EXIT

step() { echo; echo "== $*" | tee -a "$EVID/summary.log"; }
step "typecheck";            npx tsc --noEmit 2>&1 | tee "$EVID/typecheck.log"
step "unit/behavior tests";  npm test 2>&1 | tee "$EVID/tests.log" | grep -E "^ℹ (pass|fail)" | tee -a "$EVID/summary.log"
step "index $REPO";          ./bin/rcb.ts index --repo "$REPO" 2>&1 | tee "$EVID/index.log" | tee -a "$EVID/summary.log"
step "update (expect noop)"; ./bin/rcb.ts update 2>&1 | tee -a "$EVID/summary.log"
step "cross-repo links (acme fixture, 8 repos)"; node --liftoff-only scripts/link-fixture.ts --into-current-db 2>&1 | tee "$EVID/links.log" | tee -a "$EVID/summary.log"
step "ontology";             ./bin/rcb.ts ontology | tee -a "$EVID/summary.log"
if curl -s -m 2 http://127.0.0.1:11434/api/tags >/dev/null; then
  step "embed";              ./bin/rcb.ts embed | tee -a "$EVID/summary.log"
else
  step "embed SKIPPED (Ollama not reachable; search falls back to keyword)"
fi
step "status";               ./bin/rcb.ts status > "$EVID/status.json"; head -c 600 "$EVID/status.json" | tee -a "$EVID/summary.log"; echo
step "MCP smoke (stdio)";    node scripts/mcp-smoke.ts 2>&1 | tee "$EVID/mcp.log" | tee -a "$EVID/summary.log"
step "web UI on :$PORT"
./bin/rcb.ts ui --port "$PORT" > "$EVID/ui-server.log" 2>&1 & UI_PID=$!
for _ in $(seq 1 40); do curl -s -m 1 "http://127.0.0.1:$PORT/api/stats" >/dev/null && break; sleep 0.5; done
curl -s "http://127.0.0.1:$PORT/api/stats" > "$EVID/ui-stats.json"
node scripts/ui-check.ts "http://127.0.0.1:$PORT" "$EVID/ui" 2>&1 | tee "$EVID/ui-check.log" | tee -a "$EVID/summary.log"
step "RESULT: $(grep -c '^FAIL' "$EVID/summary.log" || true) failing checks; evidence in $EVID"
! grep -q '^FAIL' "$EVID/summary.log"
