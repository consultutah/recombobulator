#!/bin/bash
# Index the public sample apps in scripts/samples.txt into data/samples.db (never the main index).
cd "$(dirname "$0")/.." || exit 1
export RCB_DB="${RCB_DB:-data/samples.db}"
grep -v '^#' scripts/samples.txt | awk 'NF{print $1}' | while read -r r; do
  ./bin/rcb.ts index --repo "$r" "$@" 2>&1 | grep -v '^  ! ' | sed "s|^|[$r] |"
done
