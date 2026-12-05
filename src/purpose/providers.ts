// Pluggable LLM providers. Spec strings: "none" | "ollama:<model>" | "cli:<command>" (prompt on stdin).
// e.g.  ollama:qwen2.5-coder:3b   cli:claude -p   cli:codex exec -   cli:agent -p
import { spawn } from 'node:child_process';
import { OLLAMA_URL } from '../config.ts';

export interface LlmProvider {
  /** recorded in entries.purpose_model */
  model: string;
  complete(prompt: string, opts?: { json?: boolean }): Promise<string>;
}

export function parseProvider(spec: string | undefined): LlmProvider | null {
  if (!spec || spec === 'none' || spec === 'heuristic') return null;
  if (spec.startsWith('ollama:')) return ollama(spec.slice(7));
  if (spec.startsWith('cli:')) return cli(spec.slice(4));
  throw new Error(`Unknown provider "${spec}". Use none | ollama:<model> | cli:<command>`);
}

function ollama(model: string): LlmProvider {
  return {
    model: `ollama:${model}`,
    async complete(prompt, opts) {
      const res = await fetch(`${OLLAMA_URL}/api/chat`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, stream: false, format: opts?.json ? 'json' : undefined, options: { temperature: 0.1, num_ctx: 8192 }, messages: [{ role: 'user', content: prompt }] }),
      });
      if (!res.ok) throw new Error(`ollama ${res.status}: ${await res.text()}`);
      const body = (await res.json()) as { message?: { content?: string } };
      return body.message?.content ?? '';
    },
  };
}

function cli(command: string): LlmProvider {
  return {
    model: `cli:${command.split(/\s+/)[0]}`,
    complete(prompt) {
      return new Promise((resolve, reject) => {
        const child = spawn(command, { shell: true, stdio: ['pipe', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (d) => (out += d));
        child.stderr.on('data', (d) => (err += d));
        child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`${command} exited ${code}: ${err.slice(0, 500)}`))));
        child.stdin.end(prompt);
      });
    },
  };
}

/** Pull the first JSON object out of model output (models sometimes wrap it in prose or fences). */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>; } catch { return null; }
}

export async function ollamaUp(): Promise<boolean> {
  try { return (await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(1500) })).ok; } catch { return false; }
}
