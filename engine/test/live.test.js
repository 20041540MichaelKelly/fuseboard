// Real copies of an app, listening to the real board. Needs Go, or FUSEBOARD_BOARD pointing at a built board.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import * as esbuild from 'esbuild';
import { build } from '../dist/index.js';
import { ROOT, repo, temp } from './helpers.js';

const main = (body) => `
import http from 'node:http';
async function hello() { ${body} }
export async function rating(): Promise<number[]> { const r = await fetch(process.env.RATINGS_URL + '/x'); return r.json(); }
async function handle(req: any, res: any) { try { res.end(await hello() + ' ' + JSON.stringify(await rating())); } catch (e: any) { res.statusCode = 500; res.end(e.message); } }
const server = http.createServer(handle);
server.listen(0, () => console.log('port ' + (server.address() as any).port));
`;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 5000) => { const end = Date.now() + ms; for (;;) { if (await f()) return; if (Date.now() > end) throw new Error('gave up waiting for ' + f); await wait(20); } };
const have = process.env.FUSEBOARD_BOARD || spawnSync('go', ['version']).status === 0;

test('several copies of an app follow one board', { skip: !have && 'Go is not installed' }, async (t) => {
  const dir = temp();
  let bin = process.env.FUSEBOARD_BOARD;
  if (!bin) { bin = path.join(dir, 'board'); execFileSync('go', ['build', '-o', bin, './cmd/fuseboard-board'], { cwd: path.join(ROOT, '../board') }); }
  const tokens = path.join(dir, 'tokens.json');
  const token = (name, role) => execFileSync(bin, ['token', '-tokens', tokens, name, role, 'shop/*'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  const una = token('Una', 'operator'), app = token('shop', 'app'), ci = token('ci', 'publisher');
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const base = `http://127.0.0.1:${port}/v1/boards/shop/production`;
  const boardUp = async () => { const b = spawn(bin, ['-listen', `127.0.0.1:${port}`, '-data', path.join(dir, 'data'), '-tokens', tokens], { stdio: 'ignore' }); await until(() => fetch(`http://127.0.0.1:${port}/readyz`).then((r) => r.ok, () => false)); return b; };
  let board = await boardUp();
  let answering = true;
  const ratings = http.createServer((_, res) => { if (answering) res.end('[5]'); else { res.statusCode = 502; res.end(); } });
  await new Promise((ok) => ratings.listen(0, '127.0.0.1', ok));

  const out = temp();
  build(repo([{ 'src/main.ts': main("return 'old';") }, { 'src/main.ts': main("return 'new';") }, { 'src/main.ts': main("return (undefined as any).total;") }]), out);
  execFileSync('node', [path.join(ROOT, 'dist/cli.js'), 'publish', base], { cwd: out, env: { ...process.env, FUSEBOARD_TOKEN: ci } });
  const file = path.join(out, 'server.mjs');
  await esbuild.build({ entryPoints: [path.join(out, 'src/main.ts')], bundle: true, format: 'esm', platform: 'node', outfile: file, logLevel: 'error' });
  const copies = [];
  const start = async () => {
    const child = spawn('node', [file], { env: { ...process.env, FUSEBOARD: base, FUSEBOARD_TOKEN: app, FUSEBOARD_FALLBACK: path.join(dir, 'spare.json'), RATINGS_URL: `http://127.0.0.1:${ratings.address().port}` }, stdio: ['ignore', 'pipe', 'ignore'] });
    copies.push(child);
    const p = await new Promise((ok) => child.stdout.on('data', (d) => { const m = String(d).match(/port (\d+)/); if (m) ok(m[1]); }));
    return async () => { const r = await fetch(`http://127.0.0.1:${p}`); return `${r.status} ${await r.text()}`; };
  };
  const flip = (id, on) => fetch(base + '/switch', { method: 'POST', headers: { authorization: `Bearer ${una}` }, body: JSON.stringify({ id, on }) }).then((r) => assert.equal(r.status, 200));
  const look = () => fetch(base, { headers: { authorization: `Bearer ${una}` } }).then((r) => r.json());
  try {
    const one = await start(), two = await start();
    for (let i = 0; i < 3; i++) assert.match(await one(), /^500/);
    await until(async () => (await two()) === '200 new [5]');
    assert.match((await look()).tripped['2'], /Cannot read properties/);

    const times = [];
    for (let i = 0; i < 20; i++) {
      const on = i % 2 === 1, want = on ? '200 new [5]' : '200 old [5]';
      const from = performance.now();
      await flip('1', on);
      while ((await two()) !== want) if (performance.now() - from > 3000) throw new Error('it never changed');
      times.push(performance.now() - from);
    }
    times.sort((a, b) => a - b);
    t.diagnostic(`from flipping to a running copy answering differently: ${times[10].toFixed(0)} ms typically, ${times[19].toFixed(0)} ms at worst, on one machine`);

    answering = false;
    for (let i = 0; i < 4; i++) await two();
    assert.equal(await two(), '200 new []');
    await until(async () => Object.keys((await look()).resting).length === 1);
    answering = true;

    await flip('1', false);
    await until(async () => (await one()).startsWith('200 old'));
    board.kill('SIGKILL');
    await wait(300);
    assert.match(await one(), /^200 old/, 'the board is gone and nothing changes');
    const three = await start();
    assert.match(await three(), /^200 old/, 'even a new copy starts from the last settings');
    board = await boardUp();
    await flip('1', true);
    await until(async () => (await one()).startsWith('200 new') && (await three()).startsWith('200 new'), 20_000);
    assert.match(execFileSync(bin, ['verify', '-data', path.join(dir, 'data')], { encoding: 'utf8' }), /are as they were written/);
  } finally { copies.forEach((c) => c.kill()); board.kill(); ratings.close(); }
});
