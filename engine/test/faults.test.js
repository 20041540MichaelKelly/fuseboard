// What happens when things go wrong around the switches themselves: a board that is away, a trip nobody heard about, a call that never ends.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as esbuild from 'esbuild';
import { build } from '../dist/index.js';
import { load, repo, start, temp, until, wait } from './helpers.js';

const app = (body, more = '') => `
import http from 'node:http';
async function hello() { ${body} }
${more}
async function handle(req: any, res: any) { try { res.end(await hello()); } catch (e: any) { res.statusCode = 500; res.end(e.message); } }
const server = http.createServer(handle);
server.listen(0, () => console.log('port ' + (server.address() as any).port));
`;
const crashing = () => { const out = temp(); build(repo([{ 'src/main.ts': app("return 'old';") }, { 'src/main.ts': app('return (undefined as any).total;') }]), out); return out; };

/** Stands in for the board, so a test can decide exactly when it answers and what it says. */
async function fakeBoard() {
  let state = { rev: 1, off: [], tripped: {} };
  const feeds = new Set(), reports = [];
  const b = { deaf: false, reports, feeds };
  const say = (res) => res.write(`data: ${JSON.stringify(state)}\n\n`);
  const server = http.createServer((req, res) => {
    if (req.url.endsWith('/events')) { res.writeHead(200, { 'content-type': 'text/event-stream' }); say(res); feeds.add(res); res.on('close', () => feeds.delete(res)); return; }
    let body = '';
    req.on('data', (d) => (body += d)).on('end', () => {
      if (b.deaf) { req.socket.destroy(); return; }
      const r = JSON.parse(body); reports.push(r);
      if (r.event === 'trip') { state = { ...state, rev: state.rev + 1, tripped: { ...state.tripped, [r.id]: r.message } }; for (const f of feeds) say(f); }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ rev: state.rev }));
    });
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  b.url = `http://127.0.0.1:${server.address().port}/v1/boards/a/b`;
  b.set = (s) => { state = { ...state, ...s, rev: state.rev + 1 }; for (const f of feeds) say(f); };
  b.stop = () => { server.closeAllConnections(); server.close(); };
  return b;
}

test('a trip lasts when the settings come from a file', async () => {
  const file = path.join(temp(), 'fuses.json');
  fs.writeFileSync(file, '{"off":[],"tripped":{}}');
  const it = await start(crashing(), { FUSEBOARD: file });
  try {
    for (let i = 0; i < 3; i++) await it.get('/');
    assert.equal(await it.get('/'), '200 old');
    await wait(2300);
    assert.equal(await it.get('/'), '200 old', 'reading the same file again changes nothing');
    fs.writeFileSync(file, '{"off":[],"tripped":{}} ');
    await until(async () => (await it.get('/')).startsWith('500'));
  } finally { it.stop(); }
});

test('a trip the board never heard about is kept, and told again', async () => {
  const board = await fakeBoard();
  const it = await start(crashing(), { FUSEBOARD: board.url });
  try {
    await until(() => board.feeds.size === 1);
    board.deaf = true;
    for (let i = 0; i < 3; i++) await it.get('/');
    assert.equal(await it.get('/'), '200 old');
    board.set({ off: ['something-else'] });
    await wait(200);
    assert.equal(await it.get('/'), '200 old', 'news about something else does not undo it');
    board.deaf = false;
    await until(() => board.reports.some((r) => r.event === 'trip'), 8000);
    board.set({ tripped: {} });
    await until(async () => (await it.get('/')).startsWith('500'));
  } finally { it.stop(); board.stop(); }
});

test('a script that has done its work ends, with the board still on the line', async () => {
  const board = await fakeBoard();
  const out = temp();
  build(repo([{ 'src/main.ts': "function hello() { return 'old'; }\nconsole.log(hello());\n" }, { 'src/other.ts': "export const rates = async () => (await fetch('https://api.rates.example.com/x')).json();\n", 'src/main.ts': "import { rates } from './other';\nfunction hello() { return 'old'; }\nif (process.env.NEVER) void rates();\nsetTimeout(() => console.log(hello()), 300);\n" }]), out);
  const file = path.join(temp(), 'job.mjs');
  await esbuild.build({ entryPoints: [path.join(out, 'src/main.ts')], bundle: true, format: 'esm', platform: 'node', outfile: file, logLevel: 'error' });
  const child = spawn('node', [file], { env: { ...process.env, FUSEBOARD: board.url } });
  try {
    const code = await Promise.race([new Promise((ok) => child.on('exit', ok)), wait(5000).then(() => 'still running')]);
    assert.equal(code, 0);
  } finally { child.kill(); board.stop(); }
});

test('a timer started by a request still follows the switches', async () => {
  const out = temp();
  build(repo([{ 'src/jobs/main.ts': '' , 'src/main.ts': app("if (!on) { on = true; setInterval(tick, 20); } return String(ticks);", 'let on = false, ticks = 0;\nfunction tick() { ticks += rate(); }\nfunction rate() { return 1; }') }, { 'src/main.ts': app("if (!on) { on = true; setInterval(tick, 20); } return String(ticks);", 'let on = false, ticks = 0;\nfunction tick() { ticks += rate(); }\nfunction rate() { return 1000000; }') }]), out);
  const file = path.join(temp(), 'fuses.json');
  const it = await start(out, { FUSEBOARD: file });
  try {
    await it.get('/'); await wait(100);
    fs.writeFileSync(file, '{"off":["1"]}');
    await wait(1200);
    const a = Number((await it.get('/')).slice(4)); await wait(200);
    const b = Number((await it.get('/')).slice(4));
    assert.ok(b > a && b - a < 1000000, `it was still running the new code: ${a} then ${b}`);
  } finally { it.stop(); }
});

