// Optional project config: recombobulator.config.json (or RCB_CONFIG). Flags and env vars override it.
// API keys never live here — they come from the environment or a gitignored .env.local.
import fs from 'node:fs';
import path from 'node:path';
import { PROJECT_ROOT } from './config.ts';
import type { Price } from './llm/pricing.ts';

export interface RcbConfig {
  /** default chat provider, "vendor:model" */
  provider?: string;
  /** default embedding provider, "vendor:model" */
  embed?: string;
  concurrency?: number;
  maxRetries?: number;
  cache?: boolean;
  /** USD per 1M tokens, keyed by "vendor:model" */
  pricing?: Record<string, Price>;
  /** skip categories to index anyway: vendored, generated, minified, lockfile, or all */
  include?: string[];
}

let cached: { file: string; config: RcbConfig } | undefined;
export function loadConfig(): RcbConfig {
  const file = process.env.RCB_CONFIG ?? path.join(PROJECT_ROOT, 'recombobulator.config.json');
  if (cached?.file === file) return cached.config;
  let config: RcbConfig = {};
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as RcbConfig & Record<string, unknown>;
    for (const k of Object.keys(raw)) if (/key|secret|token/i.test(k)) throw new Error(`${file}: put API keys in .env.local or the environment, not the config file (found "${k}")`);
    config = raw;
  }
  cached = { file, config };
  return config;
}

/** Load KEY=value lines from .env.local (gitignored) without overriding variables already set. */
export function loadEnvLocal(): void {
  const file = process.env.RCB_ENV_FILE ?? path.join(PROJECT_ROOT, '.env.local');
  if (fs.existsSync(file)) process.loadEnvFile(file);
}
