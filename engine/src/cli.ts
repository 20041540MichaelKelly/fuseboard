#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseArgs } from 'node:util';
import { build, read, type BoardFile } from './index.js';
import type { FeatureFuse, Fuse } from './types.js';

const HELP = `
fuseboard: reads a codebase, finds its features, and gives each one a switch

  fuseboard                       look around this repo and say what it found (reads only)
  fuseboard report --out r.html   the same, as a page you can send to someone
  fuseboard weave --out build     write a copy with the switches in it; run your usual build there
  fuseboard weave --in-place      the same, over this checkout (for CI and Docker)
  fuseboard publish URL           tell a board what this build contains (uses FUSEBOARD_TOKEN)
  fuseboard off ID, on ID         flip a switch in a local fuses.json
  fuseboard board                 run the board here, if fuseboard-board is installed

  --last 20         how many merges stay switchable, or --days 14
  --no-merges       features only          --no-features     merges only
  --state FILE      default fuses.json     --json            print the survey as JSON
`;

const { values: o, positionals: [cmd = 'survey', arg] } = parseArgs({ allowPositionals: true, allowNegative: true, options: {
  last: { type: 'string', default: '20' }, days: { type: 'string', default: '0' }, out: { type: 'string' }, 'in-place': { type: 'boolean' }, json: { type: 'boolean' },
  merges: { type: 'boolean', default: true }, features: { type: 'boolean', default: true }, state: { type: 'string', default: 'fuses.json' }, manifest: { type: 'string' }, help: { type: 'boolean', short: 'h' },
} });
interface State { off: string[]; tripped: Record<string, string> }

const fail = (m: string): never => { console.error(m); process.exit(1); };
const readState = (): State => {
  if (!fs.existsSync(o.state)) return { off: [], tripped: {} };
  try { return { off: [], tripped: {}, ...JSON.parse(fs.readFileSync(o.state, 'utf8')) as Partial<State> }; } catch (e) { return fail(`${o.state} is not readable: ${(e as Error).message}`); }
};
const boardFile = (): BoardFile => {
  const f = [o.manifest, '.fuseboard/board.json', 'build/.fuseboard/board.json'].find((x): x is string => !!x && fs.existsSync(x));
  return f ? JSON.parse(fs.readFileSync(f, 'utf8')) as BoardFile : fail('Nothing has been woven here yet. Run fuseboard weave first, or pass --manifest.');
};

const KINDS: [FeatureFuse['kind'], string][] = [['page', 'pages'], ['section', 'parts of pages'], ['endpoint', 'endpoints'], ['job', 'jobs'], ['supplier', 'outside services'], ['store', 'data stores']];

function show(b: BoardFile): void {
  const features = b.fuses.filter((f): f is FeatureFuse => f.type === 'feature');
  const name = (id: string): string => b.fuses.find((f) => f.id === id)?.name ?? id;
  const some = (ids: string[]): string => ids.slice(0, 3).map(name).join(', ') + (ids.length > 3 ? ` and ${ids.length - 3} more` : '');
  console.log(`\n${b.app.name}: ${b.app.files} files, ${b.app.lines.toLocaleString('en')} lines`);
  if (features.length) console.log(`Found ${KINDS.map(([k, w]) => [features.filter((f) => f.kind === k).length, w] as const).filter(([n]) => n).map(([n, w]) => `${n} ${w}`).join(', ')}.`);
  for (const circuit of [...new Set(features.map((f) => f.circuit))].sort()) {
    console.log(`\n${circuit}`);
    for (const f of features.filter((x) => x.circuit === circuit)) {
      console.log(`  ${f.locked ? 'fixed ' : 'switch'}  ${f.name.padEnd(30)} ${f.id}`);
      if (f.locked) console.log(`          ${f.locked}`);
      if (f.takesDown.length) console.log(`          if it stops answering today, it takes down: ${some(f.takesDown)}`);
    }
  }
  const merges = b.fuses.filter((f) => f.type === 'merge');
  if (merges.length) console.log('\nRecent merges');
  for (const f of merges) {
    console.log(`  ${f.locked ? 'fixed ' : 'switch'}  ${f.label.padEnd(9)} ${f.name}`);
    if (f.locked) console.log(`          ${f.locked}`);
    for (const n of f.needs) { const l = merges.find((x) => x.id === n)?.label ?? n; console.log(`          goes off with ${l}: ${(f.why[n] ?? '').replace(/\bit\b/, l)}`); }
  }
  const can = (list: Fuse[]): string => `${list.filter((f) => !f.locked).length} of ${list.length}`;
  console.log(`\n${can(features)} features and ${can(merges)} recent merges can be switched.`);
}

