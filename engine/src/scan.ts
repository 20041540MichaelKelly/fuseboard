// Breaks one commit's source into top-level declarations, and works out what each one uses.
import ts from 'typescript';
import path from 'node:path';
import type { Binding, Decl, FileInfo, Kind, Ref, Snapshot, Tree } from './types.js';

const CODE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const TEST = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|tests?|e2e|fixtures|scripts|bench|benchmarks?|examples?|playground)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/;
export const isCode = (p: string): boolean => CODE.test(p) && !/\.d\.[cm]?ts$/.test(p) && !/(?:^|\/)node_modules\//.test(p);
export const isTest = (p: string): boolean => TEST.test(p);
export const isSource = (p: string): boolean => isCode(p) && !isTest(p) && !/(?:^|\/)[\w.-]+\.config\.[cm]?[jt]s$/.test(p);

const printer = ts.createPrinter({ removeComments: true });

interface Homes { packages: { name: string; dir: string; main: string[] }[]; paths: { dir: string; base: string; paths: Record<string, string[]> }[] }

function withExtension(at: string, tree: Tree): string | null {
  const p = path.posix.normalize(at), stem = p.replace(/\.[cm]?js(x?)$/, '');
  const ext = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cts', '.cjs'];
  return [p, ...ext.flatMap((e) => [p + e, stem + e]), ...ext.map((e) => `${p}/index${e}`)].find((f) => isCode(f) && tree.has(f)) ?? null;
}

/** Shares parsed files between commits, so twenty commits do not cost twenty parses. */
export class Scanner {
  readonly repo: string;
  /** The program behind the most recent scan, for callers that need its types. */
  program!: ts.Program;
  private readonly parsed = new Map<string, ts.SourceFile | undefined>();
  private readonly disk = ts.createCompilerHost({});
  private readonly exists = new Map<string, boolean>();
  private readonly found = new Map<string, { hit: ts.ResolvedModuleFull | undefined; tree: Tree }>();
  private react: boolean | undefined;

  constructor(repo: string, private readonly blobs: Map<string, string>) {
    this.repo = path.resolve(repo);
  }

  private options(tree: Tree): ts.CompilerOptions {
    let user: ts.CompilerOptions = {};
    const id = tree.get('tsconfig.json');
    if (id && this.blobs.has(id)) {
      const cfg = ts.parseConfigFileTextToJson('tsconfig.json', this.blobs.get(id)!).config || {};
      const { baseUrl, paths, jsx, jsxImportSource, types } = cfg.compilerOptions || {};
      user = ts.convertCompilerOptionsFromJson({ baseUrl, paths, jsx, jsxImportSource, types }, this.repo).options;
    }
    return {
      jsx: ts.JsxEmit.Preserve, ...user, allowJs: true, checkJs: false, noEmit: true, skipLibCheck: true, strict: true,
      target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
      allowImportingTsExtensions: true, resolveJsonModule: true,
    };
  }

