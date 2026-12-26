import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan, type Plan } from './plan.js';
import { survey, type Survey } from './survey.js';
import { weave } from './weave.js';
import type { Fuse, Options } from './types.js';

export { plan, survey, weave };
export type * from './types.js';
export type { Plan, Survey };

const RUNTIME = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');

/** What the board needs to know about one app. Made at build time, sent when that build goes live. */
export interface BoardFile { version: 1; app: Survey['app'] & { commit: string; built: string }; fuses: Fuse[] }

export function read(repo: string, opts: Options = {}): { plan: Plan; survey: Survey; board: BoardFile } {
  const p = plan(path.resolve(repo), opts.merges === false ? { ...opts, last: 0 } : opts);
  const s = survey(p);
  if (opts.features === false) { s.gates.clear(); s.doors.clear(); s.features = []; }
  const merges = p.fuses.filter((f) => f.changes.length || f.locked);
  return { plan: p, survey: s, board: { version: 1, app: { ...s.app, commit: p.list.at(-1)?.sha ?? p.base, built: new Date().toISOString() }, fuses: [...s.features, ...merges] } };
}

/** Weaves a repo's last commit into `out`. Your normal build then runs there, unchanged. */
export function build(repo: string, out: string, opts: Options = {}): { board: BoardFile; files: Map<string, string>; plan: Plan; survey: Survey; install: boolean } {
  repo = path.resolve(repo); out = path.resolve(out);
  const { plan: p, survey: s, board } = read(repo, opts);
  const files = weave(p, s);
  const next = nextHomes(p);
  if (out !== repo) {
    fs.rmSync(out, { recursive: true, force: true });
    for (const f of p.tree.keys()) {
      const to = path.join(out, f);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      if (fs.existsSync(path.join(repo, f))) fs.copyFileSync(path.join(repo, f), to);
    }
    // Next.js won't build with packages that are links to another folder, so there they have to be installed.
    if (!next.length) for (const dir of ['', ...[...p.tree.keys()].filter((f) => f.endsWith('/package.json')).map((f) => path.dirname(f))]) {
      modules(path.join(repo, dir, 'node_modules'), path.join(out, dir, 'node_modules'), repo, out);
    }
  }
  const write = (f: string, text: string): void => { fs.mkdirSync(path.dirname(path.join(out, f)), { recursive: true }); fs.writeFileSync(path.join(out, f), text); };
  for (const [f, text] of files) write(f, text);

  // Next.js loads this first, so the switches are known before the first page is drawn.
  for (const dir of next) {
    const src = [...p.tree.keys()].some((f) => f.startsWith(`${dir}src/app/`) || f.startsWith(`${dir}src/pages/`)) ? `${dir}src/` : dir;
    const at = ['ts', 'js'].map((e) => `${src}instrumentation.${e}`).find((f) => p.tree.has(f));
    const to = path.posix.relative(path.posix.dirname(`${src}x`), '.fuseboard/runtime.js');
    const load = `if (process.env.NEXT_RUNTIME === 'nodejs') await import(${JSON.stringify(to.startsWith('../') ? to : './' + to)});`;
    if (!at) write(`${src}instrumentation.js`, `export async function register() {\n  ${load}\n}\n`);
    else write(at, `${files.get(at) ?? fs.readFileSync(path.join(repo, at), 'utf8')}\n${load}\n`);
    if ([...p.tree.keys()].some((f) => f.startsWith(`${src}app/`))) write(`${src}app/fuseboard-refresh/route.js`, REFRESH);
    // Types were checked on your own source. The woven copy is generated, so checking it again proves nothing.
    const ts = path.join(out, dir, 'tsconfig.json');
    if (fs.existsSync(ts)) fs.writeFileSync(ts, relaxed(fs.readFileSync(ts, 'utf8')));
  }

  const slim = board.fuses.map((f) => ({ id: f.id, label: f.label, type: f.type, needs: f.needs, locked: !!f.locked }));
  const browser = next.length ? '/.fuseboard/state' : null;
  for (const f of ['runtime.js', 'react.js', 'server.js']) write(`.fuseboard/${f}`, fs.readFileSync(path.join(RUNTIME, f), 'utf8'));
  write('.fuseboard/package.json', '{ "type": "module", "sideEffects": true }\n');
  write('.fuseboard/manifest.js', `export default ${JSON.stringify(slim)};\nexport const browser = ${JSON.stringify(browser)};\nexport const timeouts = ${JSON.stringify(s.config.timeouts ?? {})};\nexport const refresh = ${JSON.stringify(next.length ? '/fuseboard-refresh' : null)};\n`);
  write('.fuseboard/board.json', JSON.stringify(board, null, 2) + '\n');
  return { board, files, plan: p, survey: s, install: out !== repo && next.length > 0 };
}

// Shares the installed packages with the copy. In a repo of many packages, the ones that are your own have to lead to the
// woven copy, or the build would quietly use the originals.
function modules(from: string, to: string, repo: string, out: string): void {
  if (!fs.existsSync(from)) return;
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const a = path.join(from, name), b = path.join(to, name);
    if (name.startsWith('@')) { modules(a, b, repo, out); continue; }
    if (!fs.existsSync(a)) continue;
    const real = fs.realpathSync(a), rel = path.relative(repo, real);
    const ours = !rel.startsWith('..') && !path.isAbsolute(rel) && !rel.split(path.sep).includes('node_modules');
    fs.symlinkSync(ours ? path.join(out, rel) : a, b, fs.statSync(real).isDirectory() ? 'junction' : 'file');
  }
}

// Only this same process knows the key, so nobody outside can use it to empty the cache.
const REFRESH = `import { revalidatePath } from 'next/cache';

export async function POST(request) {
  const key = globalThis[Symbol.for('fuseboard.core')]?.key;
  if (!key || request.headers.get('x-fuseboard-key') !== key) return new Response(null, { status: 404 });
  revalidatePath('/', 'layout');
  return new Response(null, { status: 204 });
}
`;

function nextHomes(p: Plan): string[] {
  return [...p.tree].filter(([f, id]) => /(^|\/)package\.json$/.test(f) && /"next"\s*:/.test(p.cache.get(id) ?? '')).map(([f]) => f.slice(0, -'package.json'.length))
    .filter((dir) => [...p.tree.keys()].some((f) => /^(src\/)?(app|pages)\//.test(f.slice(dir.length)) && f.startsWith(dir)));
}

function relaxed(text: string): string {
  const cfg = JSON.parse(text.replace(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[^]*?\*\//g, '$1').replace(/,(\s*[}\]])/g, '$1')) as Record<string, unknown>;
  return JSON.stringify({ ...cfg, include: ['next-env.d.ts'], exclude: ['node_modules'] }, null, 2) + '\n';
}
