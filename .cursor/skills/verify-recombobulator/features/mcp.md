# MCP server

`rcb mcp` (stdio) or `rcb mcp --http 4778` (Streamable HTTP at /mcp). It provides 13 tools, the resource `rcb://schema`, and the prompt `build_from_existing`.

## Sub-features
Tools: `list_repos`, `search_code`, `get_source`, `file_outline`, `list_screens`, `get_screen`, `field_rules_for`, `ontology_lookup`, `list_term_variations`, `recent_changes`, `query_sql` (read-only), `plan_build`, `update_index`.

## How to get to it (user POV)
Add to Cursor's `mcp.json` (see README), then ask the agent "use recombobulator to plan …".

## Driving it with the SDK client
`node scripts/mcp-smoke.ts ["query"]`. Every line must be PASS.

## Gotchas
- stdout is the protocol channel. Never `console.log` from server code paths; use stderr.
- `plan_build` with `draft: true` calls the local LLM and can take 30–90 s.
