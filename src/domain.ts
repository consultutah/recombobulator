// Core data model. Everything the parsers produce and the DB stores is one of these shapes.

/** The five row granularities Jeff asked for: a row can describe a repo, a file, a class, or a function/method. */
export const ENTRY_KINDS = ['repo', 'file', 'class', 'function', 'method'] as const;
export type EntryKind = (typeof ENTRY_KINDS)[number];

/** How a purpose was produced. 'llm' rows also carry the model name. */
export const PURPOSE_SOURCES = ['llm', 'docstring', 'heuristic', 'github'] as const;
export type PurposeSource = (typeof PURPOSE_SOURCES)[number];

export interface Purpose {
  text: string;
  source: PurposeSource;
  model: string | null;
}

/** A class-like or function-like symbol found in one file. */
export interface SymbolFact {
  kind: 'class' | 'function' | 'method';
  /** class/struct/interface/protocol name; for methods, the owning class */
  className: string | null;
  /** function or method name; null for a class row */
  name: string | null;
  /** 'class' | 'struct' | 'interface' | 'protocol' | 'enum' | 'type' | 'extension' ... (free text from the parser) */
  flavor: string;
  signature: string;
  startLine: number;
  endLine: number;
  doc: string | null;
  code: string;
  /** sha1 of the FULL symbol text when `code` was truncated to a snippet, so edits past the snippet still change the hash */
  bodyHash?: string;
  /** For classes: property/field names. Feeds the ontology. */
  members: string[];
  /** Type names referenced by members, superclasses, protocols. Feeds ontology relations. */
  typeRefs: string[];
  /** Superclasses / conformances. */
  bases: string[];
}

export const CONDITION_EFFECTS = ['shown', 'hidden', 'disabled', 'enabled', 'required', 'readonly'] as const;
export type ConditionEffect = (typeof CONDITION_EFFECTS)[number];

/** One rule that controls a field: "disabled when !form.valid". 'always' means a literal (hidden={true}). */
export interface ConditionFact {
  effect: ConditionEffect;
  expression: string;
  dependsOn: string[];
  /** where the rule came from: 'jsx-and', 'ternary', 'prop', 'if', 'swift-modifier', 'html-attr', 'dom-script' ... */
  via: string;
}

export interface FieldFact {
  name: string;
  label: string | null;
  control: string;
  binding: string | null;
  line: number;
  /** DOM id, used to join script toggles to HTML fields */
  domId: string | null;
  conditions: ConditionFact[];
}

export const PLATFORMS = ['web', 'mobile', 'desktop', 'apple', 'extension'] as const;
export type Platform = (typeof PLATFORMS)[number];

export interface ScreenFact {
  name: string;
  /** 'page' | 'screen' | 'view' | 'dialog' | 'component' | 'document' */
  screenKind: string;
  platform: Platform;
  framework: string;
  route: string | null;
  startLine: number;
  fields: FieldFact[];
}

/** Script-side visibility toggles (el.disabled = x) keyed by DOM id; joined to HTML fields per repo. */
export interface DomToggle {
  domId: string;
  condition: ConditionFact;
}

export interface FileFacts {
  language: string;
  doc: string | null;
  symbols: SymbolFact[];
  screens: ScreenFact[];
  domToggles: DomToggle[];
  /** route path -> component name, e.g. from <Route path element> or Stack.Screen */
  routes: Array<{ route: string; component: string }>;
}

export const emptyFacts = (language: string): FileFacts => ({
  language,
  doc: null,
  symbols: [],
  screens: [],
  domToggles: [],
  routes: [],
});

/** Stable identity of an entry row. Same key across runs means "same thing", so purposes survive reindexing. */
export function entryKey(repoUri: string, kind: EntryKind, filePath: string | null, className: string | null, name: string | null): string {
  return [repoUri, kind, filePath ?? '', className ?? '', name ?? ''].join('|');
}
