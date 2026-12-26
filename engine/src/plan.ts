// Decides, for every merge, whether it can be switched off on its own, what goes off with it, and why not if it can't.
import { merges, tree, blobs } from './history.js';
import { Scanner, isCode, isSource, isTest } from './scan.js';
import type { Decl, FileInfo, Kind, Merge, MergeFuse, Options, Ref, Snapshot, Tree, Version } from './types.js';

const IGNORE = /\.(?:md|mdx|txt|snap|d\.ts|map)$|^(?:docs|\.github|\.vscode|\.husky|\.changeset)\/|(?:^|\/)(?:LICENSE|CODEOWNERS|\.git\w+|\.editorconfig|\.prettier\w*|\.eslint\S*|eslint\.config\.\S+|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?)$/i;

export interface Plan {
  base: string;
  list: Merge[];
  fuses: MergeFuse[];
  head: Snapshot;
  /** Every declaration that still has more than one version in play. */
  live: Map<string, Version[]>;
  tree: Tree;
  cache: Map<string, string>;
  scanner: Scanner;
  /** What a file of the last commit says. */
  read(file: string): string | undefined;
  idOf(by: number): string;
  kindOf(key: string): Kind | undefined;
}

export function plan(repo: string, opts: Options = {}): Plan {
  const { base, list } = merges(repo, opts);
  const cache = new Map<string, string>();
  const trees = [tree(repo, base), ...list.map((m) => tree(repo, m.sha))];
  const wanted = new Set<string>();
  for (const t of trees) for (const [p, id] of t) if (isSource(p) || /(^|\/)(package|[jt]sconfig(\.base)?)\.json$/.test(p)) wanted.add(id);
  blobs(repo, wanted, cache);

  const scanner = new Scanner(repo, cache);
  const n = list.length;
  const full = (t: Tree): Snapshot => scanner.scan(t, [...t.keys()].filter(isSource));
  const snaps = [full(trees[0]!)];
  const locks: string[][] = list.map(() => []);
  const deps: Map<number, string>[] = list.map(() => new Map());
  const versions = new Map<string, Version[]>(); // "file::name" -> [{ by, d }], by 0 meaning "before any of these merges"
  const get = (key: string): Version[] => versions.get(key) || [];
  const lock = (i: number, why: string): void => { const l = locks[i - 1]; if (l && !l.includes(why)) l.push(why); };
  const dep = (i: number, h: number, why: string): void => { if (h > 0 && h < i && !deps[i - 1]!.has(h)) deps[i - 1]!.set(h, why); };

  const first = (d: Decl): void => { for (const m of d.members?.values() || []) if (!versions.has(m.key)) versions.set(m.key, [{ by: 0, d: m }]); };
  for (const f of snaps[0]!.values()) for (const d of f.decls.values()) { versions.set(d.key, [{ by: 0, d }]); first(d); }

  for (let i = 1; i <= n; i++) {
    const was = trees[i - 1]!, now = trees[i]!, before = snaps[i - 1]!;
    const changed = [...new Set([...was.keys(), ...now.keys()])].filter((p) => was.get(p) !== now.get(p));
    for (const p of changed) {
      if (isSource(p) || isTest(p) || IGNORE.test(p)) continue;
      if (/(^|\/)package\.json$/.test(p)) packages(cache.get(was.get(p) ?? ''), cache.get(now.get(p) ?? ''), (why) => lock(i, why));
      else if (/\.json$/.test(p) && onlyAdds(repo, was.get(p), now.get(p), cache)) continue;
      else lock(i, isCode(p) ? `changes ${p}, which is build configuration` : `changes ${p}, which is not JavaScript or TypeScript`);
    }
    const src = changed.filter(isSource);
    const next: Snapshot = new Map(before);
    const fresh = i === n ? full(now) : scanner.scan(now, src.filter((p) => now.has(p)));
    for (const p of src) if (!now.has(p)) next.delete(p);
    for (const [p, info] of fresh) next.set(p, info);
    snaps.push(next);
    for (const p of src) compare(before.get(p), next.get(p), i);
  }
  const head = snaps[n]!;

  // A class stays one class. Its methods are swapped one at a time, so instances and instanceof keep working.
  function classes(x: Decl, y: Decl, i: number): void {
    const xs = x.shell!, ys = y.shell!, xm = x.members!, ym = y.members!;
    const has = (all: { norm: string }[], m: { norm: string }): boolean => all.some((o) => o.norm === m.norm);
    if (xs.some((m) => !has(ys, m)) || ys.some((m) => !m.harmless && !has(xs, m))) lock(i, `changes how ${y.name} is put together (${y.file}:${y.line})`);
    for (const name of new Set([...xm.keys(), ...ym.keys()])) {
      const p = xm.get(name) || null, q = ym.get(name) || null;
      if (p?.norm === q?.norm) continue;
      const m = (q || p)!;
      if (p && q && p.form !== q.form) lock(i, `turns ${m.name} from a ${p.form} into a ${q.form}`);
      if ((!p || !q) && (y.promises || /^(shouldComponentUpdate|getSnapshotBeforeUpdate|componentDidCatch|toString|toJSON|valueOf|then)$|^getDerivedState/.test(name))) lock(i, `${p ? 'removes' : 'adds'} ${m.name}, and other code may check whether that exists`);
      if (!versions.has(m.key)) versions.set(m.key, [{ by: 0, d: null }]);
      get(m.key).push({ by: i, d: q });
    }
  }

  function compare(a: FileInfo | undefined, b: FileInfo | undefined, i: number): void {
    const file = (a || b)?.file;
    if (!file) return;
    const ea = a?.effects || [], eb = b?.effects || [];
    if (ea.length !== eb.length || ea.some((e, k) => e.norm !== eb[k]?.norm)) {
      const at = eb.find((e) => !ea.some((x) => x.norm === e.norm)) || ea.find((e) => !eb.some((x) => x.norm === e.norm));
      lock(i, `changes code that runs once at start-up (${file}${at ? ':' + at.line : ''})`);
    }
    for (const e of a?.exports || []) if (!b?.exports.some((x) => x.norm === e.norm)) lock(i, `changes what ${file} re-exports`);
    for (const name of new Set([...(a?.decls.keys() || []), ...(b?.decls.keys() || [])])) {
      const x = a?.decls.get(name) || null, y = b?.decls.get(name) || null;
      if (x?.norm === y?.norm && x?.exported === y?.exported) continue;
      const key = file + '::' + name;
      if (!x && y?.kind === 'fixed' && y.harmless) { versions.set(key, [{ by: 0, d: y }]); continue; }
      const odd = [x, y].find((d) => d?.kind === 'fixed');
      if (odd) lock(i, `changes ${name}, which ${odd.reason} (${file}:${odd.line})`);
      else if (x && y && x.kind !== y.kind) lock(i, `turns ${name} into a different kind of thing (${file}:${y.line})`);
      if (x?.kind === 'class' && y?.kind === 'class') { classes(x, y, i); continue; }
      if (y?.kind === 'class') first(y);
      if (x?.kind === 'class' && [...x.members!.values()].some((m) => get(m.key).length > 1)) lock(i, `removes ${name}, which another recent merge changed`);
      if (!versions.has(key)) versions.set(key, [{ by: 0, d: null }]);
      get(key).push({ by: i, d: y });
    }
  }

  const kindOf = (key: string): Kind | undefined => get(key).findLast((v) => v.d)?.d?.kind;
  const nameOf = (key: string): string => key.split('::')[1] ?? key;
  const lockAll = (key: string, why: string): void => get(key).forEach((v) => lock(v.by, why));
  const shapes = new Map<Decl, string>();
  const shapeOf = (d: Decl): string => { let s = shapes.get(d); if (s === undefined) shapes.set(d, s = d.shape()); return s; };

  // Who builds on whom.
  for (const [key, vs] of versions) {
    vs.forEach((v, k) => {
      if (!v.by) return;
      for (const h of vs.slice(0, k)) dep(v.by, h.by, `edits ${nameOf(key)}, which it had already changed`);
      const cls = v.d?.member && key.slice(0, key.lastIndexOf('.'));
      if (cls) for (const h of get(cls)) dep(v.by, h.by, `edits ${nameOf(cls)}, which it added`);
      for (const r of v.d?.refs || []) {
        const target = r.target;
        if (!target || target === key) continue;
        const ts = get(target);
        ts.forEach((t, j) => {
          if (!t.by || t.by >= v.by) return;
          const prev = ts[j - 1]?.d;
          if (!prev) dep(v.by, t.by, `uses ${nameOf(target)}, which it added`);
          else if (t.d && shapeOf(prev) !== shapeOf(t.d)) dep(v.by, t.by, `uses ${nameOf(target)}, whose shape it changed`);
        });
      }
    });
  }

  // Anything read or called while the program starts is settled before a switch could matter.
  const startCalls = new Set<string>();
  const atStart = (refs: Ref[], by: number, until: number, where: string): void => {
    for (const r of refs) {
      if (r.nested || !r.target) continue;
      const kind = kindOf(r.target);
      if (kind === 'fn' || kind === 'class') { if (r.called) startCalls.add(r.target); continue; }
      if (kind !== 'value') continue;
      for (const t of get(r.target)) {
        if (t.by > by && t.by < until) lock(t.by, `changes ${nameOf(r.target)}, which is read once at start-up (${where})`);
        else if (t.by && t.by < by) dep(by, t.by, `reads ${nameOf(r.target)}, which it changed`);
      }
    }
  };
  for (const f of head.values()) for (const e of f.effects) atStart(e.refs, 0, Infinity, `${f.file}:${e.line}`);
  for (const vs of versions.values()) vs.forEach((v, k) => {
    if (v.d && v.d.kind !== 'fn' && !(v.d.kind === 'component' && v.d.form === 'function')) atStart(v.d.refs, v.by, vs[k + 1]?.by ?? Infinity, `${v.d.file}:${v.d.line}`);
  });
  const queue = [...startCalls];
  while (queue.length) {
    const key = queue.pop()!;
    lockAll(key, `changes ${nameOf(key)}, which is called at start-up`);
    for (const v of get(key)) for (const r of v.d?.refs || []) {
      if (!r.target || (kindOf(key) === 'class' ? !r.building : r.nested)) continue;
      const kind = kindOf(r.target);
      if (kind === 'value') lockAll(r.target, `changes ${nameOf(r.target)}, which is read at start-up`);
      if ((kind === 'fn' || kind === 'class') && r.called && !startCalls.has(r.target)) { startCalls.add(r.target); queue.push(r.target); }
    }
  }

  // Uses this cannot reroute yet. Better a switch that says no than one that half works.
  const imported = new Set<string>();
  const everyRef = function* (): Generator<[string, Ref]> {
    for (const vs of versions.values()) for (const v of vs) for (const r of v.d?.refs || []) yield [v.d!.file, r];
    for (const f of head.values()) for (const e of f.effects) for (const r of e.refs) yield [f.file, r];
  };
  for (const [file, r] of everyRef()) {
    if (!r.target || get(r.target).length < 2) continue;
    const kind = kindOf(r.target), name = nameOf(r.target);
    if (!r.target.startsWith(file + '::')) imported.add(r.target);
    if (kind === 'value' && (r.viaNamespace || r.jsx || r.written)) lockAll(r.target, `changes ${name}, which is used in a way this can't reroute (${file})`);
    if (kind === 'fn' && r.isNew) lockAll(r.target, `changes ${name}, which is called with new`);
  }
  for (const f of head.values()) for (const e of f.exports) if (e.target && kindOf(e.target) === 'value') lockAll(e.target, `changes ${nameOf(e.target)}, which is re-exported`);
  for (const [key, vs] of versions) {
    if (vs.filter((v) => v.d).length > 1 && kindOf(key) === 'value' && vs.some((v) => v.d?.exported) && !imported.has(key)) lockAll(key, `changes ${nameOf(key)}, which is exported but read by nothing in this repo`);
  }

  for (let moved = true; moved;) {
    moved = false;
    list.forEach((m, k) => {
      if (!locks[k]!.length) return;
      for (const h of deps[k]!.keys()) if (!locks[h - 1]!.length) { lock(h, `${m.label} builds on it, and that one can't be switched`); moved = true; }
    });
  }

  const isLocked = (by: number): boolean => by > 0 && locks[by - 1]!.length > 0;
  const live = new Map<string, Version[]>();
  for (const [key, vs] of versions) {
    const floor = vs.findLastIndex((v) => !v.by || isLocked(v.by));
    live.set(key, vs.slice(floor));
  }

  const idOf = (by: number): string => list[by - 1]!.id;
  const fuses = list.map((m, k): MergeFuse => {
    const all = new Map<number, string>();
    const walk = (i: number, why?: string): void => { for (const [h, w] of deps[i - 1]!) if (!isLocked(h) && !all.has(h)) { all.set(h, why || w); walk(h, why || w); } };
    if (!locks[k]!.length) walk(k + 1);
    const names = [...versions].filter(([, vs]) => vs.some((v) => v.by === k + 1)).map(([key]) => nameOf(key));
    return {
      type: 'merge', id: m.id, label: m.label, name: m.title, author: m.author, date: new Date(m.time).toISOString(), sha: m.sha,
      needs: [...all.keys()].map(idOf), why: Object.fromEntries([...all].map(([h, w]) => [idOf(h), w])),
      locked: locks[k]![0] ?? null, reasons: locks[k]!, changes: names,
    };
  });
  const read = (file: string): string | undefined => { const id = trees[n]!.get(file); return id === undefined ? undefined : blobs(repo, [id], cache).get(id); };
  return { base, list, fuses, head, live, tree: trees[n]!, cache, scanner, read, idOf, kindOf };
}

