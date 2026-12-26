// Works out how each file is built, so what is woven into it loads the way the rest of that file does.
import path from 'node:path';
import ts from 'typescript';
import { isCode } from './scan.js';
import type { Tree } from './types.js';

/** A folder that needs its own copy of the runtime, and in which form. */
export interface Place { dir: string; as: 'js' | 'ts'; ext: '' | '.js'; allowJs?: boolean }

export interface Layout {
  /** How this file loads one part of the runtime. */
  load(file: string, local: string, part: 'runtime' | 'react' | 'server'): string;
  /** Does this file say require() rather than import? `was` is what a file that has since been deleted used to say. */
  requires(file: string, was?: string): boolean;
  places: Place[];
}

const CONFIGS = ['tsconfig.build.json', 'tsconfig.prod.json', 'tsconfig.app.json', 'tsconfig.server.json', 'tsconfig.json'];

export function layout(repo: string, tree: Tree, read: (file: string) => string | undefined): Layout {
  const folders = new Map<string, { files: Set<string>; directories: Set<string> }>();
  const homes = [...tree.keys()].filter((f) => /(^|\/)package\.json$/.test(f)).map((f) => {
    const dir = f.slice(0, -'package.json'.length);
    let j: { type?: string; scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string> } = {};
    try { j = JSON.parse(read(f) ?? '{}') as typeof j; } catch { /* treated as saying nothing */ }
    return { dir, module: j.type === 'module', place: j.dependencies?.['next'] || j.devDependencies?.['next'] ? null : compiled(dir, Object.values(j.scripts ?? {})) };
  }).sort((a, b) => b.dir.length - a.dir.length);

  // Code that tsc turns into other files gets the runtime as TypeScript, inside the same source folder. tsc then puts it in
  // the right place, in the right module format, along with everything else.
  function compiled(dir: string, scripts: string[]): Place | null {
    const inside = (f: string): string | null => { const r = path.relative(repo, f).split(path.sep).join('/'); return r.startsWith('..') ? null : r; };
    const host: ts.ParseConfigHost = {
      useCaseSensitiveFileNames: true,
      fileExists: (f) => { const r = inside(f); return r !== null && !r.includes('node_modules/') ? tree.has(r) : ts.sys.fileExists(f); },
      readFile: (f) => { const r = inside(f); return r !== null && !r.includes('node_modules/') ? read(r) : ts.sys.readFile(f); },
      readDirectory: (root, extensions, excludes, includes) => {
        const at = inside(root) ?? '';
        const match = (ts as unknown as { matchFiles(p: string, e: readonly string[], x: readonly string[] | undefined, i: readonly string[], c: boolean, cwd: string, d: number | undefined, get: (p: string) => { files: string[]; directories: string[] }, real: (p: string) => string): string[] }).matchFiles;
        return match(root, extensions, excludes, includes, true, repo, undefined, (p) => folder(inside(p) ?? at), (p) => p);
      },
    };
    for (const name of CONFIGS) {
      const file = dir + name;
      if (!tree.has(file)) continue;
      const { config } = ts.parseConfigFileTextToJson(file, read(file) ?? '') as { config?: object };
      if (!config) continue;
      const { options, fileNames } = ts.parseJsonConfigFileContent(config, host, path.join(repo, dir), undefined, file);
      const code = fileNames.map(inside).filter((f): f is string => f !== null && isCode(f));
      if (options.noEmit || options.emitDeclarationOnly || !code.length || !(options.outDir || scripts.some((s) => /\btsc\b/.test(s)))) continue;
      const root = options.rootDir ? inside(options.rootDir) : common(code);
      if (root === null) return null;
      const m = options.module ?? ts.ModuleKind.CommonJS;
      const spelt = (m >= ts.ModuleKind.Node16 && m <= ts.ModuleKind.NodeNext) || code.some((f) => /\bfrom\s*['"]\.\.?\/[^'"]*\.js['"]/.test(read(f) ?? ''));
      return { dir: root ? root + '/.fuseboard' : '.fuseboard', as: 'ts', ext: spelt ? '.js' : '', allowJs: !!options.allowJs };
    }
    return null;
  }

  function folder(dir: string): { files: string[]; directories: string[] } {
    if (!folders.size) for (const f of tree.keys()) {
      const parts = f.split('/');
      for (let i = parts.length - 1; i >= 0; i--) {
        const at = parts.slice(0, i).join('/');
        const d = folders.get(at) ?? { files: new Set<string>(), directories: new Set<string>() };
        folders.set(at, d);
        (i === parts.length - 1 ? d.files : d.directories).add(parts[i]!);
      }
    }
    const d = folders.get(dir);
    return { files: [...(d?.files ?? [])].sort(), directories: [...(d?.directories ?? [])].sort() };
  }

  const home = (file: string) => homes.find((h) => file.startsWith(h.dir));
  const memo = new Map<string, boolean>();
  const requires = (file: string, was = ''): boolean => {
    let yes = memo.get(file);
    if (yes === undefined) memo.set(file, yes = /\.cjs$/.test(file) || (/\.jsx?$/.test(file) && !home(file)?.module && !hasModuleSyntax(file, read(file) ?? was)));
    return yes;
  };
  const top: Place = { dir: '.fuseboard', as: 'js', ext: '.js' };
  const used = new Map<string, Place>();
  // Only files that the compiler will move along with the runtime may use the copy beside them.
  const placeOf = (file: string): Place => { const p = home(file)?.place; const at = p && file.startsWith(p.dir.slice(0, -'.fuseboard'.length)) && (p.allowJs || !/\.[cm]?jsx?$/.test(file)) ? p : top; used.set(at.dir + at.as, at); return at; };

  return {
    requires,
    get places() { return [...used.values()]; },
    load(file, local, part) {
      const at = placeOf(file);
      let to = path.posix.relative(path.posix.dirname(file), at.dir) || '.';
      if (!to.startsWith('../')) to = './' + to;
      if (!requires(file)) return `import * as ${local} from ${JSON.stringify(`${to}/${part}${at.ext}`)};`;
      return `const ${local} = require(${JSON.stringify(`${to}/${part}${at.as === 'js' ? '.cjs' : at.ext}`)});`;
    },
  };
}

const common = (files: string[]): string => {
  const parts = files.map((f) => f.split('/').slice(0, -1));
  const out: string[] = [];
  for (let i = 0; parts[0]![i] !== undefined && parts.every((p) => p[i] === parts[0]![i]); i++) out.push(parts[0]![i]!);
  return out.join('/');
};

/** The same rule Node and the compiler use: any import, export or import.meta at the top makes it a module. */
export const hasModuleSyntax = (file: string, text: string): boolean => /\b(import|export)\b/.test(text) && ts.isExternalModule(ts.createSourceFile(file, text, ts.ScriptTarget.ESNext, false));
