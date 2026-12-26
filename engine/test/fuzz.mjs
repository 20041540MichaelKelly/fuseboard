// Random programs with random histories. For every way the switches can stand, the woven copy has to answer exactly as the
// repo does after a real `git revert` of what is off.
//   node test/fuzz.mjs [how many] [first seed]
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { build } from '../dist/index.js';
import { git, load, repo, states, temp } from './helpers.js';

const random = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/** A program is a list of names in order. A function may only use names before it, so nothing loops for ever. */
function program(r, form) {
  const pick = (l) => l[Math.floor(r() * l.length)];
  const mods = Array.from({ length: 2 + Math.floor(r() * 3) }, (_, i) => `m${i}`).concat('main');
  const slow = r() < 0.3 ? 'async ' : '', wait = slow ? 'await ' : ''; // in some programs everything is async
  const names = []; // { name, kind: 'fn' | 'const' | 'class', mod, style, uses: [], n, shape, extra }
  let next = 0;
  const before = (at) => names.slice(0, at);
  const make = (mod, at) => {
    const kind = pick(['const', 'fn', 'fn', 'fn', 'fn', 'class']);
    const name = { const: 'C', fn: 'f', class: 'K' }[kind] + next++;
    const from = before(at);
    const uses = kind !== 'const' ? Array.from({ length: Math.min(from.length, Math.floor(r() * 3)) }, () => pick(from).name) : [];
    return { name, kind, mod, style: pick(['function', 'arrow', 'expression']), uses: [...new Set(uses)], n: Math.floor(r() * 90) + 10, shape: pick(['sum', 'text', 'object', 'closure', 'default']), extra: Math.floor(r() * 90) + 10 };
  };
  for (const m of mods) for (let i = 0; i < 2 + Math.floor(r() * 3); i++) names.push(make(m, names.length));
  const call = (y, n) => (y.kind === 'const' ? `String(${y.name})` : y.kind === 'class' ? `${wait}new ${y.name}(${n}).go(${n})` : `${wait}${y.name}(${n})`);
  const say = (x) => { const y = names.find((z) => z.name === x); return y.kind === 'const' ? x : call(y, 'n'); };
  const T = form === 'ts';
  const body = (x) => {
    const parts = x.uses.filter((u) => names.some((y) => y.name === u)).map(say);
    const list = [...parts, String(x.n)];
    switch (x.shape) {
      case 'text': return `return [${list.join(', ')}].join('-');`;
      case 'object': return `const out${T ? ': any' : ''} = { n${x.uses.map((u) => names.find((y) => y.name === u)).filter((y) => y?.kind === 'const').map((y) => `, ${y.name}`).join('')} };\n  return JSON.stringify(out) + [${list.join(', ')}].join('+');`;
      case 'closure': return `const later = ${slow}() => [${list.join(', ')}].join('/');\n  return later();`;
      case 'default': return slow ? `const k = [${list.join(', ')}].join('.');\n  return k + n;` : `const go = (k = [${list.join(', ')}].join('.')) => k + n;\n  return go();`;
      default: return `return [n, ${list.join(', ')}].join('*');`;
    }
  };
  const decl = (x) => {
    const ex = form === 'cjs' ? '' : 'export ', p = T ? 'n: any' : 'n', ret = T ? (slow ? ': Promise<any>' : ': any') : '', any = T ? ': any' : '';
    if (x.kind === 'const') return `${ex}const ${x.name} = ${x.n % 3 ? x.n : `{ v: ${x.n}, toString() { return 'v${x.n}'; } }`};`;
    if (x.kind === 'class') return `${ex}class ${x.name} {\n  at${any};\n\n  constructor(${p}) {\n    this.at = n;\n  }\n\n  ${slow}go(${p})${ret} {\n    ${body(x).replace('\n', '\n  ')}\n  }\n${x.extra % 3 ? `\n  get size()${any} {\n    return this.at + ${x.extra};\n  }\n` : ''}${x.extra % 2 ? `\n  static of(${p})${any} {\n    return new ${x.name}(n + ${x.extra});\n  }\n` : ''}\n  late = (${p})${any} => [this.at, n, ${x.extra}].join('~');\n}`;
    if (x.style === 'function') return `${ex}${slow}function ${x.name}(${p})${ret} {\n  ${body(x)}\n}`;
    return `${ex}const ${x.name} = ${x.style === 'arrow' ? `${slow}(${p})${ret} =>` : `${slow}function (${p})${ret}`} {\n  ${body(x)}\n};`;
  };
  const ext = form === 'ts' ? '.ts' : '.js';
  const files = () => {
    const out = {};
    for (const m of mods) {
      const mine = names.filter((x) => x.mod === m);
      if (!mine.length && m !== 'main') { out[`src/${m}${ext}`] = null; continue; }
      const need = new Map();
      for (const x of mine) for (const u of x.uses) { const y = names.find((z) => z.name === u); if (y && y.mod !== m) need.set(y.mod, (need.get(y.mod) ?? new Set()).add(u)); }
      const lines = [...need].sort().map(([from, set]) => (form === 'cjs' ? `const { ${[...set].sort().join(', ')} } = require('./${from}');` : `import { ${[...set].sort().join(', ')} } from './${from}${form === 'ts' ? '' : '.js'}';`));
      const all = mine.map((x) => `['${x.name}', ${call(x, 1)}]`).concat(mine.filter((x) => x.kind === 'class').map((x) => `[${T ? `(new ${x.name}(5) as any)` : `new ${x.name}(5)`}.size, ${x.extra % 2 ? `${x.name}.of(3).at` : 0}, new ${x.name}(5).late(2), new ${x.name}(1) instanceof ${x.name}]`));
      const run = m === 'main' ? `${form === 'cjs' ? '' : 'export '}${slow}function run() {\n  return [\n${all.map((l) => `    ${l},\n`).join('')}  ];\n}` : '';
      const gives = form === 'cjs' ? `module.exports = {\n${mine.map((x) => `  ${x.name},\n`).join('')}${m === 'main' ? '  run,\n' : ''}};` : '';
      out[`src/${m}${ext}`] = [lines.join('\n'), ...mine.map(decl), run, gives].filter(Boolean).join('\n\n') + '\n';
    }
    return out;
  };
  const change = () => {
    const at = Math.floor(r() * names.length), x = names[at], from = before(at);
    const what = r();
    if (what < 0.12 && x.kind === 'class') x.extra = Math.floor(r() * 90) + 10;
    else if (what < 0.45) x.n = Math.floor(r() * 90) + 10;
    else if (what < 0.6 && x.kind !== 'const' && from.length) x.uses = [...new Set([...x.uses, pick(from).name])];
    else if (what < 0.7 && x.kind !== 'const') x.shape = pick(['sum', 'text', 'object', 'closure', 'default']);
    else if (what < 0.85) { const y = make(x.mod, at); names.splice(at, 0, y); if (x.kind !== 'const') x.uses.push(y.name); }
    else if (what < 0.93 && names.length > 4) { names.splice(at, 1); for (const y of names) y.uses = y.uses.filter((u) => u !== x.name); }
    else if (x.kind === 'fn') x.style = pick(['function', 'arrow', 'expression']);
  };
  return { files, change };
}

