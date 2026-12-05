// Deterministic purposes: docstring first, then a names-based sentence. Every row always has a purpose.
import type { FileFacts, Purpose, SymbolFact } from '../domain.ts';
import { words } from '../parse/util.ts';

const firstSentence = (doc: string) => {
  const flat = doc.replace(/\s+/g, ' ').trim();
  const m = flat.match(/^(.{20,300}?[.!?])(\s|$)/);
  return (m ? m[1]! : flat.slice(0, 300)).trim();
};

const VERBS: Record<string, string> = { get: 'Gets', set: 'Sets', is: 'Checks whether', has: 'Checks whether it has', load: 'Loads', fetch: 'Fetches', save: 'Saves', create: 'Creates', update: 'Updates', delete: 'Deletes', remove: 'Removes', add: 'Adds', handle: 'Handles', on: 'Handles', render: 'Renders', build: 'Builds', make: 'Makes', parse: 'Parses', format: 'Formats', validate: 'Validates', compute: 'Computes', calculate: 'Calculates', init: 'Initializes', reset: 'Resets', toggle: 'Toggles', show: 'Shows', hide: 'Hides', open: 'Opens', close: 'Closes', start: 'Starts', stop: 'Stops', send: 'Sends', apply: 'Applies', find: 'Finds', list: 'Lists', sync: 'Syncs', use: 'React hook for', to: 'Converts to', can: 'Checks whether it can', should: 'Decides whether to', convert: 'Converts', export: 'Exports', import: 'Imports', register: 'Registers', check: 'Checks', process: 'Processes', generate: 'Generates', draw: 'Draws', play: 'Plays', spawn: 'Spawns', select: 'Selects', submit: 'Submits', clear: 'Clears', refresh: 'Refreshes', schedule: 'Schedules' };

export function symbolPurpose(s: SymbolFact): Purpose {
  if (s.doc && s.doc.length > 8) return { text: firstSentence(s.doc), source: 'docstring', model: null };
  if (s.kind === 'class') {
    const what = s.flavor === 'table' ? 'Database table' : s.flavor === 'extension' ? `Extension of ${s.className}` : `${s.flavor[0]!.toUpperCase()}${s.flavor.slice(1)} ${s.className}`;
    const role = /View$/.test(s.className!) && s.bases.includes('View') ? ' (SwiftUI view)' : /(Service|Manager|Store|Repository|Client|Controller|Provider|ViewModel)$/.test(s.className!) ? ` (${s.className!.match(/(Service|Manager|Store|Repository|Client|Controller|Provider|ViewModel)$/)![1]!.toLowerCase()})` : '';
    const fields = s.members.length ? ` with ${s.members.slice(0, 8).join(', ')}${s.members.length > 8 ? `, +${s.members.length - 8} more` : ''}` : '';
    return { text: `${what}${role}${fields}.`, source: 'heuristic', model: null };
  }
  const w = words(s.name!).split(' ');
  const verb = VERBS[w[0]!];
  const rest = w.slice(verb ? 1 : 0).join(' ');
  const owner = s.className ? ` on ${s.className}` : '';
  const text = s.name === 'constructor' || s.name === 'init' ? `Initializes ${s.className ?? 'the object'}.` : verb ? `${verb} ${rest || 'it'}${owner}.` : `${w.join(' ').replace(/^./, (c) => c.toUpperCase())}${owner}.`;
  return { text, source: 'heuristic', model: null };
}

export function filePurpose(path: string, f: FileFacts): Purpose {
  if (f.doc && f.doc.length > 8) return { text: firstSentence(f.doc), source: 'docstring', model: null };
  const base = path.split('/').pop()!;
  const classes = f.symbols.filter((s) => s.kind === 'class').map((s) => s.className!);
  const fns = f.symbols.filter((s) => s.kind === 'function').map((s) => s.name!);
  const screens = f.screens.map((s) => `${s.name} ${s.screenKind}`);
  const parts: string[] = [];
  if (screens.length) parts.push(`UI: ${screens.slice(0, 4).join(', ')}`);
  if (classes.length) parts.push(`defines ${[...new Set(classes)].slice(0, 6).join(', ')}`);
  if (fns.length) parts.push(`functions ${fns.slice(0, 6).join(', ')}${fns.length > 6 ? ` (+${fns.length - 6})` : ''}`);
  if (!parts.length) parts.push(`${f.language} file ${words(base.replace(/\.\w+$/, ''))}`);
  return { text: `${base}: ${parts.join('; ')}.`, source: 'heuristic', model: null };
}

export function repoPurpose(description: string | null, readme: string | null, langs: string[]): Purpose {
  if (description) return { text: description, source: 'github', model: null };
  if (readme) {
    const para = readme.split(/\n\s*\n/).map((p) => p.replace(/<[^>]+>|!\[[^\]]*\]\([^)]*\)|\[!\[.*?\]\(.*?\)\]\(.*?\)/g, '').trim()).find((p) => p && !p.startsWith('#') && p.length > 20);
    if (para) return { text: firstSentence(para.replace(/\s+/g, ' ')), source: 'docstring', model: null };
  }
  return { text: `Repository (${langs.slice(0, 3).join(', ') || 'unknown languages'}).`, source: 'heuristic', model: null };
}
