#!/usr/bin/env -S node --liftoff-only
// CLI entry. Every surface (indexer, summarizer, ontology, search, plan, UI, MCP) is one subcommand.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// tree-sitter-wasms needs V8's baseline wasm tier only (see src/parse/treesitter.ts). Re-exec once with the flag.
if (!process.execArgv.includes('--liftoff-only')) {
  const r = spawnSync(process.execPath, ['--liftoff-only', ...process.execArgv, fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}

const { main } = await import('../src/cli.ts');
try {
  await main(process.argv.slice(2));
} catch (e) {
  process.stderr.write(`rcb: ${(e as Error).message}\n`);
  if (process.env.RCB_DEBUG) process.stderr.write(`${(e as Error).stack}\n`);
  process.exit(1);
}
