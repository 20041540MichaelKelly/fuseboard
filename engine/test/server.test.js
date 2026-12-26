import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from '../dist/index.js';
import { repo, start, temp } from './helpers.js';

const main = (a, b) => `
import http from 'node:http';
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
function first() { return '${a}'; }
async function second(url: string) { ${b} }
async function handle(req: any, res: any) {
  try { const x = first(); await wait(req.url === '/slow' ? 400 : 0); res.end(x + await second(req.url)); }
  catch (e: any) { res.statusCode = 500; res.end(e.message); }
}
const server = http.createServer(handle);
server.listen(0, () => console.log('port ' + (server.address() as any).port));
`;

test('flips while running, and never halfway through a request', async () => {
  const out = temp();
  const { board: { fuses: manifest } } = build(repo([{ 'src/main.ts': main('old', "return 'old';") }, { 'src/main.ts': main('new', "return 'new';") }]), out);
  assert.equal(manifest.find((f) => f.type === 'merge').locked, null);
  const file = path.join(temp(), 'fuses.json');
  const app = await start(out, { FUSEBOARD: file });
  try {
    assert.equal(await app.get('/'), '200 newnew');
    await new Promise((r) => setTimeout(r, 750));
    const slow = app.get('/slow');
    fs.writeFileSync(file, '{"off":["1"]}');
    assert.equal(await slow, '200 newnew', 'the request that was under way keeps the version it began with');
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(await app.get('/'), '200 oldold');
    fs.writeFileSync(file, '{"off":[');
    await new Promise((r) => setTimeout(r, 1100));
    assert.equal(await app.get('/'), '200 oldold', 'a half-written file changes nothing');
  } finally { app.stop(); }
});

test('a merge that keeps crashing trips itself; one that fails for outside reasons does not', async () => {
  const out = temp();
  build(repo([
    { 'src/main.ts': main('a', "return 'fine';") },
    { 'src/main.ts': main('a', "return (undefined as any).total;") },
  ]), out);
  const app = await start(out, {});
  try {
    const seen = [];
    for (let i = 0; i < 5; i++) seen.push((await app.get('/')).slice(0, 3));
    assert.deepEqual(seen, ['500', '500', '500', '200', '200']);
    assert.match(app.log(), /#1 tripped: Cannot read properties of undefined/);
  } finally { app.stop(); }

  const out2 = temp();
  build(repo([{ 'src/main.ts': main('a', "return 'fine';") }, { 'src/main.ts': main('a', "throw new Error('card declined');") }]), out2);
  const app2 = await start(out2, {});
  try { for (let i = 0; i < 6; i++) assert.equal(await app2.get('/'), '500 card declined'); } finally { app2.stop(); }
});