  private load(tree: Tree): ts.Program {
    const options = this.options(tree);
    const inside = (f: string): string | null => { const r = path.relative(this.repo, f).split(path.sep).join('/'); return r.startsWith('..') || /(^|\/)node_modules\//.test(r) ? null : r; };
    const text = (f: string): string | undefined => { const r = inside(f); return r === null ? ts.sys.readFile(f) : this.blobs.get(tree.get(r) ?? ''); };
    const still = (f: string): boolean => { const r = inside(f); return r === null || tree.has(r); };
    const host: ts.CompilerHost = {
      ...this.disk,
      getCurrentDirectory: () => this.repo,
      getDefaultLibFileName: (o: ts.CompilerOptions) => ts.getDefaultLibFilePath(o),
      fileExists: (f: string) => { const r = inside(f); if (r !== null) return tree.has(r); let e = this.exists.get(f); if (e === undefined) this.exists.set(f, e = ts.sys.fileExists(f)); return e; },
      readFile: text,
      directoryExists: () => true,
      getDirectories: () => [],
      realpath: (f: string) => f,
      getSourceFile: (f: string, version: ts.ScriptTarget | ts.CreateSourceFileOptions) => {
        const r = inside(f);
        const key = f + '\0' + (r === null ? '' : tree.get(r));
        if (!this.parsed.has(key)) {
          const body = text(f);
          this.parsed.set(key, body === undefined ? undefined : ts.createSourceFile(f, body, version, true));
        }
        return this.parsed.get(key);
      },
    };
    host.resolveModuleNameLiterals = (names, from, _redirect, opts) => {
      const dir = path.dirname(from);
      return names.map((n) => {
        const key = dir + '\0' + n.text;
        const was = this.found.get(key);
        // An answer from an earlier commit still stands while the file it named is there.
        if (was && (was.tree === tree || (was.hit && still(was.hit.resolvedFileName)))) return { resolvedModule: was.hit };
        const hit = this.find(n.text, from, tree, opts, host);
        this.found.set(key, { hit, tree });
        return { resolvedModule: hit };
      });
    };
    const roots = [...tree.keys()].filter(isSource).map((f) => path.join(this.repo, f));
    return ts.createProgram({ rootNames: roots, options, host });
  }

  /** Finds the file an import means, the way each package in a repo of many packages has it set up. */
  private find(spec: string, from: string, tree: Tree, base: ts.CompilerOptions, host: ts.ModuleResolutionHost): ts.ResolvedModuleFull | undefined {
    const own = this.homes(tree);
    if (!spec.startsWith('.')) {
      const pack = own.packages.find((p) => spec === p.name || spec.startsWith(p.name + '/'));
      if (pack) {
        const sub = spec.slice(pack.name.length + 1);
        const tries = sub ? [pack.dir + sub, `${pack.dir}src/${sub}`] : [...pack.main.map((m) => pack.dir + m.replace(/^\.\//, '')), `${pack.dir}src/index`, `${pack.dir}index`];
        for (const t of tries) { const hit = withExtension(t, tree); if (hit) return { resolvedFileName: path.join(this.repo, hit), extension: path.extname(hit), isExternalLibraryImport: false }; }
      }
    }
    const dir = path.relative(this.repo, path.dirname(from)).split(path.sep).join('/');
    const paths = own.paths.find((p) => (dir + '/').startsWith(p.dir) || p.dir === '');
    const opts = paths ? { ...base, baseUrl: path.join(this.repo, paths.base), paths: paths.paths } : base;
    return ts.resolveModuleName(spec, from, opts, host).resolvedModule;
  }

  private readonly homeMemo = new Map<string, Homes>();
  private readonly homeOf = new WeakMap<Tree, Homes>();
  private homes(tree: Tree): Homes {
    let h = this.homeOf.get(tree);
    if (!h) this.homeOf.set(tree, h = this.settle(tree));
    return h;
  }

  private settle(tree: Tree): Homes {
    const files = [...tree].filter(([f]) => /(^|\/)(package|[jt]sconfig(\.base)?)\.json$/.test(f));
    const key = files.map(([f, id]) => f + id).join();
    const memo = this.homeMemo.get(key);
    if (memo) return memo;
    const parse = (f: string): Record<string, unknown> => (ts.parseConfigFileTextToJson(f, this.blobs.get(tree.get(f) ?? '') ?? '{}').config ?? {}) as Record<string, unknown>;
    const alias = (f: string, depth = 0): { base: string; paths: Record<string, string[]> } | null => {
      if (depth > 4 || !tree.has(f)) return null;
      const cfg = parse(f) as { extends?: string | string[]; compilerOptions?: { paths?: Record<string, string[]>; baseUrl?: string } };
      const dir = path.posix.dirname(f);
      if (cfg.compilerOptions?.paths) return { base: path.posix.join(dir, cfg.compilerOptions.baseUrl ?? '.'), paths: cfg.compilerOptions.paths };
      for (const e of [cfg.extends ?? []].flat()) if (e.startsWith('.')) { const up = alias(path.posix.join(dir, e.endsWith('.json') ? e : e + '.json'), depth + 1); if (up) return up; }
      return null;
    };
    const longest = (a: { dir: string }, b: { dir: string }): number => b.dir.length - a.dir.length;
    const homes: Homes = {
      packages: files.filter(([f]) => f.endsWith('package.json')).flatMap(([f]) => { const j = parse(f) as { name?: string; main?: string; module?: string; types?: string }; return j.name ? [{ name: j.name, dir: f.slice(0, -'package.json'.length), main: [j.types, j.module, j.main].filter((x): x is string => !!x) }] : []; }).sort((a, b) => b.name.length - a.name.length),
      paths: files.filter(([f]) => /(^|\/)[jt]sconfig\.json$/.test(f)).flatMap(([f]) => { const a = alias(f); return a ? [{ dir: f.replace(/[jt]sconfig\.json$/, ''), ...a }] : []; }).sort(longest),
    };
    this.homeMemo.set(key, homes);
    return homes;
  }

  /** Scans the given files of one commit. */
  scan(tree: Tree, files: string[]): Snapshot {
    const program = this.program = this.load(tree);
    const checker = program.getTypeChecker();
    const out: Snapshot = new Map();
    for (const f of files) {
      const sf = program.getSourceFile(path.join(this.repo, f));
      if (sf) out.set(f, this.file(f, sf, checker, tree));
    }
    return out;
  }

  private file(file: string, sf: ts.SourceFile, checker: ts.TypeChecker, tree: Tree): FileInfo {
    const rel = (s: ts.SourceFile): string => path.relative(this.repo, s.fileName).split(path.sep).join('/');
    const text = sf.text;
    // JSX only means React where React is installed; other libraries draw with plain functions.
    this.react ??= [...tree].some(([p, id]) => /(^|\/)package\.json$/.test(p) && /"react"\s*:/.test(this.blobs.get(id) || ''));
    const jsx = this.react && /\.[jt]sx$/.test(file);
    // CommonJS says require() and module.exports where a module says import and export. The two are read the same way.
    const cjs = /\.[cm]?jsx?$/.test(file) && !ts.isExternalModule(sf);
    const info: FileInfo = { file, text, decls: new Map(), effects: [], exports: [], imports: new Map(), top: new Set(), directive: null, directives: 0 };

    const owner = (sym: ts.Symbol | undefined): string | null => ownerOf(sym, checker, rel, (f) => tree.has(f) && isSource(f));

    const esLib = (call: ts.CallExpression): boolean => {
      const callee = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression);
      const d = callee?.valueDeclaration || callee?.declarations?.[0];
      return !!d && /[\\/]lib\.es[^\\/]*\.d\.ts$/.test(d.getSourceFile().fileName);
    };

    // A callback handed to a built-in such as map() runs there and then; any other is only stored.
    const runsNow = (fn: ts.Node): boolean => {
      let p = fn.parent, c = fn;
      while (ts.isParenthesizedExpression(p)) { c = p; p = p.parent; }
      if (!ts.isCallExpression(p) && !ts.isNewExpression(p)) return false;
      return p.expression === c || (ts.isCallExpression(p) && p.arguments.includes(c as ts.Expression) && esLib(p));
    };

    const fetches = new Map<ts.Node, { at: number; end: number }[]>();
    const refsOf = (root: ts.Node, body: ts.Node | null | undefined, skip?: ((n: ts.Node) => boolean) | null): Ref[] => {
      const refs: Ref[] = [];
      const visit = (node: ts.Node, nested: boolean): void => {
        if (skip?.(node)) return;
        if (ts.isTypeNode(node) && !ts.isExpressionWithTypeArguments(node)) return;
        if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) return;
        if (cjs && isRequire(node)) {
          const spec = (node.arguments[0] as ts.StringLiteralLike).text, at = node.expression;
          refs.push({ at: at.getStart(sf), end: at.end, name: 'require', target: null, shorthand: false, nested, called: true, building: false, isNew: false, viaNamespace: false, written: false, guarded: guarded(at, root), jsx: false, imp: { local: 'require', spec, what: '*', from: this.resolve(file, spec, tree) } });
          return;
        }
        if (ts.isIdentifier(node)) { if (!cjs || !isModuleObject(node)) use(node, nested); return; }
        const inner = node !== body && ((ts.isFunctionLike(node) && !runsNow(node)) || (ts.isPropertyDeclaration(node) && !isStatic(node)));
        ts.forEachChild(node, (c) => visit(c, nested || inner));
      };
      const use = (id: ts.Identifier, nested: boolean): void => {
        const p = id.parent;
        const shorthand = ts.isShorthandPropertyAssignment(p) && p.name === id;
        if (id.text === 'fetch' && ts.isCallExpression(p) && p.expression === id) fetches.set(root, [...(fetches.get(root) || []), { at: id.getStart(sf), end: id.end }]);
        const sym = shorthand ? checker.getShorthandAssignmentValueSymbol(p) : checker.getSymbolAtLocation(id);
        if (!sym) return;
        const imp = (sym.declarations || []).find((d): d is ImportName | Required => isImportName(d) || (cjs && !!requiredBy(d)));
        const target = owner(sym);
        if (!target && !imp) return;
        const declares = (sym.declarations || []).some((d) => ts.getNameOfDeclaration(d as ts.Declaration) === id);
        if (declares && !shorthand) return;
        const call = (ts.isCallExpression(p) || ts.isNewExpression(p)) && p.expression === id;
        const passed = ts.isCallExpression(p) && p.arguments.includes(id) && esLib(p);
        const member = ts.isPropertyAccessExpression(p) && p.name === id;
        const calledMember = member && ts.isCallExpression(p.parent) && p.parent.expression === p;
        refs.push({
          at: id.getStart(sf), end: id.end, name: id.text, target, shorthand, nested,
          called: call || passed || calledMember, building: !!ts.findAncestor(id, (a) => ts.isConstructorDeclaration(a) || (ts.isPropertyDeclaration(a) && !isStatic(a))), isNew: ts.isNewExpression(p) && p.expression === id,
          viaNamespace: member, written: writes(id), guarded: guarded(id, root), jsx: ts.isJsxOpeningLikeElement(p) || ts.isJsxClosingElement(p),
          imp: imp ? binding(imp) : null,
        });
      };
      visit(root, false);
      return refs;
    };

    const binding = (d: ImportName | Required): Binding => {
      if (!isImportName(d)) { const { spec, what } = requiredBy(d)!; return { local: (d.name as ts.Identifier).text, spec, what, from: this.resolve(file, spec, tree) }; }
      const decl = ts.findAncestor(d, ts.isImportDeclaration)!;
      const spec = (decl.moduleSpecifier as ts.StringLiteral).text;
      const what = ts.isImportSpecifier(d) ? (d.propertyName || d.name).text : ts.isNamespaceImport(d) ? '*' : 'default';
      return { local: d.name!.text, spec, what, from: this.resolve(file, spec, tree) };
    };

    const shapeAt = (node: ts.Node): string => { try { return shape(checker.getTypeAtLocation(node), checker, 0); } catch { return '?'; } };

    let prologue = true;
    sf.statements.forEach((st) => {
      if (prologue && ts.isExpressionStatement(st) && ts.isStringLiteral(st.expression)) { info.directives = st.end; info.directive ??= st.expression.text; return; }
      prologue = false;
      if (ts.isImportDeclaration(st)) {
        const c = st.importClause;
        if (!c) { info.effects.push({ norm: norm(st, sf), refs: [], line: line(sf, st), start: st.getStart(sf), end: st.end }); return; }
        if (c.isTypeOnly) return;
        const each = (d: ImportName): void => { if (!('isTypeOnly' in d && d.isTypeOnly)) info.imports.set(d.name!.text, binding(d)); };
        if (c.name) each(c);
        if (c.namedBindings) ts.isNamespaceImport(c.namedBindings) ? each(c.namedBindings) : c.namedBindings.elements.forEach(each);
        return;
      }
      if (cjs) {
        const names = requiredNames(st);
        if (names) { for (const d of names) { const b = binding(d); info.imports.set(b.local, b); } return; }
        const out = handedOut(st);
        if (out) { for (const { as, id } of out) info.exports.push({ norm: as === 'default' ? 'default ' + id.text : `${as}: ${id.text}`, target: owner(checker.getSymbolAtLocation(id)), line: line(sf, st) }); return; }
      }
      if (ts.isInterfaceDeclaration(st) || ts.isTypeAliasDeclaration(st) || mods(st).some((m) => m.kind === ts.SyntaxKind.DeclareKeyword)) return;
      if (ts.isExportDeclaration(st) || (ts.isExportAssignment(st) && !st.isExportEquals && ts.isIdentifier(st.expression))) {
        if ('isTypeOnly' in st && st.isTypeOnly) return;
        const from = ts.isExportDeclaration(st) && st.moduleSpecifier ? ' from ' + (st.moduleSpecifier as ts.StringLiteral).text : '';
        const add = (what: string, target: string | null) => info.exports.push({ norm: what + from, target, line: line(sf, st) });
        if (ts.isExportAssignment(st)) add('default ' + (st.expression as ts.Identifier).text, owner(checker.getSymbolAtLocation(st.expression)));
        else if (!st.exportClause) add('*', null);
        else if (ts.isNamespaceExport(st.exportClause)) add('* as ' + st.exportClause.name.text, null);
        else for (const e of st.exportClause.elements) if (!e.isTypeOnly) add(e.getText(sf), owner(checker.getExportSpecifierLocalTargetSymbol(e)));
        return;
      }

      const start = st.getStart(sf);
      const d = describe(st, jsx);
      if (!d) {
        info.effects.push({ norm: norm(st, sf), refs: refsOf(st, null), line: line(sf, st), start, end: st.end });
        for (const n of bound(st)) info.top.add(n);
        return;
      }
      info.top.add(d.name);
      const place = (k: ts.Node) => ({ start: k.getStart(sf), end: k.end, line: line(sf, k), text, file });
      const own: Decl = {
        key: file + '::' + d.name, file, name: d.name, kind: d.kind, reason: d.reason, harmless: d.harmless, async: !!d.async,
        start, end: st.end, code: codeStart(st, sf), nameAt: d.id ? d.id.getStart(sf) : -1, nameEnd: d.id ? d.id.end : -1,
        exported: !!d.exported, isDefault: !!d.isDefault, form: d.form, text, line: line(sf, st),
        norm: norm(st, sf), refs: refsOf(st, d.body, d.kind === 'class' ? member : null), fetches: fetches.get(st) || [], hooks: /\buse(?:Memo|Callback)\s*\(/.test(text.slice(start, st.end)),
        shape: () => shapeAt(d.id || d.body || st), directive: directiveOf(d.body), header: header(ts.isFunctionDeclaration(st) ? st : d.body, sf),
      };
      info.decls.set(d.name, own);
      if (d.kind !== 'class' || !ts.isClassDeclaration(st)) return;
      own.component = d.component;
      const members = own.members = new Map<string, Decl>();
      own.open = text.lastIndexOf('}', st.end - 1);
      own.super = st.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ExtendsKeyword);
      own.promises = st.heritageClauses?.some((h) => h.token === ts.SyntaxKind.ImplementsKeyword);
      const shell: { norm: string; harmless?: boolean }[] = own.shell = [{ norm: [...mods(st), ...(st.heritageClauses || [])].map((x) => x.getText(sf)).join(' ') }];
      for (const m of st.members) {
        if (!member(m)) { if (m.kind !== ts.SyntaxKind.SemicolonClassElement && !ts.isIndexSignatureDeclaration(m) && !bodiless(m)) shell.push({ norm: norm(m, sf), harmless: ts.isPropertyDeclaration(m) && !mods(m).some(ts.isDecorator) && (!m.initializer || pure(m.initializer)) }); continue; }
        const f = ts.isPropertyDeclaration(m) ? bare(m.initializer!) : m;
        members.set(m.name.text, {
          ...place(m), key: own.key + '.' + m.name.text, name: d.name + '.' + m.name.text, short: m.name.text, cls: d.name, kind: 'fn', member: true,
          form: (isStatic(m) ? 'static ' : '') + (ts.isPropertyDeclaration(m) ? 'field' : ts.isGetAccessor(m) ? 'getter' : 'method'),
          code: m.getStart(sf), nameAt: m.name.getStart(sf), nameEnd: m.name.end, async: isAsync(f), norm: norm(m, sf), refs: refsOf(m, f), fetches: fetches.get(m) || [], shape: () => shapeAt(m.name),
        });
      }
    });
    for (const n of info.imports.keys()) info.top.add(n);
    return info;
  }

  private resolve(from: string, spec: string, tree: Tree): string {
    if (!spec.startsWith('.')) return spec;
    const at = path.posix.join(path.posix.dirname(from), spec);
    const stem = at.replace(/\.[cm]?jsx?$/, '');
    const ext = ['', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];
    for (const b of [at, stem]) for (const e of ext) if (tree.has(b + e)) return b + e;
    for (const e of ext.slice(1)) if (tree.has(at + '/index' + e)) return at + '/index' + e;
    return at;
  }
}

function header(f: ts.Node | undefined, sf: ts.SourceFile): string | undefined {
  if (!f || !ts.isFunctionLike(f) || !(f.typeParameters?.length || (f.type && ts.isTypePredicateNode(f.type)))) return undefined;
  const list = (l: ts.NodeArray<ts.Node> | undefined): string => (l || []).map((x) => x.getText(sf)).join(', ');
  return `${f.typeParameters?.length ? `<${list(f.typeParameters)}>` : ''}(${list(f.parameters)})${f.type ? `: ${f.type.getText(sf)}` : ''}`;
}

function directiveOf(f: ts.Node | undefined): string | undefined {
  const first = f && ts.isFunctionLike(f) && 'body' in f && f.body && ts.isBlock(f.body) ? f.body.statements[0] : undefined;
  return first && ts.isExpressionStatement(first) && ts.isStringLiteral(first.expression) && /^use (server|cache)/.test(first.expression.text) ? first.expression.text : undefined;
}

// Where the declaration itself begins, past any `export default`.
function codeStart(st: ts.Statement, sf: ts.SourceFile): number {
  if (ts.isExportAssignment(st)) return st.expression.getStart(sf);
  const m = mods(st).filter((x) => x.kind === ts.SyntaxKind.ExportKeyword || x.kind === ts.SyntaxKind.DefaultKeyword).at(-1);
  return m ? skipTrivia(sf.text, m.end) : st.getStart(sf);
}

// Exported by the compiler, though its types leave it out.
const skipTrivia = (ts as unknown as { skipTrivia(text: string, at: number): number }).skipTrivia;

const norm = (n: ts.Node, sf: ts.SourceFile): string => printer.printNode(ts.EmitHint.Unspecified, n, sf);
const line = (sf: ts.SourceFile, n: ts.Node): number => sf.getLineAndCharacterOfPosition(n.getStart(sf)).line + 1;

type ImportName = ts.ImportSpecifier | ts.ImportClause | ts.NamespaceImport;
const isImportName = (d: ts.Node): d is ImportName => ts.isImportSpecifier(d) || ts.isImportClause(d) || ts.isNamespaceImport(d);
const mods = (n: ts.Node): readonly ts.ModifierLike[] => ('modifiers' in n && (n.modifiers as ts.NodeArray<ts.ModifierLike> | undefined)) || [];

// ---- CommonJS.

type Required = ts.VariableDeclaration | ts.BindingElement;
const isRequire = (n: ts.Node | undefined): n is ts.CallExpression => !!n && ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'require' && n.arguments.length === 1 && ts.isStringLiteralLike(n.arguments[0]!);
const isExportsObject = (n: ts.Node): boolean => (ts.isIdentifier(n) && n.text === 'exports') || (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === 'module' && n.name.text === 'exports');
const isModuleObject = (id: ts.Identifier): boolean => (id.text === 'exports' && !ts.isPropertyAccessExpression(id.parent)) || isExportsObject(id) || isExportsObject(id.parent);

/** `const x = require('y')`, `const x = require('y').z` and `const { z: x } = require('y')` do the job of an import. */
function requiredNames(st: ts.Node): Required[] | null {
  if (!ts.isVariableStatement(st) || !ts.isSourceFile(st.parent)) return null;
  const out: Required[] = [];
  for (const d of st.declarationList.declarations) {
    const from = d.initializer && ts.isPropertyAccessExpression(d.initializer) ? d.initializer.expression : d.initializer;
    if (!isRequire(from)) return null;
    if (ts.isIdentifier(d.name)) { out.push(d); continue; }
    if (from !== d.initializer || !ts.isObjectBindingPattern(d.name)) return null;
    for (const e of d.name.elements) { if (e.dotDotDotToken || e.initializer || !ts.isIdentifier(e.name) || (e.propertyName && !ts.isIdentifier(e.propertyName))) return null; out.push(e); }
  }
  return out;
}

function requiredBy(d: ts.Node): { spec: string; what: string } | null {
  if (!ts.isVariableDeclaration(d) && !ts.isBindingElement(d)) return null;
  const st = ts.findAncestor(d, ts.isVariableStatement);
  if (!st || !requiredNames(st)?.includes(d)) return null;
  const init = (ts.isVariableDeclaration(d) ? d : ts.findAncestor(d, ts.isVariableDeclaration)!).initializer!;
  const call = (ts.isPropertyAccessExpression(init) ? init.expression : init) as ts.CallExpression;
  const what = ts.isBindingElement(d) ? ((d.propertyName ?? d.name) as ts.Identifier).text : ts.isPropertyAccessExpression(init) ? init.name.text : '*';
  return { spec: (call.arguments[0] as ts.StringLiteralLike).text, what };
}

/** `module.exports = x`, `module.exports = { x, y: z }` and `exports.y = z` do the job of an export, as long as they only pass names along. */
function handedOut(st: ts.Node): { as: string; id: ts.Identifier }[] | null {
  if (!ts.isExpressionStatement(st) || !ts.isBinaryExpression(st.expression) || st.expression.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return null;
  const { left, right } = st.expression;
  if (isExportsObject(left)) {
    if (ts.isIdentifier(left)) return null; // `exports = x` changes nothing outside
    if (ts.isIdentifier(right)) return [{ as: 'default', id: right }];
    if (!ts.isObjectLiteralExpression(right)) return null;
    const out: { as: string; id: ts.Identifier }[] = [];
    for (const p of right.properties) {
      if (ts.isShorthandPropertyAssignment(p)) out.push({ as: p.name.text, id: p.name });
      else if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.name) && ts.isIdentifier(p.initializer)) out.push({ as: p.name.text, id: p.initializer });
      else return null;
    }
    return out;
  }
  return ts.isPropertyAccessExpression(left) && isExportsObject(left.expression) && ts.isIdentifier(right) ? [{ as: left.name.text, id: right }] : null;
}

/** What a property of module.exports stands for, when it only passes a name along. */
function passedAlong(d: ts.Declaration, checker: ts.TypeChecker): ts.Symbol | undefined {
  if (!/\.[cm]?jsx?$/.test(d.getSourceFile().fileName)) return undefined;
  const whole = ts.isObjectLiteralExpression(d.parent) && ts.isBinaryExpression(d.parent.parent) && isExportsObject(d.parent.parent.left);
  if (whole && ts.isShorthandPropertyAssignment(d)) return checker.getShorthandAssignmentValueSymbol(d);
  if (whole && ts.isPropertyAssignment(d) && ts.isIdentifier(d.initializer)) return checker.getSymbolAtLocation(d.initializer);
  const set = ts.isBinaryExpression(d) ? d : ts.isBinaryExpression(d.parent) ? d.parent : undefined;
  return set && ts.isPropertyAccessExpression(set.left) && isExportsObject(set.left.expression) && ts.isIdentifier(set.right) ? checker.getSymbolAtLocation(set.right) : undefined;
}

/** The top-level declaration a symbol belongs to, if it is one of ours. */
export function ownerOf(sym: ts.Symbol | undefined, checker: ts.TypeChecker, rel: (s: ts.SourceFile) => string, ours: (file: string) => boolean): string | null {
  if (!sym) return null;
  if (sym.flags & ts.SymbolFlags.Alias) sym = checker.getAliasedSymbol(sym);
  let d = sym.valueDeclaration;
  for (let hop = 0; d?.parent && hop < 5; hop++) {
    let next = passedAlong(d, checker);
    if (!next) break;
    if (next.flags & ts.SymbolFlags.Alias) next = checker.getAliasedSymbol(next);
    d = next.valueDeclaration;
  }
  if (!d?.parent) return null;
  const file = rel(d.getSourceFile());
  if (!ours(file)) return null;
  if (ts.isClassDeclaration(d.parent) && ts.isSourceFile(d.parent.parent)) return member(d as ts.ClassElement) ? `${file}::${d.parent.name?.text || 'default'}.${(d as ts.MethodDeclaration).name.getText()}` : null;
  const name = topName(d);
  return name ? file + '::' + name : null;
}

// Is a failure here caught before it leaves this function?
function guarded(id: ts.Node, root: ts.Node): boolean {
  for (let c = id, p = id.parent; p && c !== root; c = p, p = p.parent) {
    if (ts.isTryStatement(p) && p.tryBlock === c && p.catchClause) return true;
    if (ts.isPropertyAccessExpression(p) && p.expression === c && /^(catch|allSettled)$/.test(p.name.text)) return true;
    if (ts.isCallExpression(p) && p.arguments.includes(c as ts.Expression) && /\ballSettled$/.test(p.expression.getText())) return true;
  }
  return false;
}

function topName(d: ts.Node): string | null {
  if ((ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isEnumDeclaration(d)) && ts.isSourceFile(d.parent)) return d.name?.text || 'default';
  if (ts.isVariableDeclaration(d) && ts.isVariableStatement(d.parent.parent) && ts.isSourceFile(d.parent.parent.parent)) return ts.isIdentifier(d.name) ? d.name.text : null;
  if (ts.isExportAssignment(d)) return 'default';
  return null;
}

function bound(st: ts.Statement): string[] {
  if (!ts.isVariableStatement(st)) return [];
  const out: string[] = [];
  const go = (n: ts.BindingName): void => { if (ts.isIdentifier(n)) out.push(n.text); else n.elements.forEach((e) => { if (!ts.isOmittedExpression(e)) go(e.name); }); };
  st.declarationList.declarations.forEach((d) => go(d.name));
  return out;
}

function writes(id: ts.Identifier): boolean {
  const p = id.parent;
  if (ts.isBinaryExpression(p) && p.left === id) return p.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && p.operatorToken.kind <= ts.SyntaxKind.LastAssignment;
  return (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p)) && (p.operator === ts.SyntaxKind.PlusPlusToken || p.operator === ts.SyntaxKind.MinusMinusToken);
}

