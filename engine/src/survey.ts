// Walks a codebase the way an electrician walks a house: finds what is there, what feeds what,
// and what can be put on its own breaker.
import path from 'node:path';
import { createHash } from 'node:crypto';
import ts from 'typescript';
import { blobs, git } from './history.js';
import { isSource, ownerOf } from './scan.js';
import { knownHost, knownPackage, words, type Known } from './catalog.js';
import type { Blank, Config, Decl, FeatureFuse, FeatureKind, Ref } from './types.js';
import type { Plan } from './plan.js';

/** A breaker around a whole declaration. */
export interface Gate { id: string; as: 'section' | 'page' | 'entry' | 'outlet'; blank: Blank; counts: boolean }
/** A breaker around one expression: a handler as it is registered, a job, a call to fetch. */
export interface Door { at: number; end: number; id: string; as: 'door' | 'job' | 'line' }
/** Where a React file runs. It decides which kind of wrapper is safe there. */
export type Side = 'client' | 'server' | 'both';

export interface Survey {
  app: { name: string; files: number; lines: number; next: boolean };
  features: FeatureFuse[];
  gates: Map<string, Gate[]>;
  doors: Map<string, Door[]>;
  side(file: string): Side;
  config: Config;
}

interface Found { kind: FeatureKind; label: string; name: string; where: string; detail: string; roots: Set<string>; blank: Blank; route?: string; method?: string; locked?: string; circuit?: string }

const VERBS = new Set(['get', 'post', 'put', 'patch', 'delete', 'all']);
const METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);
const PLAIN_PARTS = /(^|\/)(ui|common|shared|primitives?|icons?|elements|layouts?|atoms|base|design-system|kit|editor\/nodes)\//i;
const PLAIN_NAMES = /(Icon|Icons|Provider|Layout|Wrapper|Context|Boundary|Skeleton|Button|Input|Field|Label|Spinner|Loader|Text|Heading|Title|Item|Row|Cell|Link|Logo|Avatar|Tooltip|Separator|Divider|Dialog|Modal|Drawer|Sheet|Popover|Popup|Dropdown|Menu|Toast|Toaster|Tabs?|Badge|Tag|Chip|Alert|Banner?Icon)$|^(App|Root|Main|Index)$/;
const LINES_WORTH_A_BREAKER = 25;            // in a big codebase; half that in a small one
const BIG = 200;
const HOPS_FROM_A_PAGE = 3;
const JOB_PLACES = /(^|[/.-])(jobs?|crons?|tasks?|workers?|schedul\w*)([/.-]|$)/i;

