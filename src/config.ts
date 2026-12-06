// Single source of truth for the product name and on-disk layout.
// Rename the product by changing APP_NAME (and the package/bin names if you like).
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_NAME = 'recombobulator';
export const APP_VERSION = '0.1.0';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DATA_DIR = process.env.RCB_DATA_DIR ?? path.join(PROJECT_ROOT, 'data');
/** Bare clones. Override to share clones between an isolated verify DB and the real one. */
export const REPOS_DIR = process.env.RCB_REPOS_DIR ?? path.join(DATA_DIR, 'repos');
export const DB_PATH = process.env.RCB_DB ?? path.join(DATA_DIR, `${APP_NAME}.db`);

export const OLLAMA_URL = process.env.OLLAMA_URL ?? 'http://127.0.0.1:11434';
export const DEFAULT_UI_PORT = Number(process.env.RCB_PORT ?? 4777);

/** Files larger than this are listed but not parsed. Also the partial-clone blob filter. */
/** Partial-clone blob filter: a network saver only. Blobs over it are fetched on demand when they are
 *  indexable source, so no source file is skipped for size. */
export const CLONE_BLOB_FILTER_BYTES = 512 * 1024;
/** Code stored per entry for search, summaries, and context packs. Full source comes from git. */
export const MAX_SNIPPET_CHARS = 4000;