// What sort of declaration is this, and can two versions of it live side by side?
interface Described { name: string; kind: Kind; form: string; id?: ts.Identifier; body?: ts.Node; exported?: boolean; isDefault?: boolean; async?: boolean; reason?: string; harmless?: boolean; component?: boolean }

function describe(st: ts.Statement, jsx: boolean): Described | null {
  const has = (k: ts.SyntaxKind): boolean => mods(st).some((m) => m.kind === k);
  const exported = has(ts.SyntaxKind.ExportKeyword);
  const isDefault = has(ts.SyntaxKind.DefaultKeyword);
  const isComponent = (n: string, node: ts.Node): boolean => /^[A-Z]/.test(n) && jsx && hasJsx(node);
  if (ts.isFunctionDeclaration(st)) {
    if (!st.body) return null;
    const name = st.name?.text || 'default';
    return { name, id: st.name, body: st, exported, isDefault, form: 'function', async: isAsync(st), kind: isComponent(name, st) ? 'component' : 'fn' };
  }
  if (ts.isClassDeclaration(st)) {
    const name = st.name?.text || 'default';
    const base = st.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]?.expression.getText() || '';
    return { name, id: st.name, exported, isDefault, form: 'class', component: jsx && /(^|\.)(Pure)?Component$/.test(base), kind: 'class' };
  }
  if (ts.isEnumDeclaration(st)) return { name: st.name.text, id: st.name, exported, form: 'enum', kind: 'value' };
  if (ts.isExportAssignment(st)) {
    if (st.isExportEquals) return null;
    const e = bare(st.expression);
    if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { name: 'default', body: e, exported: true, isDefault: true, form: 'expr', async: isAsync(e), kind: 'fn' };
    return pure(e) ? { name: 'default', exported: true, isDefault: true, form: 'expr', kind: 'fixed', harmless: true, reason: 'is a default-exported value' } : null;
  }
  if (!ts.isVariableStatement(st) || st.declarationList.declarations.length !== 1) return null;
  const d = st.declarationList.declarations[0]!;
  if (!ts.isIdentifier(d.name)) return null;
  if (!d.initializer) return { name: d.name.text, id: d.name, exported, form: 'const', kind: 'fixed', harmless: true, reason: 'is a variable the module keeps its state in' };
  const e = bare(d.initializer);
  const out = { name: d.name.text, id: d.name, exported, form: 'const' };
  if (!(st.declarationList.flags & ts.NodeFlags.Const)) return { ...out, kind: 'fixed', harmless: pure(e), reason: 'is a variable the module keeps its state in' };
  if (ts.isArrowFunction(e) || ts.isFunctionExpression(e)) return { ...out, body: e, async: isAsync(e), kind: isComponent(out.name, e) ? 'component' : 'fn' };
  if (ts.isCallExpression(e)) {
    const c = e.expression.getText().replace(/^React\./, '');
    if (c === 'memo' && /^[A-Z]/.test(out.name)) return { ...out, kind: 'component' };
    if (c === 'forwardRef') return { ...out, kind: 'fixed', harmless: true, reason: 'uses forwardRef, which is not supported yet' };
  }
  return pure(e) ? { ...out, kind: 'value' } : { ...out, kind: 'fixed', reason: 'is worked out once, at start-up' };
}