const fresh = async (source, config) => {
  delete globalThis.fuseboard; delete globalThis[Symbol.for('fuseboard.core')];
  const out = temp();
  const { board } = build(repo([{ 'src/main.ts': source, ...(config && { 'fuseboard.json': JSON.stringify(config) }) }]), out);
  return { board, app: await load(out, 'src/main.ts') };
};

test('a service that takes the test call and never answers does not stay switched off for ever', async (t) => {
  const { app: it } = await fresh("export async function stars(): Promise<number[]> { return (await fetch('https://api.ratings.example.com/x')).json(); }\n");
  const real = globalThis.fetch;
  let mode = 'down', calls = 0;
  globalThis.fetch = async () => { calls++; if (mode === 'down') throw new TypeError('fetch failed'); if (mode === 'hang') return new Promise(() => {}); return Response.json([5]); };
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  try {
    for (let i = 0; i < 3; i++) await assert.rejects(it.stars());
    assert.deepEqual(await it.stars(), []);
    mode = 'hang'; t.mock.timers.tick(16_000);
    void it.stars();
    await wait(5);
    assert.deepEqual(await it.stars(), [], 'only one call goes through at a time');
    mode = 'up'; t.mock.timers.tick(400_000);
    assert.deepEqual(await it.stars(), [5]);
    assert.equal(calls, 5);
  } finally { globalThis.fetch = real; t.mock.timers.reset(); }
});

test('switching off a job leaves callers something to wait on, whatever they pass it', async () => {
  const { board, app: it } = await fresh("const cron = { schedule(at: string, fn: any) { return fn; } };\nasync function sweep(what: string) { return 'swept ' + what; }\nexport const job = cron.schedule('* * * * *', sweep);\nconst app: any = { get(p: string, fn: any) { return fn; } };\nexport const route = app.get('/x', async (what: any) => what);\n");
  assert.equal(await it.job('floor'), 'swept floor');
  for (const f of board.fuses) globalThis.fuseboard.set(f.id, false);
  assert.equal(typeof it.job('floor')?.then, 'function', 'schedulers often add .catch() to what a job returns');
  assert.equal((await it.route('a plain string')).status, 503);
});

test('a burst of failures counts as one outage, not fifty', async (t) => {
  const { app: it } = await fresh("export async function stars(): Promise<number[]> { return (await fetch('https://api.ratings.example.com/x')).json(); }\n");
  const real = globalThis.fetch;
  let up = false;
  globalThis.fetch = async () => { await wait(1); if (!up) throw new TypeError('fetch failed'); return Response.json([5]); };
  t.mock.timers.enable({ apis: ['Date'], now: 1e12 });
  try {
    await Promise.allSettled(Array.from({ length: 50 }, () => it.stars()));
    assert.deepEqual(await it.stars(), []);
    up = true; t.mock.timers.tick(15_001);
    assert.deepEqual(await it.stars(), [5], 'it is tried again after 15 seconds, however many calls failed at once');
  } finally { globalThis.fetch = real; t.mock.timers.reset(); }
});

test('a time limit is on the answer starting, not on reading all of it', async () => {
  const slow = http.createServer((req, res) => { if (req.url === '/never') return; res.writeHead(200); res.write('[5'); setTimeout(() => res.end(']'), 400); });
  await new Promise((ok) => slow.listen(0, '127.0.0.1', ok));
  const real = globalThis.fetch, at = `http://127.0.0.1:${slow.address().port}`;
  globalThis.fetch = (to, init) => real(new Request(String(to.url ?? to).replace('https://api.ratings.example.com', at), to instanceof Request ? to : undefined), init);
  try {
    const { app: it } = await fresh("export const stars = async (p: string, signal?: any): Promise<number[]> => (await fetch(`https://api.ratings.example.com/${p}`, signal && { signal })).json();\nexport const asked = async (r: Request) => (await fetch('https://api.ratings.example.com' as any && r)).json();\n", { timeouts: { 'supplier-example': 150 } });
    assert.deepEqual(await it.stars('slow'), [5]);
    await assert.rejects(it.stars('never'), { name: 'TimeoutError' });
  } finally { globalThis.fetch = real; slow.closeAllConnections(); slow.close(); }
});

test('what a browser switched off for itself stays off when it next hears from the server', async () => {
  await fresh("export const x = 1;\nconst cron = { schedule(at: string, fn: any) { return fn; } };\nexport const job = cron.schedule('* * * * *', async function sweep() { return 1; });\n");
  const { set, status, trip, apply } = globalThis.fuseboard;
  const [{ id }] = status();
  trip(id, new TypeError('boom'));
  apply({ off: [], tripped: [] });
  assert.equal(status()[0].on, false);
  apply({ off: [id], tripped: [] }); apply({ off: [], tripped: [] });
  assert.equal(status()[0].on, true, 'once a person has flipped it, that is what counts');
  trip(id, new TypeError('boom')); set(id, true); apply({ off: [], tripped: [] });
  assert.equal(status()[0].on, true);
});
