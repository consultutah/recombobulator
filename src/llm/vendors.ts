// The vendor table: every supported LLM backend is one row. Adding a vendor = adding a row (and a wire, if new).
// Spec strings are "vendor:model"; the model part may itself contain ':' or '/' (ollama:qwen2.5-coder:3b,
// openrouter:anthropic/claude-sonnet-4.5). Base URLs are overridable (RCB_<VENDOR>_BASE_URL) so tests can
// point every vendor at a local mock that speaks its wire format.
import { OLLAMA_URL } from '../config.ts';

export const WIRES = ['anthropic', 'openai-chat', 'ollama', 'cli'] as const;
export type Wire = (typeof WIRES)[number];

export interface VendorSpec {
  readonly id: string;
  readonly wire: Wire;
  readonly label: string;
  /** default base URL (no trailing slash); overridden by env RCB_<ID>_BASE_URL */
  readonly baseUrl: string;
  /** env var holding the API key; undefined = no key needed */
  readonly keyEnv?: string;
  readonly keyOptional?: boolean;
  /** vendor sends JSON-mode via response_format */
  readonly jsonMode?: boolean;
  /** OpenAI's newer models reject temperature/max_tokens; use max_completion_tokens and default temperature */
  readonly openaiStyleParams?: boolean;
  /** has an /embeddings endpoint on the same wire */
  readonly embeddings?: boolean;
  readonly defaultModel: string;
  readonly defaultEmbedModel?: string;
  readonly extraHeaders?: Record<string, string>;
}

const v = (s: VendorSpec) => s;
export const VENDORS = {
  anthropic: v({ id: 'anthropic', wire: 'anthropic', label: 'Anthropic Claude (Messages API)', baseUrl: 'https://api.anthropic.com', keyEnv: 'ANTHROPIC_API_KEY', defaultModel: 'claude-haiku-4-5' }),
  openai: v({ id: 'openai', wire: 'openai-chat', label: 'OpenAI ChatGPT models (Chat Completions)', baseUrl: 'https://api.openai.com/v1', keyEnv: 'OPENAI_API_KEY', jsonMode: true, openaiStyleParams: true, embeddings: true, defaultModel: 'gpt-5-mini', defaultEmbedModel: 'text-embedding-3-small' }),
  xai: v({ id: 'xai', wire: 'openai-chat', label: 'xAI Grok (OpenAI-compatible)', baseUrl: 'https://api.x.ai/v1', keyEnv: 'XAI_API_KEY', jsonMode: true, defaultModel: 'grok-4-fast-non-reasoning' }),
  openrouter: v({ id: 'openrouter', wire: 'openai-chat', label: 'OpenRouter (any model slug)', baseUrl: 'https://openrouter.ai/api/v1', keyEnv: 'OPENROUTER_API_KEY', embeddings: true, defaultModel: 'anthropic/claude-haiku-4.5', defaultEmbedModel: 'openai/text-embedding-3-small', extraHeaders: { 'HTTP-Referer': 'https://github.com/consultutah/recombobulator', 'X-Title': 'recombobulator' } }),
  compat: v({ id: 'compat', wire: 'openai-chat', label: 'Any OpenAI-compatible server (set RCB_COMPAT_BASE_URL)', baseUrl: '', keyEnv: 'RCB_COMPAT_API_KEY', keyOptional: true, embeddings: true, defaultModel: 'default' }),
  ollama: v({ id: 'ollama', wire: 'ollama', label: 'Local Ollama', baseUrl: OLLAMA_URL, embeddings: true, defaultModel: 'qwen2.5-coder:3b', defaultEmbedModel: 'embeddinggemma' }),
  cli: v({ id: 'cli', wire: 'cli', label: 'Any CLI that reads a prompt on stdin (cli:claude -p)', baseUrl: '', defaultModel: '' }),
} as const satisfies Record<string, VendorSpec>;
export type VendorId = keyof typeof VENDORS;

export interface ProviderSpec { readonly vendor: VendorSpec; readonly model: string; readonly id: string }

export const isVendorId = (s: string): s is VendorId => Object.hasOwn(VENDORS, s);

/** "vendor:model" → spec. "none"/"heuristic"/"" → null. A bare vendor ("anthropic") uses its default model. */
export function parseSpec(raw: string | undefined | null, purpose: 'chat' | 'embed' = 'chat'): ProviderSpec | null {
  const s = raw?.trim();
  if (!s || s === 'none' || s === 'heuristic') return null;
  const i = s.indexOf(':');
  const vendorId = i < 0 ? s : s.slice(0, i);
  if (!isVendorId(vendorId)) throw new Error(`Unknown provider vendor "${vendorId}". Use one of: ${Object.keys(VENDORS).join(', ')} (as vendor:model), or none.`);
  const vendor = VENDORS[vendorId];
  const model = (i < 0 ? '' : s.slice(i + 1)) || (purpose === 'embed' ? vendor.defaultEmbedModel : vendor.defaultModel) || '';
  if (!model) throw new Error(`Provider "${s}" needs a model, e.g. ${vendorId}:<model>`);
  if (purpose === 'embed' && !vendor.embeddings) throw new Error(`${vendor.label} has no embeddings endpoint; use ollama:embeddinggemma, openai:text-embedding-3-small, or openrouter:<embedding-model>`);
  return { vendor, model, id: `${vendorId}:${model}` };
}

/** Embedding rows written before providers existed stored a bare Ollama model name. */
export const normalizeEmbedModelId = (m: string) => (isVendorId(m.split(':')[0] ?? '') ? m : `ollama:${m}`);

export function baseUrlOf(vendor: VendorSpec): string {
  const env = process.env[`RCB_${vendor.id.toUpperCase()}_BASE_URL`];
  const url = (env || vendor.baseUrl).replace(/\/+$/, '');
  if (!url && vendor.wire !== 'cli') throw new Error(`Set RCB_${vendor.id.toUpperCase()}_BASE_URL for the ${vendor.id} provider`);
  return url;
}

/** Reads the key from the environment only. Never log the return value. */
export function apiKeyOf(vendor: VendorSpec): string | undefined {
  if (!vendor.keyEnv) return undefined;
  const k = process.env[vendor.keyEnv]?.trim();
  if (!k && !vendor.keyOptional) throw new Error(`${vendor.label} needs ${vendor.keyEnv}. Add it to .env.local in the project root (gitignored) or export it; see README "LLM providers".`);
  return k || undefined;
}

export const keyStatus = (vendor: VendorSpec): 'not needed' | 'set' | 'missing' | 'optional' =>
  !vendor.keyEnv ? 'not needed' : process.env[vendor.keyEnv]?.trim() ? 'set' : vendor.keyOptional ? 'optional' : 'missing';
