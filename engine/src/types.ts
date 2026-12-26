/** One use of a name inside a declaration. Offsets are into the file the declaration came from. */
export interface Ref {
  at: number;
  end: number;
  name: string;
  /** "file::name" of the declaration of ours it points at, if any. */
  target: string | null;
  shorthand: boolean;
  /** Inside a function that is stored rather than run on the spot. */
  nested: boolean;
  called: boolean;
  building: boolean;
  isNew: boolean;
  viaNamespace: boolean;
  written: boolean;
  jsx: boolean;
  /** A failure here is caught by the code around it. */
  guarded: boolean;
  imp: Binding | null;
}

export interface Binding { local: string; spec: string; what: string; from: string }

/** What can be done with a declaration when two versions of it have to live side by side. */
export type Kind = 'fn' | 'component' | 'value' | 'class' | 'fixed';

export interface Decl {
  key: string;
  file: string;
  name: string;
  kind: Kind;
  form: string;
  text: string;
  line: number;
  start: number;
  end: number;
  /** Where the declaration begins once `export default` is past. */
  code: number;
  nameAt: number;
  nameEnd: number;
  norm: string;
  refs: Ref[];
  /** Where it calls the built-in fetch. */
  fetches: { at: number; end: number }[];
  async: boolean;
  /** 'use server' or 'use cache' written inside the function itself. */
  directive?: string;
  shape: () => string;
  /** The signature word for word, where it says more than its types can be asked for later (generics, `x is Y`). */
  header?: string;
  reason?: string;
  harmless?: boolean;
  exported?: boolean;
  isDefault?: boolean;
  hooks?: boolean;
  // Parts of a class.
  member?: boolean;
  short?: string;
  cls?: string;
  // Classes themselves.
  component?: boolean;
  members?: Map<string, Decl>;
  shell?: { norm: string; harmless?: boolean }[];
  open?: number;
  super?: boolean;
  promises?: boolean;
}

export interface Effect { norm: string; refs: Ref[]; line: number; start: number; end: number }
export interface Reexport { norm: string; target: string | null; line: number }

export interface FileInfo {
  file: string;
  text: string;
  decls: Map<string, Decl>;
  effects: Effect[];
  exports: Reexport[];
  imports: Map<string, Binding>;
  top: Set<string>;
  /** 'use client', 'use server' and friends. */
  directive: string | null;
  directives: number;
}

export type Tree = Map<string, string>;
export type Snapshot = Map<string, FileInfo>;

export interface Merge { sha: string; parent: string | null; time: number; author: string; id: string; label: string; title: string }

export interface Version { by: number; d: Decl | null }

/** A recent merge, as the board shows it. */
export interface MergeFuse {
  type: 'merge';
  id: string;
  label: string;
  name: string;
  author: string;
  date: string;
  sha: string;
  needs: string[];
  why: Record<string, string>;
  locked: string | null;
  reasons: string[];
  changes: string[];
}

export type FeatureKind = 'page' | 'section' | 'endpoint' | 'job' | 'supplier' | 'store';

/** What a caller gets when the thing behind a breaker is off. */
export type Blank = 'hidden' | 'sign' | 'unavailable' | 'skipped' | 'nothing' | 'null' | 'empty' | 'error';

/** A part of the product, as the board shows it. */
export interface FeatureFuse {
  type: 'feature';
  id: string;
  label: string;
  name: string;
  kind: FeatureKind;
  circuit: string;
  where: string;
  detail: string;
  blank: Blank;
  /** One plain sentence: what a customer or a caller sees when it is off. */
  off: string;
  /** Other features that contain it or call it, so feel it when it goes. */
  touches: string[];
  /** Outside services and stores it leans on. */
  uses: string[];
  /** Features that fail outright today if this one fails, because nothing catches it. */
  takesDown: string[];
  owner: string | null;
  changed: string | null;
  critical: boolean;
  needs: string[];
  why: Record<string, string>;
  locked: string | null;
}

export type Fuse = MergeFuse | FeatureFuse;

export interface Options { last?: number; days?: number; keep?: string[]; features?: boolean; merges?: boolean }
export interface Config {
  /** Better names for the board, by breaker id. */
  names?: Record<string, string>;
  circuits?: Record<string, string>;
  critical?: string[];
  ignore?: string[];
  /** Milliseconds an outside service may take before it counts as down. */
  timeouts?: Record<string, number>;
}