const isStatic = (m: ts.Node): boolean => mods(m).some((x) => x.kind === ts.SyntaxKind.StaticKeyword);
const bodiless = (m: ts.ClassElement): boolean => (ts.isMethodDeclaration(m) || ts.isConstructorDeclaration(m) || ts.isAccessor(m)) && !m.body;

// A part of a class that can be swapped on its own while the class stays one class.
function member(m: ts.Node): m is (ts.MethodDeclaration | ts.GetAccessorDeclaration | ts.PropertyDeclaration) & { name: ts.Identifier | ts.PrivateIdentifier } {
  if (!ts.isMethodDeclaration(m) && !ts.isGetAccessor(m) && !ts.isPropertyDeclaration(m)) return false;
  if (!(ts.isIdentifier(m.name) || ts.isPrivateIdentifier(m.name)) || mods(m).some(ts.isDecorator)) return false;
  if (ts.isMethodDeclaration(m) || ts.isGetAccessor(m)) return !!m.body;
  if (!ts.isPropertyDeclaration(m) || !m.initializer) return false;
  const f = bare(m.initializer);
  return ts.isArrowFunction(f);
}

const isAsync = (n: ts.Node): boolean => mods(n).some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) && !('asteriskToken' in n && n.asteriskToken);

function bare(e: ts.Expression): ts.Expression {
  while (ts.isParenthesizedExpression(e) || ts.isAsExpression(e) || ts.isSatisfiesExpression(e) || ts.isTypeAssertionExpression(e)) e = e.expression;
  return e;
}

