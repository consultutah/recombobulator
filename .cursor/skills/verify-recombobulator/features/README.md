# Feature map

| Feature | File | Primary proof |
| --- | --- | --- |
| Org / repo indexing | [indexing.md](indexing.md) | `rcb index` stats line + `rcb status` counts |
| Incremental update | [incremental-update.md](incremental-update.md) | `incremental … changed:` equals `git diff --name-only` |
| Screens, fields, visibility rules | [screens.md](screens.md) | `get_screen` rules / UI screen inspector badges |
| Ontology and term variations | [ontology.md](ontology.md) | `list_term_variations` rows with ≥2 senses |
| MCP server | [mcp.md](mcp.md) | `scripts/mcp-smoke.ts` all PASS |
| Web UI | [web-ui.md](web-ui.md) | `scripts/ui-check.ts` all PASS |
| Cross-repo links | [cross-repo-links.md](cross-repo-links.md) | `node --test test/links.test.ts` + `rcb links --counts` on the acme fixture (all 8 kinds) |