export function survey(p: Plan): Survey {
  const { head, scanner, tree, cache } = p;
  const repo = scanner.repo;
  const program = scanner.program;
  const checker = program.getTypeChecker();
  const rel = (s: ts.SourceFile): string => path.relative(repo, s.fileName).split(path.sep).join('/');
  const read = (f: string): string | undefined => { const id = tree.get(f); return id && blobs(repo, [id], cache).get(id); };
  const json = (f: string): Record<string, unknown> => { try { return JSON.parse(read(f) || '{}') as Record<string, unknown>; } catch { return {}; } };
  const config = json('fuseboard.json') as Config;
  const ignored = (config.ignore || []).map((g) => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\0').replace(/\*/g, '[^/]*').replace(/\0/g, '.*')));
  const skip = (f: string): boolean => ignored.some((re) => re.test(f));

  // Which folder is a package of its own, and which of those run on Next.js.
  const homes = [...tree.keys()].filter((f) => /(^|\/)package\.json$/.test(f)).map((f) => {
    const j = json(f) as { name?: string; dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
    return { dir: f.slice(0, -'package.json'.length), name: j.name, next: !!(j.dependencies?.['next'] || j.devDependencies?.['next']), routes: ['@react-router/dev', '@remix-run/dev'].some((n) => j.dependencies?.[n] || j.devDependencies?.[n]) };
  }).sort((a, b) => b.dir.length - a.dir.length);
  const home = (f: string) => homes.find((h) => f.startsWith(h.dir));

  const decls = new Map<string, Decl>();
  for (const f of head.values()) for (const d of f.decls.values()) { decls.set(d.key, d); for (const m of d.members?.values() || []) decls.set(m.key, m); }
  const owner = (n: ts.Node): string | null => ownerOf(checker.getSymbolAtLocation(n), checker, rel, (f) => tree.has(f) && isSource(f));
  const defaultOf = (file: string): string | null => {
    const f = head.get(file);
    return [...(f?.decls.values() || [])].find((d) => d.isDefault)?.key ?? f?.exports.find((e) => e.norm.startsWith('default '))?.target ?? null;
  };

  const found: Found[] = [];
  const doors = new Map<string, Door[]>();
  const pending: { file: string; at: number; end: number; as: Door['as']; of: Found }[] = [];
  const lazies = new Map<string, string>();                                  // a lazily loaded component -> the real one
  const paths = new Map<string, { path: string; method: string }[]>();       // declaration -> addresses in this app it calls
  const calls: { key: string | null; file: string; at: number; end: number; plain: boolean; who: Known; caught: boolean }[] = [];
  const add = (f: Omit<Found, 'roots'> & { roots: (string | null)[] }): Found => { const x = { ...f, roots: new Set(f.roots.filter((k): k is string => !!k)) }; found.push(x); return x; };

  // Pages and endpoints that Next.js finds by where the file sits.
  for (const [file, info] of head) {
    const h = home(file);
    if (h?.routes && !skip(file)) {
      const flat = file.slice(h.dir.length).match(/^(?:src\/)?app\/routes\/(.*)\.[jt]sx?$/)?.[1];
      if (flat === undefined) continue;
      const route = '/' + flat.split(/[/.]/).map((x) => x.replace(/\+$/, '')).filter((x) => x && !/^_|^(index|route)$/.test(x)).map((x) => x.replace(/^\$$/, '*').replace(/^\$/, ':').replace(/_$/, '')).join('/');
      const page = defaultOf(file);
      const what = page && [...info.decls.values()].find((d) => d.key === page);
      if (what && !/<Outlet\b/.test(what.text.slice(what.start, what.end))) add({ kind: 'page', label: route, name: pageName(route), where: file, detail: route, roots: [page, `${file}::loader`, `${file}::action`].filter((k) => k && decls.has(k)), blank: 'sign', route });
      else if (!what) for (const [fn, m] of [['loader', 'GET'], ['action', 'POST']] as const) if (info.decls.get(fn)?.kind === 'fn') add({ kind: 'endpoint', label: `${m} ${route}`, name: endpointName(m, route), where: file, detail: `${m} ${route}`, roots: [`${file}::${fn}`], blank: 'unavailable', route, method: m });
      continue;
    }
    if (!h?.next || skip(file)) continue;
    const at = file.slice(h.dir.length);
    const app = at.match(/^(?:src\/)?app\/(.*?)(page|route)\.[jt]sx?$/);
    const page = at.match(/^(?:src\/)?pages\/(?!_)(.*)\.[jt]sx?$/);
    if (app) {
      const route = '/' + (app[1] || '').split('/').filter((s) => s && !/^\(.*\)$|^@/.test(s)).join('/');
      if (app[2] === 'page') add({ kind: 'page', label: route, name: pageName(route), where: file, detail: route, roots: [defaultOf(file)], blank: 'sign', route });
      else for (const m of METHODS) if (info.decls.get(m)?.kind === 'fn') add({ kind: 'endpoint', label: `${m} ${route}`, name: endpointName(m, route), where: file, detail: `${m} ${route}`, roots: [`${file}::${m}`], blank: 'unavailable', route, method: m });
    } else if (page) {
      const route = '/' + (page[1] || '').replace(/(^|\/)index$/, '');
      const api = route.startsWith('/api');
      add({ kind: api ? 'endpoint' : 'page', label: route, name: api ? endpointName('ALL', route) : pageName(route), where: file, detail: route, roots: [defaultOf(file)], blank: api ? 'unavailable' : 'sign', route, ...(api && { method: 'ALL' }) });
    }
    if (info.directive === 'use server') for (const d of info.decls.values()) if (d.exported && d.kind === 'fn' && d.async) add({ kind: 'endpoint', label: d.name, name: words(d.name), where: file, detail: `${d.name}, a server action`, roots: [d.key], blank: 'error' });
  }

  // Everything that is wired up by a call: routes, jobs, and requests to other people's addresses.
  const enclosing = (n: ts.Node): string | null => {
    for (let c: ts.Node | undefined = n; c; c = c.parent) {
      if (ts.isClassElement(c) && c.name && ts.isClassDeclaration(c.parent) && ts.isSourceFile(c.parent.parent)) { const k = `${rel(c.getSourceFile())}::${c.parent.name?.text || 'default'}.${c.name.getText()}`; if (decls.has(k)) return k; }
      if (c.parent && ts.isSourceFile(c.parent)) {
        const file = rel(c.parent);
        const name = ts.isVariableStatement(c) ? c.declarationList.declarations[0]?.name.getText() : (c as Partial<ts.FunctionDeclaration>).name?.text;
        const key = `${file}::${name ?? 'default'}`;
        return decls.has(key) ? key : null;
      }
    }
    return null;
  };
  const callable = (n: ts.Expression): boolean => ts.isArrowFunction(n) || ts.isFunctionExpression(n) || decls.get(owner(n) ?? '')?.kind === 'fn' || checker.getTypeAtLocation(n).getCallSignatures().length > 0;
  const literal = (n: ts.Expression): string | null => {
    if (ts.isStringLiteralLike(n)) return n.text;
    const t = checker.getTypeAtLocation(n);
    return t.isStringLiteral() ? t.value : null;
  };
  /** The fixed beginning of an address, however it was put together. */
  const address = (n: ts.Expression, depth = 0): string | null => {
    if (depth > 4) return null;
    const whole = literal(n);
    if (whole !== null) return whole;
    if (ts.isTemplateExpression(n)) return n.head.text || (n.templateSpans[0] ? address(n.templateSpans[0].expression, depth + 1) : null);
    if (ts.isBinaryExpression(n)) return n.operatorToken.kind === ts.SyntaxKind.PlusToken ? address(n.left, depth + 1) : address(n.right, depth + 1) ?? address(n.left, depth + 1);
    if (ts.isNewExpression(n) && n.arguments?.[0]) return address(n.arguments[1] ?? n.arguments[0], depth + 1);
    if (ts.isPropertyAccessExpression(n) && /(^|\.)env$/.test(n.expression.getText())) return 'env:' + n.name.text;
    if (ts.isIdentifier(n)) {
      const d = checker.getSymbolAtLocation(n);
      const v = d && (d.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(d) : d).valueDeclaration;
      if (v && ts.isVariableDeclaration(v) && v.initializer) return address(v.initializer, depth + 1);
    }
    return null;
  };

  const visit = (n: ts.Node, file: string, sf: ts.SourceFile): void => {
    ts.forEachChild(n, (c) => visit(c, file, sf));
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer && ts.isCallExpression(n.initializer) && /\bimport\(/.test(n.initializer.getText())) lazy(n, n.initializer, file);
    if (ts.isJsxOpeningLikeElement(n) && /(^|\.)\w*Route$/.test(n.tagName.getText())) jsxRoute(n, file);
    if (ts.isObjectLiteralExpression(n)) objectRoute(n, file);
    if (!ts.isCallExpression(n) && !ts.isNewExpression(n)) return;
    const callee = n.expression;
    const args = n.arguments || [];
    const last = args.at(-1);
    const text = callee.getText();
    const verb = ts.isPropertyAccessExpression(callee) ? callee.name.text : '';

    if (VERBS.has(verb) && args.length > 1 && last && callable(last)) {
      const route = literal(args[0]!);
      const on = ts.isPropertyAccessExpression(callee) ? callee.expression.getText() : '';
      if (route && (route.startsWith('/') ? !/^(axios|http|client|api)$/i.test(on) : /router$/i.test(on) && /^[\w.:-]+$/.test(route))) {
        const m = verb === 'all' ? 'ALL' : verb.toUpperCase();
        const of = add({ kind: 'endpoint', label: `${m} ${route}`, name: endpointName(m, route), where: file, detail: `${m} ${route}`, roots: [owner(last), ...inside(last)], blank: 'unavailable', route, method: m });
        pending.push({ file, at: last.getStart(sf), end: last.end, as: 'door', of });
        return;
      }
    }
    const client = /\.[jt]sx$/.test(file) || head.get(file)?.directive === 'use client';
    const timer = text === 'setInterval' && !client && args[0] && callable(args[0]) && JOB_PLACES.test(file) && ![...head.get(file)!.imports.values()].some((i) => i.spec === 'react');
    const cron = (/(^|\.)(schedule|scheduleJob)$/.test(text) || text === 'CronJob' || /\bagenda\.define$/.test(text)) && args.length > 1;
    if (timer || cron) {
      const run = timer ? args[0]! : args.find((a, i) => i > 0 && callable(a));
      if (run) {
        const key = owner(run);
        const called = key?.split('::')[1] ?? (inside(run)[0]?.split('::')[1]) ?? path.posix.basename(file).replace(/\.\w+$/, '');
        const of = add({ kind: 'job', label: words(called), name: words(called), where: file, detail: timer ? 'runs on a timer' : `runs on a schedule${literal(args[0]!) ? ` (${literal(args[0]!)})` : ''}`, roots: [key, ...inside(run)], blank: 'skipped' });
        pending.push({ file, at: run.getStart(sf), end: run.end, as: 'job', of });
      }
      return;
    }
    if (ts.isNewExpression(n) && text === 'Worker' && args.length > 1 && knownPackage(head.get(file)?.imports.get('Worker')?.spec ?? '')) {
      const q = literal(args[0]!) ?? 'queue';
      add({ kind: 'job', label: words(q), name: `${words(q)} queue`, where: file, detail: 'works through a queue', roots: [owner(args[1]!), ...inside(args[1]!)], blank: 'skipped', locked: 'is a queue worker, and skipping its work would lose it. Pause the queue itself instead' });
      return;
    }
    const plain = text === 'fetch' && !owner(callee);
    if (plain || /^(axios(\.\w+)?|got(\.\w+)?|ky(\.\w+)?|ofetch|\$fetch)$/.test(text)) {
      const first = args[0] && ts.isObjectLiteralExpression(args[0]) ? args[0].properties.find((x): x is ts.PropertyAssignment => ts.isPropertyAssignment(x) && /^(url|baseURL)$/.test(x.name.getText()))?.initializer : args[0];
      const to = first && address(first);
      if (!to) return;
      const key = enclosing(n);
      if (to.startsWith('/')) { if (key) paths.set(key, [...(paths.get(key) || []), { path: to.replace(/[?#].*/, ''), method: methodOf(args[1], text) }]); return; }
      const who = to.startsWith('env:') ? { name: words(to.slice(4).replace(/^(NEXT_PUBLIC|VITE|REACT_APP)_/, '').replace(/^APP_(?=\w+_)/, '').replace(/_?(V\d+_?)?(GET|POST)?(BASE)?_?(API)?_?(URL|URI|HOST|ENDPOINT|ORIGIN)?$/, '').toLowerCase()) || 'Outside service', does: 'an outside service' } : knownHost(to.match(/^https?:\/\/([^/:?#]+)/)?.[1] ?? '');
      if (!who || (!to.startsWith('env:') && !/^https?:/.test(to))) return;
      calls.push({ key, file, at: callee.getStart(sf), end: callee.end, plain, who, caught: caught(n) });
    }
  };
  // Declarations of ours used inside a handler written on the spot.
  const inside = (n: ts.Node): string[] => {
    const out = new Set<string>();
    const go = (c: ts.Node): void => { if (ts.isTypeNode(c)) return; if (ts.isIdentifier(c)) { const k = owner(c); if (k && decls.has(k)) out.add(k); } ts.forEachChild(c, go); };
    if (ts.isArrowFunction(n) || ts.isFunctionExpression(n)) go(n.body);
    return [...out];
  };
  const lazy = (n: ts.VariableDeclaration, init: ts.Expression, file: string): void => {
    const text = init.getText();
    const lit = findImport(init);
    const to = lit && (program as unknown as { getResolvedModuleFromModuleSpecifier?(l: ts.StringLiteralLike): { resolvedModule?: ts.ResolvedModuleFull } | undefined }).getResolvedModuleFromModuleSpecifier?.(lit)?.resolvedModule?.resolvedFileName;
    const target = to && path.relative(repo, to).split(path.sep).join('/');
    if (!target) return;
    const named = text.match(/\.then\([^]*?\.(\w+)\b/)?.[1];
    const key = named && named !== 'default' ? `${target}::${named}` : defaultOf(target);
    if (key) lazies.set(`${file}::${n.name.getText()}`, key);
  };
  const shown = (e: ts.Expression | undefined): string | null => {
    if (!e) return null;
    if (ts.isJsxElement(e)) return owner(e.openingElement.tagName);
    if (ts.isJsxSelfClosingElement(e)) return owner(e.tagName);
    return ts.isIdentifier(e) ? owner(e) : null;
  };
  const screen = (route: string | null, key: string | null, file: string): void => {
    const real = key && (lazies.get(key) ?? key);
    if (route === null || !real || found.some((f) => f.kind === 'page' && f.roots.has(real))) return;
    if (decls.get(real)?.kind === 'component' && !/\bchildren\b|<Outlet\b/.test(slice(real))) add({ kind: 'page', label: route || '/', name: pageName(route, words(real.split('::')[1]!.replace(/(Page|Screen|Scene|View)$/, ''))), where: real.split('::')[0]!, detail: route, roots: [real], blank: 'sign', route: '/' + route.replace(/^\//, ''), circuit: undefined });
    void file;
  };
  const jsxRoute = (n: ts.JsxOpeningLikeElement, file: string): void => {
    const attr = (name: string): ts.Expression | undefined => { const a = n.attributes.properties.find((x): x is ts.JsxAttribute => ts.isJsxAttribute(x) && x.name.getText() === name)?.initializer; return a && ts.isJsxExpression(a) ? a.expression : a && ts.isStringLiteral(a) ? a : undefined; };
    const to = attr('path');
    later.push(() => screen(to ? address(to) : null, shown(attr('element') ?? attr('component') ?? attr('Component')), file));
  };
  const objectRoute = (n: ts.ObjectLiteralExpression, file: string): void => {
    const prop = (name: string): ts.Expression | undefined => n.properties.find((x): x is ts.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText() === name)?.initializer;
    const to = prop('path'), what = prop('element') ?? prop('Component') ?? prop('component');
    if (to && what) later.push(() => screen(address(to), shown(what), file));
  };
  const slice = (key: string): string => { const d = decls.get(key); return d ? d.text.slice(d.start, d.end) : ''; };
  const later: (() => void)[] = [];

  for (const file of head.keys()) {
    const sf = program.getSourceFile(path.join(repo, file));
    if (sf && !skip(file)) visit(sf, file, sf);
  }
  for (const f of later) f();

  // Who leans on which outside service. A client made once at the top of a file passes it on to whoever uses the client.
  const known = new Map<string, Known>();
  const outlets = new Map<string, Map<string, { counts: boolean; caught: boolean }>>(); // declaration -> service -> how
  const passes = new Map<string, Set<string>>();
  const lean = (key: string, who: Known, counts: boolean, caught: boolean): boolean => {
    known.set(who.name, who);
    const m = outlets.get(key) || new Map<string, { counts: boolean; caught: boolean }>();
    outlets.set(key, m);
    const was = m.get(who.name);
    if (was) { was.counts ||= counts; was.caught &&= caught; return false; }
    m.set(who.name, { counts, caught });
    return true;
  };
  const passOn = (key: string, who: string): boolean => { const s = passes.get(key) || new Set<string>(); passes.set(key, s); if (s.has(who)) return false; s.add(who); return true; };
  for (const c of calls) if (c.key) lean(c.key, c.who, !c.plain, c.caught); else known.set(c.who.name, c.who);
  for (let moved = true, round = 0; moved && round < 5; round++) {
    moved = false;
    for (const d of decls.values()) for (const r of d.refs) {
      const direct = !r.target && r.imp ? knownPackage(r.imp.spec) : null;
      const names = direct ? [direct.name] : r.target ? [...(passes.get(r.target) || [])] : [];
      if (direct) known.set(direct.name, direct);
      for (const name of names) {
        const factory = d.kind === 'fixed' || d.kind === 'value' || (d.kind === 'class' && !d.component) || (d.kind === 'fn' && !d.async && r.isNew);
        if (factory) { moved = passOn(d.key, name) || moved; continue; }
        if (d.kind === 'fn' || d.kind === 'component') moved = lean(d.key, known.get(name)!, true, r.guarded) || moved;
      }
    }
    for (const d of decls.values()) if (d.member && d.async) for (const name of passes.get(d.key.slice(0, d.key.lastIndexOf('.'))) || []) moved = lean(d.key, known.get(name)!, true, false) || moved;
  }

  // Follow the wires from every feature.
  const at = (key: string): string => lazies.get(key) ?? key;
  const links = (key: string): Found[] => (paths.get(key) || []).flatMap(({ path: to, method }) => found.filter((f) => f.kind === 'endpoint' && f.route && matches(f.route, to) && (f.method === 'ALL' || f.method === method)));
  const wires = (key: string): Ref[] => decls.get(key)?.refs || [];

  const serverFiles = new Set<string>(), clientFiles = new Set<string>();
  const uses = new Map<string, Set<string>>();
  for (const f of head.values()) uses.set(f.file, new Set([...f.decls.values()].flatMap((d) => [d, ...(d.members?.values() || [])]).flatMap((d) => d.refs).concat(f.effects.flatMap((e) => e.refs)).flatMap((r) => (r.target ? [at(r.target).split('::')[0]!] : [])).concat(f.exports.flatMap((e) => (e.target ? [e.target.split('::')[0]!] : [])))));
  const spread = (from: Iterable<string>, into: Set<string>, stop: (f: string) => boolean): void => { const q = [...from]; while (q.length) { const f = q.pop()!; if (into.has(f) || stop(f)) continue; into.add(f); q.push(...(uses.get(f) || [])); } };
  const isClient = (f: string): boolean => head.get(f)?.directive === 'use client';
  const nextApp = [...head.keys()].filter((f) => { const h = home(f); return !!h?.next && /^(src\/)?app\//.test(f.slice(h.dir.length)); });
  spread([...head.keys()].filter(isClient), clientFiles, () => false);
  spread(nextApp.filter((f) => /(^|\/)(page|layout|route|template|loading|not-found|default)\.[jt]sx?$/.test(f) || head.get(f)?.directive === 'use server'), serverFiles, isClient);
  const side = (f: string): Side => (serverFiles.has(f) ? (clientFiles.has(f) ? 'both' : 'server') : 'client');

  const reachOf = (roots: Iterable<string>): { keys: Map<string, number>; ends: Set<Found> } => {
    const keys = new Map<string, number>(), ends = new Set<Found>();
    let ring = [...roots].map(at);
    for (let hop = 0; ring.length; hop++) {
      const next: string[] = [];
      for (const k of ring) {
        if (keys.has(k)) continue;
        keys.set(k, hop);
        for (const e of links(k)) ends.add(e);
        for (const r of wires(k)) if (r.target) next.push(at(r.target));
        const d = decls.get(k);
        if (d?.kind === 'class' && d.component) for (const m of d.members?.values() || []) next.push(m.key);
      }
      ring = next;
    }
    return { keys, ends };
  };

  // Sections: parts of a page big enough to miss, that nothing else is wrapped inside.
  const pages = found.filter((f) => f.kind === 'page');
  const users = new Map<string, Set<string>>();
  for (const d of decls.values()) for (const r of d.refs) if (r.jsx && r.target) { const t = at(r.target); (users.get(t) || users.set(t, new Set()).get(t)!).add(d.file); }
  const roots = new Set(found.flatMap((f) => [...f.roots]));
  const hops = new Map<string, number>();
  const starts = pages.length ? pages.flatMap((f) => [...f.roots]) : [...decls.values()].filter((d) => (d.kind === 'component' || d.component) && !users.has(d.key)).map((d) => d.key);
  for (const [k, h] of reachOf(starts).keys) hops.set(k, h);
  const worth = head.size > BIG ? LINES_WORTH_A_BREAKER : LINES_WORTH_A_BREAKER / 2.5;
  for (const d of decls.values()) {
    if (d.kind !== 'component' || roots.has(d.key) || skip(d.file)) continue;
    const used = users.get(d.key);
    if (!used || used.size > 3 || PLAIN_PARTS.test(d.file) || PLAIN_NAMES.test(d.name) || !/^[A-Z][a-z]/.test(d.name)) continue;
    const text = slice(d.key);
    if (/\bchildren\b|\bforwardRef\b/.test(text) || (hops.get(d.key) ?? 99) > HOPS_FROM_A_PAGE) continue;
    const feeds = [...reachOf([d.key]).keys.keys()].some((k) => outlets.has(k)) || links(d.key).length > 0;
    if (text.split('\n').length < worth && !feeds) continue;
    add({ kind: 'section', label: words(d.name), name: words(d.name.replace(/(Section|Panel|Widget|Block|Component|Container)$/, '') || d.name), where: d.file, detail: `${d.name} in ${d.file}`, roots: [d.key], blank: 'hidden' });
  }

  // Outside services and data stores get one breaker each, however many places call them.
  const answer = (key: string): Blank => {
    const d = decls.get(key)!;
    const sf = program.getSourceFile(path.join(repo, d.file));
    if (!sf) return 'error';
    let node: ts.Node | undefined;
    const find = (n: ts.Node): void => { if (node || n.end < d.start || n.getStart(sf) > d.end) return; if (d.nameAt >= 0 ? ts.isIdentifier(n) && n.getStart(sf) === d.nameAt : ts.isFunctionLike(n) && n.getStart(sf) >= d.code) { node = n; return; } ts.forEachChild(n, find); };
    find(sf);
    const sig = node && checker.getTypeAtLocation(node).getCallSignatures()[0];
    if (!sig) return 'error';
    let t = sig.getReturnType();
    if (t.symbol?.name === 'Promise') t = checker.getTypeArguments(t as ts.TypeReference)[0] ?? t;
    const kinds = t.isUnion() ? t.types : [t];
    if (kinds.some((k) => k.flags & (ts.TypeFlags.Void | ts.TypeFlags.Undefined))) return 'nothing';
    if (kinds.some((k) => k.flags & ts.TypeFlags.Null)) return 'null';
    return kinds.every((k) => checker.isArrayType(k)) ? 'empty' : 'error';
  };
  const gates = new Map<string, Gate[]>();
  const answers = new Map<string, Blank>();
  for (const who of known.values()) {
    const keys = [...outlets].filter(([k, m]) => m.has(who.name) && !skip(decls.get(k)!.file)).map(([k]) => k);
    if (!keys.length) continue;
    const fns = keys.filter((k) => decls.get(k)!.kind === 'fn');
    const blanks = fns.map((k) => { const b = answers.get(k) ?? answer(k); answers.set(k, b); return b; });
    const blank: Blank = blanks.includes('error') || !fns.length ? 'error' : blanks[0]!;
    const wrappable = fns.length > 0 || calls.some((c) => c.who.name === who.name && c.plain);
    add({
      kind: who.store ? 'store' : 'supplier', label: who.name, name: who.name, where: decls.get(keys[0]!)!.file, detail: `${who.does === 'an outside service' ? '' : `${who.does}, `}called from ${count(keys.length, 'place')}`, roots: keys, blank,
      ...(who.store ? { locked: 'holds your data, so there is nothing to fall back on' } : !wrappable && { locked: 'is only used while the page draws, with no single place to switch it' }),
    });
  }

  // Now put names, circuits and consequences on it all.
  const ids = new Map<Found, string>();
  const taken = new Set<string>();
  for (const f of found) {
    const base = `${f.kind}-${slug(f.kind === 'endpoint' || f.kind === 'page' ? f.label.replace(/^\/$/, 'home') : f.name)}`;
    const id = taken.has(base) ? `${base}-${createHash('sha256').update(f.where + f.detail).digest('hex').slice(0, 4)}` : base;
    taken.add(id);
    ids.set(f, id);
  }
  const reach = new Map(found.map((f) => [f, reachOf(f.roots)]));
  const contains = (g: Found, f: Found): boolean => g !== f && (reach.get(g)!.ends.has(f) || [...f.roots].some((k) => reach.get(g)!.keys.has(at(k))) || [...reach.get(g)!.ends].some((e) => e !== f && [...f.roots].some((k) => reach.get(e)!.keys.has(at(k)))));
  const carriers = found.filter((f) => ['page', 'section', 'endpoint', 'job'].includes(f.kind));
  const touches = new Map(found.map((f) => [f, carriers.filter((g) => contains(g, f))]));

  // Would this fail today if that service went down? Only counts paths where nothing catches the error on the server.
  const falls = (f: Found, who: string): boolean => {
    if (f.kind !== 'endpoint' && f.kind !== 'job' && !(f.kind === 'page' && side(f.where) === 'server')) return false;
    const seen = new Set<string>();
    const q = [...f.roots];
    while (q.length) {
      const k = at(q.pop()!);
      if (seen.has(k)) continue;
      seen.add(k);
      if (isClient(k.split('::')[0]!)) continue;
      const how = outlets.get(k)?.get(who);
      if (how && !how.caught) return true;
      for (const r of wires(k)) if (r.target && !r.guarded && !r.nested) q.push(r.target);
    }
    return false;
  };

  const rules = (read('CODEOWNERS') ?? read('.github/CODEOWNERS') ?? read('docs/CODEOWNERS') ?? '').split('\n').map((l) => l.replace(/#.*/, '').trim().split(/\s+/)).filter((l) => l.length > 1);
  const ownerFor = (f: string): string | null => rules.findLast(([g]) => { const x = g!.replace(/^\//, ''); return g === '*' || f.startsWith(x.replace(/\*+$/, '')) || new RegExp('^' + x.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*+/g, '.*') + '$').test(f); })?.slice(1).join(' ') ?? null;
  const touched = new Map<string, string>();
  let when = '';
  for (const l of git(repo, ['log', '-n', '3000', '--format=%x00%cI', '--name-only']).split('\n')) { if (l.startsWith('\0')) when = l.slice(1); else if (l && !touched.has(l)) touched.set(l, when); }

  const circuitOf = (f: Found): string => {
    if (f.kind === 'supplier') return 'Outside services';
    if (f.kind === 'store') return 'Your data';
    if (f.kind === 'job') return 'Behind the scenes';
    if (f.route !== undefined) return words(segments(f.route)[0] ?? 'home');
    const on = new Set(touches.get(f)!.filter((g) => g.kind === 'page').map(circuitOf));
    const dir = f.where.match(/(?:^|\/)(?:features?|modules|domains?|scenes|screens)\/([^/]+)\//)?.[1];
    return dir ? words(dir) : on.size === 1 ? [...on][0]! : on.size ? 'On several pages' : 'Page parts';
  };

  // A circuit of one or two stray endpoints is clutter. Those share a rail.
  const circuits = new Map(found.map((f) => [f, circuitOf(f)]));
  for (const c of new Set(circuits.values())) {
    const on = found.filter((f) => circuits.get(f) === c);
    if (on.length < 3 && on.every((f) => f.kind === 'endpoint')) for (const f of on) circuits.set(f, 'Other endpoints');
  }

  const features = found.map((f): FeatureFuse => {
    const id = ids.get(f)!;
    const mine = reach.get(f)!;
    const locked = f.locked ?? ([...f.roots].length || pending.some((x) => x.of === f) ? unwrappable(f) : 'could not be traced to one piece of code');
    const kind = f.kind;
    for (const key of locked ? [] : f.roots) {
      const d = decls.get(key);
      if (!d) continue;
      const push = (g: Gate): void => { gates.set(key, [...(gates.get(key) || []), g]); };
      if (kind === 'section' || kind === 'page') { if (d.kind === 'component' && !(d.name === 'loader' || d.name === 'action')) push({ id, as: kind, blank: f.blank, counts: false }); }
      else if (kind === 'supplier' && d.kind === 'fn') push({ id, as: 'outlet', blank: answers.get(key)!, counts: outlets.get(key)!.get(f.name)!.counts });
      else if (kind === 'endpoint' && !pending.some((x) => x.of === f)) push(f.blank === 'error' ? { id, as: 'outlet', blank: 'error', counts: false } : { id, as: 'entry', blank: 'unavailable', counts: false });
    }
    return {
      type: 'feature', id, label: f.label, name: config.names?.[id] ?? f.name, kind, circuit: config.circuits?.[id] ?? circuits.get(f)!, where: f.where, detail: f.detail, blank: f.blank,
      off: OFF[f.blank], touches: touches.get(f)!.map((g) => ids.get(g)!),
      uses: found.filter((g) => (g.kind === 'supplier' || g.kind === 'store') && g !== f && ([...g.roots].some((k) => mine.keys.has(k)) || [...mine.ends].some((e) => [...g.roots].some((k) => reach.get(e)!.keys.has(k))))).map((g) => ids.get(g)!),
      takesDown: kind === 'supplier' || kind === 'store' ? carriers.filter((g) => falls(g, f.name)).map((g) => ids.get(g)!) : [],
      owner: ownerFor(f.where), changed: touched.get(f.where) ?? null, critical: !!config.critical?.includes(id), needs: [], why: {}, locked,
    };
  });
  function unwrappable(f: Found): string | null {
    if (f.kind === 'page' || f.kind === 'section') return [...f.roots].some((k) => decls.get(k)?.kind === 'component') ? null : 'is built in a way this can\'t wrap yet (a class, or a component made by another function)';
    return null;
  }
  for (const x of pending) doors.set(x.file, [...(doors.get(x.file) || []), { at: x.at, end: x.end, id: ids.get(x.of)!, as: x.as }]);
  for (const c of calls) { const f = found.find((x) => x.kind === 'supplier' && x.name === c.who.name); if (f && c.plain && !skip(c.file)) doors.set(c.file, [...(doors.get(c.file) || []), { at: c.at, end: c.end, id: ids.get(f)!, as: 'line' }]); }

  const top = homes.at(-1);
  return {
    app: { name: (top?.name || path.basename(repo)).replace(/^@([^/]+)\/(root|monorepo)$/, '$1'), files: head.size, lines: [...head.values()].reduce((n, f) => n + f.text.split('\n').length, 0), next: homes.some((h) => h.next) },
    features, gates, doors, side, config,
  };
}

function findImport(n: ts.Node): ts.StringLiteralLike | undefined {
  if (ts.isCallExpression(n) && n.expression.kind === ts.SyntaxKind.ImportKeyword && n.arguments[0] && ts.isStringLiteralLike(n.arguments[0])) return n.arguments[0];
  return ts.forEachChild(n, findImport);
}

const OFF: Record<Blank, string> = {
  hidden: 'It disappears from the page. Everything around it stays.',
  sign: 'Visitors to this page see a short note that it is closed for the moment.',
  unavailable: 'Anyone calling it gets a clear "switched off" answer straight away.',
  skipped: 'It sits out its runs until it is switched back on.',
  nothing: 'We stop calling them, and that step is skipped.',
  null: 'We stop calling them and carry on without their answer.',
  empty: 'We stop calling them and show an empty list in place of theirs.',
  error: 'We stop calling them. Whatever needs their answer fails at once, with no waiting.',
};

const count = (n: number, what: string): string => `${n} ${what}${n === 1 ? '' : 's'}`;
const slug = (s: string): string => s.toLowerCase().replace(/[^a-z\d]+/g, '-').replace(/^-|-$/g, '') || 'x';
const segments = (route: string): string[] => route.replace(/\([^/]*\)/g, '').split(/\/|(?<=^[\w-]+)\.(?=\w+$)/).filter((s) => s && !/^[[:*{]|^(api|v\d+|rest|trpc)$/.test(s));
const one = (s: string): string => s.replace(/ies$/, 'y').replace(/(ss|us|is)$/, '$1$1').replace(/s$/, '').replace(/(ss|us|is)$/, '$1');

function pageName(route: string, fallback?: string): string {
  const all = route.split('/').filter(Boolean);
  const named = segments(route);
  const last = named.at(-1);
  if (!last || (last.length < 3 && fallback)) return fallback && !/^(Home|Index|App)$/.test(fallback) ? `${fallback} page` : 'Home page';
  const w = words(last);
  return `${all.at(-1) !== last && /s$/.test(w) ? one(w) : w} page`;
}

function endpointName(method: string, route: string): string {
  const parts = segments(route);
  if (!route.startsWith('/') && parts.length > 1) return `${words(parts.at(-1)!)} ${words(parts.slice(0, -1).join(' ')).toLowerCase()}`;
  const last = words(parts.at(-1) ?? 'home').toLowerCase();
  const single = /[[:{]/.test(route.split('/').at(-1) ?? '');
  const verb = { GET: 'Read', POST: /s$/.test(last) ? 'New' : 'Send', PUT: 'Replace', PATCH: 'Change', DELETE: 'Delete', ALL: 'Handle' }[method] ?? method;
  return `${verb} ${single ? one(last) : last}`;
}

/** Does this address, as far as it is known, land on that route? */
function matches(route: string, to: string): boolean {
  const a = route.split('/').filter(Boolean), b = to.split('/').filter(Boolean);
  if (to.endsWith('/') ? b.length > a.length : b.length !== a.length) return false;
  return b.every((s, i) => /^[[:*{]/.test(a[i]!) || a[i] === s) && a.slice(b.length).every((s) => /^[[:*{]/.test(s));
}

function methodOf(options: ts.Expression | undefined, callee: string): string {
  const verb = callee.split('.')[1]?.toUpperCase();
  if (verb && METHODS.has(verb)) return verb;
  if (!options || !ts.isObjectLiteralExpression(options)) return 'GET';
  const m = options.properties.find((x): x is ts.PropertyAssignment => ts.isPropertyAssignment(x) && x.name.getText() === 'method')?.initializer;
  return m && ts.isStringLiteralLike(m) ? m.text.toUpperCase() : 'GET';
}

function caught(n: ts.Node): boolean {
  for (let c = n, p = n.parent; p && !ts.isSourceFile(p); c = p, p = p.parent) {
    if (ts.isTryStatement(p) && p.tryBlock === c && p.catchClause) return true;
    if (ts.isPropertyAccessExpression(p) && p.expression === c && p.name.text === 'catch') return true;
  }
  return false;
}