function hasJsx(n: ts.Node): boolean {
  let hit = false;
  const go = (c: ts.Node): void => { if (hit) return; if (ts.isJsxElement(c) || ts.isJsxSelfClosingElement(c) || ts.isJsxFragment(c)) hit = true; else ts.forEachChild(c, go); };
  go(n);
  return hit;
}

const SAFE_NEW = /^(Map|Set|WeakMap|WeakSet|RegExp|Intl\.\w+)$/;
const SAFE_CALL = /^(createContext|React\.createContext|Object\.(freeze|keys|values|entries|fromEntries)|String|Number|Symbol|BigInt)$/;

// Safe to evaluate twice at start-up: no calls that could open, write or send anything.
function pure(e: ts.Expression): boolean {
  e = bare(e);
  if (ts.isLiteralExpression(e) || ts.isIdentifier(e) || ts.isArrowFunction(e) || ts.isFunctionExpression(e) || ts.isRegularExpressionLiteral(e)) return true;
  if ([ts.SyntaxKind.TrueKeyword, ts.SyntaxKind.FalseKeyword, ts.SyntaxKind.NullKeyword].includes(e.kind)) return true;
  if (ts.isArrayLiteralExpression(e)) return e.elements.every((x) => pure(ts.isSpreadElement(x) ? x.expression : x));
  if (ts.isObjectLiteralExpression(e)) {
    return e.properties.every((p) => ts.isShorthandPropertyAssignment(p) || ts.isMethodDeclaration(p)
      || (ts.isPropertyAssignment(p) && pure(p.initializer) && (!ts.isComputedPropertyName(p.name) || pure(p.name.expression)))
      || (ts.isSpreadAssignment(p) && pure(p.expression)));
  }
  if (ts.isTemplateExpression(e)) return e.templateSpans.every((s) => pure(s.expression));
  if (ts.isBinaryExpression(e)) return pure(e.left) && pure(e.right) && !(e.operatorToken.kind >= ts.SyntaxKind.FirstAssignment && e.operatorToken.kind <= ts.SyntaxKind.LastAssignment);
  if (ts.isPrefixUnaryExpression(e)) return pure(e.operand);
  if (ts.isConditionalExpression(e)) return pure(e.condition) && pure(e.whenTrue) && pure(e.whenFalse);
  if (ts.isPropertyAccessExpression(e)) return pure(e.expression);
  if (ts.isElementAccessExpression(e)) return pure(e.expression) && pure(e.argumentExpression);
  if (ts.isNewExpression(e)) return SAFE_NEW.test(e.expression.getText()) && (e.arguments || []).every(pure);
  if (ts.isCallExpression(e)) return SAFE_CALL.test(e.expression.getText()) && e.arguments.every(pure);
  return false;
}

