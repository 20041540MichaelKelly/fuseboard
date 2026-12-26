// Weaves this app, builds it with Next.js itself, starts it, and flips things while it runs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from '../../engine/dist/index.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'next-'));
const repo = path.join(tmp, 'repo'), out = path.join(tmp, 'woven'), state = path.join(tmp, 'fuses.json');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

fs.cpSync(here, repo, { recursive: true, filter: (f) => !/node_modules|\.next|next-env|check\.mjs|tsbuildinfo/.test(path.relative(here, f)) });
const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { stdio: 'pipe' });
git('init', '-q', '-b', 'main'); git('add', '-A'); git('commit', '-q', '-m', 'Start');
const edit = (f, a, b) => { const t = fs.readFileSync(path.join(repo, f), 'utf8'); assert.ok(t.includes(a)); fs.writeFileSync(path.join(repo, f), t.replace(a, b)); };
edit('components/Counter.tsx', 'How many would you like?', 'How many shall we send?');
git('commit', '-qam', 'Friendlier question (#1)');
edit('app/about/page.tsx', '<h1>About us</h1>', '<h1>Who we are</h1>');
git('commit', '-qam', 'Rename the about page (#2)');
edit('lib/actions.ts', '/about?welcome=', '/about?hello=');
git('commit', '-qam', 'Say hello instead (#3)');
edit('app/about/page.tsx', "redirect(`/products/${form.get('id')}`)", "redirect(`/products/${form.get('id')}?found`)");
git('commit', '-qam', 'Mark what was searched for (#4)');
fs.symlinkSync(path.join(here, 'node_modules'), path.join(repo, 'node_modules'));

const { board } = build(repo, out);
fs.cpSync(path.join(here, 'node_modules'), path.join(out, 'node_modules'), { recursive: true });
console.log(board.fuses.map((f) => `${f.id}${f.locked ? ' (fixed: ' + f.locked + ')' : ''}`).join('\n'));
try { execFileSync('node', ['node_modules/next/dist/bin/next', 'build'], { cwd: out, encoding: 'utf8', stdio: 'pipe', env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1' } }); } catch (e) { console.error(e.stdout, e.stderr); process.exit(1); }

let answering = true;
const reviews = http.createServer((_, res) => { if (!answering) { res.statusCode = 503; return res.end(); } res.setHeader('content-type', 'application/json'); res.end('["Warm","Worth it"]'); });
await new Promise((ok) => reviews.listen(0, '127.0.0.1', ok));
fs.writeFileSync(state, '{"off":[]}');
const app = spawn('node', ['node_modules/next/dist/bin/next', 'start', '-p', '0', '-H', '127.0.0.1'], { cwd: out, env: { ...process.env, FUSEBOARD: state, REVIEWS_URL: `http://127.0.0.1:${reviews.address().port}`, NEXT_TELEMETRY_DISABLED: '1' } });
let log = '';
app.stderr.on('data', (d) => { log += d; });
const base = await new Promise((ok, no) => { app.stdout.on('data', (d) => { log += d; const m = log.match(/http:\/\/127\.0\.0\.1:\d+/); if (m) ok(m[0]); }); app.on('exit', () => no(new Error(log))); });
const get = async (p) => { const r = await fetch(base + p); return { status: r.status, text: (await r.text()).replace(/<!-- -->/g, '') }; };
const seen = (html) => html.replace(/<script[^]*?<\/script>/g, '');
const flip = async (...off) => { fs.writeFileSync(state, JSON.stringify({ off })); await wait(1200); };
let failed = null;
try {
  let page = await get('/products/7');
  assert.match(seen(page.text), /Reviews.*Warm.*Worth it.*End of page/s);
  assert.match(seen(page.text), /How many shall we send/);
  assert.deepEqual(JSON.parse((await get('/.fuseboard/state')).text), { off: [], tripped: [] });

  const section = board.fuses.find((f) => f.kind === 'section' && /Reviews/.test(f.detail)).id;
  await flip(section, '1');
  page = await get('/products/7');
  assert.equal(page.status, 200);
  assert.doesNotMatch(seen(page.text), /Warm/);
  assert.match(seen(page.text), /How many would you like/);
  assert.match(seen(page.text), /End of page/);

  await flip('page-products-id');
  page = await get('/products/7');
  assert.match(seen(page.text), /closed for the moment/);
  assert.match((await get('/about')).text, /Who we are/);

  await flip('endpoint-get-api-stock');
  assert.equal((await get('/api/stock')).status, 503);
  await flip();
  assert.equal((await get('/api/stock')).status, 200);
  assert.equal((await get('/products/missing')).status, 404, 'not-found still means not found');

  await flip('2');
  assert.match((await get('/about')).text, /About us/, 'a page drawn at build time changes too');
  await flip();
  assert.match((await get('/about')).text, /Who we are/);
  assert.equal((await fetch(base + '/fuseboard-refresh', { method: 'POST' })).status, 404, 'nobody outside can empty the cache');

  // A form, sent the way a browser does before any script has loaded.
  const send = async (page = '/products/7', fields = { email: 'una@example.com' }) => {
    const id = (await get(page)).text.match(/name="(\$ACTION_ID_\w+)"/)[1];
    const form = new FormData();
    for (const [k, v] of Object.entries({ [id]: '', ...fields })) form.set(k, v);
    const r = await fetch(base + page, { method: 'POST', body: form, redirect: 'manual', headers: { origin: base } });
    return `${r.status} ${r.headers.get('location') ?? ''}`;
  };
  assert.equal(await send(), '303 /about?hello=una%40example.com');
  assert.equal(await send('/about', { id: '7' }), '303 /products/7?found', 'one written inside a page works too');
  await flip('3', '4');
  assert.equal(await send('/about', { id: '7' }), '303 /products/7');
  assert.equal(await send(), '303 /about?welcome=una%40example.com', 'a server action follows its merge');
  await flip('endpoint-subscribe');
  assert.match(await send(), /^500/, 'and can be switched off');
  await flip();
  assert.equal(await send(), '303 /about?hello=una%40example.com');

  answering = false;
  for (let i = 0; i < 4; i++) { page = await get('/products/7'); assert.equal(page.status, 200); assert.match(seen(page.text), /End of page/); assert.doesNotMatch(seen(page.text), /Warm/); }
  console.log('Next.js', JSON.parse(fs.readFileSync(path.join(here, 'node_modules/next/package.json'))).version, 'ok');
  if (process.env.HOLD) { answering = true; console.log(JSON.stringify({ base, state, section })); await new Promise(() => {}); }
} catch (e) { failed = e; console.error(e.message, '\n', log.slice(-3000)); }
app.kill(); reviews.close();
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