async function main(): Promise<void> {
  const state = readState();
  const opts = { last: Number(o.last), days: Number(o.days), keep: [...state.off, ...Object.keys(state.tripped)], merges: o.merges, features: o.features };
  if (o.help || cmd === 'help') return console.log(HELP);
  switch (cmd) {
    case 'survey': case 'list': { const { board } = read(process.cwd(), opts); if (o.json) console.log(JSON.stringify(board, null, 2)); else show(board); return; }
    case 'report': {
      const { board } = read(process.cwd(), opts);
      const ui = path.join(path.dirname(fileURLToPath(import.meta.url)), 'ui');
      const out = o.out ?? 'fuseboard-report.html';
      // Nothing in the data can end the script block early.
      const data = JSON.stringify(board).replace(/</g, '\\u003c');
      fs.writeFileSync(out, fs.readFileSync(path.join(ui, 'report.html'), 'utf8').replace('/*BOARD.CSS*/', () => fs.readFileSync(path.join(ui, 'board.css'), 'utf8')).replace('/*BOARD.JS*/', () => fs.readFileSync(path.join(ui, 'board.js'), 'utf8').replace(/^export /gm, '')).replace('/*DATA*/null', () => data));
      return console.log(`Wrote ${out}. It is one file, and it loads nothing from the internet.`);
    }
    case 'weave': {
      if (!o.out && !o['in-place']) fail('Say where: --out build, or --in-place inside CI or Docker.');
      const { board, files, install } = build(process.cwd(), o['in-place'] ? '.' : o.out!, opts);
      show(board);
      return console.log(`${files.size} files were rewritten in the copy. Yours are untouched${o['in-place'] ? ' in git' : ''}.${install ? `\nInstall packages in ${o.out} before you build it. Next.js won't share the ones you have.` : ''}`);
    }
    case 'publish': {
      if (!arg) fail('Say which board, for example https://fuses.example.com/v1/boards/shop/production');
      const r = await fetch(`${arg!.replace(/\/$/, '')}/manifest`, { method: 'PUT', headers: { 'content-type': 'application/json', ...(process.env['FUSEBOARD_TOKEN'] && { authorization: `Bearer ${process.env['FUSEBOARD_TOKEN']}` }) }, body: JSON.stringify(boardFile()) });
      if (!r.ok) fail(`The board said no (${r.status}): ${await r.text()}`);
      return console.log('The board knows about this build.');
    }
    case 'on': case 'off': {
      const { fuses } = boardFile();
      const id = (arg ?? '').replace('#', '');
      const f = fuses.find((x) => x.id === id) ?? fail(`There is no switch called ${arg ?? '(nothing)'}.`);
      if (f.locked) fail(`${f.name} can't be switched: it ${f.locked}.`);
      state.off = state.off.filter((x) => x !== id);
      delete state.tripped[id];
      if (cmd === 'off') state.off.push(id);
      fs.writeFileSync(o.state + '.tmp', JSON.stringify(state, null, 2) + '\n');
      fs.renameSync(o.state + '.tmp', o.state);
      const along = fuses.filter((x) => x.needs.includes(id)).map((x) => x.label);
      return console.log(`${f.name} is ${cmd}.${cmd === 'off' && along.length ? ` ${along.join(', ')} went off with it.` : ''}`);
    }
    case 'board': {
      const r = spawnSync('fuseboard-board', process.argv.slice(3), { stdio: 'inherit' });
      if (r.error) fail('The board is a separate program. Install it with:\n  go install github.com/20041540MichaelKelly/fuseboard/board/cmd/fuseboard-board@latest');
      process.exit(r.status ?? 1);
    }
    // eslint-disable-next-line no-fallthrough
    default: fail(`${cmd} isn't something this can do.\n${HELP}`);
  }
}
main().catch((e: Error & { stderr?: unknown }) => fail(e.stderr ? String(e.stderr).trim() : e.message));