// A type written out in full, so a changed field shows up even when the type keeps its name.
function shape(t: ts.Type, checker: ts.TypeChecker, depth: number): string {
  if (depth > 4) return '…';
  if (t.isUnion()) return [...new Set(t.types.map((x) => shape(x, checker, depth + 1)))].sort().join('|');
  if (t.isStringLiteral() || t.isNumberLiteral()) return typeof t.value;
  if (!(t.flags & ts.TypeFlags.Object)) return checker.typeToString(checker.getBaseTypeOfLiteralType(t));
  const calls = t.getCallSignatures();
  if (calls.length) {
    return calls.map((s) => '(' + s.getParameters().map((p) => {
      const d = p.valueDeclaration;
      const opt = d && ts.isParameter(d) && (d.questionToken || d.initializer) ? '?' : '';
      return opt + (d ? shape(checker.getTypeOfSymbolAtLocation(p, d), checker, depth + 1) : '?');
    }).join(',') + ')=>' + shape(s.getReturnType(), checker, depth + 1)).join('&');
  }
  const from = t.symbol?.declarations?.[0]?.getSourceFile().fileName || '';
  const args = checker.getTypeArguments(t as ts.TypeReference) || [];
  if (/node_modules|[\\/]lib\.[^\\/]*\.d\.ts$/.test(from)) return t.symbol!.name + (args.length ? '<' + args.map((a) => shape(a, checker, depth + 1)).join(',') + '>' : '');
  return '{' + checker.getPropertiesOfType(t).map((p) => {
    const d = p.valueDeclaration;
    return p.name + (p.flags & ts.SymbolFlags.Optional ? '?' : '') + ':' + (d ? shape(checker.getTypeOfSymbolAtLocation(p, d), checker, depth + 1) : checker.typeToString(checker.getTypeOfSymbol(p)));
  }).sort().join(';') + '}';
}
