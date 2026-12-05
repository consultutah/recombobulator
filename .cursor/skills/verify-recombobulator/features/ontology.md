# Ontology and term variations

`rcb ontology` derives domain terms from class/struct/interface/table/screen names (suffixes such as Model/View/Service are stripped and plurals singularized). Each term is grouped into senses per context `repo/area:layer`. A term varies when its data-bearing senses' attribute sets barely overlap (variation_score ≥ 0.6).

## Sub-features
- Relations: `has` (member/base types), `shown_on` (entity term with a UI sense).
- `--provider ollama:<model>` adds LLM-written meanings per context for the most divergent terms.

## How to get to it (user POV)
UI → Ontology tab (or Graph → Ontology view; orange nodes vary). MCP: `list_term_variations`, `ontology_lookup`.

## Driving it with the CLI / MCP
`./bin/rcb.ts ontology` prints `{terms, senses, relations, variations}`. On consultutah, `user` must vary between `appcaster/src:service` and `crm/schema:data` (or similar contexts).

## Gotchas
- UI senses are excluded from variation scoring, because view state always differs from entity fields.
- Rebuilt wholesale each run (derived data), so rerunning is safe.