const own = createRequire(import.meta.url);
const open = async (dir, form) => { delete globalThis.fuseboard; delete globalThis[Symbol.for('fuseboard.core')]; return form === 'cjs' ? own(path.join(dir, 'src/main.js')) : load(dir, `src/main.${form === 'ts' ? 'ts' : 'js'}`); };
const answer = async (m) => { try { return JSON.stringify(await m.run()); } catch (e) { return `${e.name}: ${e.message}`; } };

export async function fuzz(count, first = 1, limit = 12) {
  const tally = { programs: 0, merges: 0, switchable: 0, states: 0, skipped: 0, wrong: [] };
  for (let seed = first; seed < first + count; seed++) {
    const r = random(seed), form = ['ts', 'js', 'cjs'][seed % 3];
    const p = program(r, form);
    const steps = [{ 'package.json': JSON.stringify({ name: 'x', type: form === 'cjs' ? 'commonjs' : 'module' }), ...p.files() }];
    for (let i = 0; i < 4; i++) { const was = JSON.stringify(p.files()); for (let k = 0; k < 20 && JSON.stringify(p.files()) === was; k++) p.change(); steps.push(p.files()); }
    const dir = repo(steps.map((s, i) => Object.fromEntries(Object.entries(s).filter(([f, t]) => t !== null || (i && Object.hasOwn(steps[i - 1], f) && steps[i - 1][f] !== null)))));
    const out = temp();
    let fuses;
    try { fuses = build(dir, out, { features: false }).board.fuses; } catch (e) { tally.wrong.push({ seed, form, why: 'could not weave', got: e.stack }); continue; }
    tally.programs++; tally.merges += 4; tally.switchable += fuses.filter((f) => !f.locked).length;
    const all = states(fuses);
    let it;
    try { it = await open(out, form); } catch (e) { tally.wrong.push({ seed, form, dir, out, why: 'does not load', got: e.message }); continue; }
    const board = globalThis.fuseboard;
    for (const on of all.slice(0, limit)) {
      const off = fuses.filter((f) => !f.locked && !on.has(f.id));
      const wt = path.join(temp(), 'was');
      git(dir, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
      try { for (const f of off.toReversed()) git(wt, 'revert', '--no-edit', f.sha); } catch { tally.skipped++; continue; }
      // Git can put lines back together into something that doesn't run. That is no measure of anything.
      const want = await open(wt, form).then(answer, () => 'Error');
      if (/^\w*Error/.test(want)) { tally.skipped++; continue; }
      for (const f of fuses) board?.set(f.id, on.has(f.id));
      const got = await answer(it);
      tally.states++;
      if (got !== want) tally.wrong.push({ seed, form, dir, out, off: off.map((f) => f.id), want, got });
    }
    if (!tally.wrong.some((w) => w.dir === dir)) fs.rmSync(dir, { recursive: true, force: true });
  }
  return tally;
}

if (process.argv[1] === import.meta.filename) {
  const t = await fuzz(Number(process.argv[2] ?? 60), Number(process.argv[3] ?? 1));
  console.log(`${t.programs} programs, ${t.switchable} of ${t.merges} merges switchable, ${t.states} settings compared with a real revert (${t.skipped} where git could not, or left broken code), ${t.wrong.length} wrong`);
  for (const w of t.wrong.slice(0, 6)) console.log(w);
  process.exit(t.wrong.length ? 1 : 0);
}