function packages(a: string | undefined, b: string | undefined, say: (why: string) => void): void {
  const read = (t: string | undefined): Record<string, unknown> & { dependencies?: Record<string, string> } => { try { return JSON.parse(t || '{}'); } catch { return {}; } };
  const x = read(a), y = read(b);
  // These decide what gets loaded, so an old version of the code can't be trusted to work with the new ones.
  for (const field of ['type', 'main', 'module', 'browser', 'exports', 'imports', 'sideEffects', 'overrides', 'resolutions', 'pnpm']) {
    if (a && b && JSON.stringify(x[field]) !== JSON.stringify(y[field])) say(`changes "${field}" in package.json`);
  }
  for (const [name, v] of Object.entries(x.dependencies || {})) {
    const w = y.dependencies?.[name];
    if (w !== v) say(w ? `moves ${name} from ${v} to ${w}` : `removes the package ${name}`);
  }
}

// New keys in a JSON file (a translation, say) are invisible to code that never asks for them.
function onlyAdds(repo: string, a: string | undefined, b: string | undefined, cache: Map<string, string>): boolean {
  if (!a || !b) return !a;
  blobs(repo, [a, b], cache);
  const isMap = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);
  const covers = (x: unknown, y: unknown): boolean => (isMap(x) && isMap(y) ? Object.keys(x).every((k) => k in y && covers(x[k], y[k])) : JSON.stringify(x) === JSON.stringify(y));
  try { return covers(JSON.parse(cache.get(a)!), JSON.parse(cache.get(b)!)); } catch { return false; }
}
