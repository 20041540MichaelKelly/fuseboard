// The same small server, written and built every way people do it. Each has to start, trip its bad merge and follow a switch.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { build } from '../dist/index.js';
import { ROOT, repo, temp, until } from './helpers.js';

const tsc = (dir, ...args) => { try { execFileSync('node', [path.join(ROOT, 'node_modules/typescript/lib/tsc.js'), ...args], { cwd: dir, encoding: 'utf8', stdio: 'pipe' }); } catch (e) { throw new Error('tsc said:\n' + e.stdout); } };

// One app in CommonJS and one in modules. Merge 1 is fine, merge 2 crashes, merge 3 moves something between files.
const cjs = {
  start: {
    'package.json': '{"name":"shop"}',
    'src/limits.js': "const LIMIT = 10;\nmodule.exports = { LIMIT };\n",
    'src/lib/names.js': "function shout(s) { return s.toUpperCase(); }\nconst quiet = (s) => s.toLowerCase();\nmodule.exports = { shout, quiet };\n",
    'src/lib/rates.js': "const rates = async () => { const r = await fetch(process.env.RATES_URL); return r.json(); };\nexports.rates = rates;\n",
    'src/services/index.js': "module.exports.greeter = require('./greeter');\n",
    'src/services/greeter.js': "'use strict';\nconst { shout } = require('../lib/names');\nconst greet = (who) => shout('hi ' + who);\nconst total = () => 'total 1';\nmodule.exports = { greet, total };\n",
    'src/router.js': "const http = require('node:http');\nconst { greeter } = require('./services');\nconst routes = {};\nconst router = { get(p, fn) { routes[p] = fn; } };\nrouter.get('/greet', (req, res) => { res.end(greeter.greet('una')); });\nrouter.get('/total', (req, res) => { res.end(greeter.total()); });\nrouter.serve = () => http.createServer((req, res) => { try { routes[req.url](req, res); } catch (e) { res.statusCode = 500; res.end(e.message); } });\nmodule.exports = router;\n",
    'src/main.js': "const router = require('./router');\nconst { rates } = require('./lib/rates');\nconst { LIMIT } = require('./limits');\nif (LIMIT < 0) void rates();\nconst server = router.serve();\nserver.listen(0, () => console.log('port ' + server.address().port));\n",
  },
  one: { 'src/services/greeter.js': "'use strict';\nconst { quiet } = require('../lib/names');\nconst greet = (who) => quiet('HELLO ' + who);\nconst total = () => 'total 1';\nmodule.exports = { greet, total };\n" },
  two: { 'src/services/greeter.js': "'use strict';\nconst { quiet } = require('../lib/names');\nconst greet = (who) => quiet('HELLO ' + who);\nconst total = () => { const basket = undefined; return 'total ' + basket.size; };\nmodule.exports = { greet, total };\n" },
};
const esm = (ext, types) => {
  const t = (s) => (types ? s : s.replace(/: (?:Record<string, any>|string|any)(?=[,)= ])/g, '').replace(/ as any/g, ''));
  const greeter = (use, greet, total) => t(`import { ${use} } from '../lib/names${ext}';\nexport const greet = (who: string) => ${greet};\nexport const total = () => ${total};\n`);
  const at = types ? 'ts' : 'js';
  return {
    start: {
      [`src/lib/names.${at}`]: t("export function shout(s: string) { return s.toUpperCase(); }\nexport const quiet = (s: string) => s.toLowerCase();\n"),
      [`src/services/greeter.${at}`]: greeter('shout', "shout('hi ' + who)", "'total 1'"),
      [`src/main.${at}`]: t(`import http from 'node:http';\nimport { greet, total } from './services/greeter${ext}';\nconst routes: Record<string, any> = {};\nconst router = { get(p: string, fn: any) { routes[p] = fn; } };\nrouter.get('/greet', (req: any, res: any) => { res.end(greet('una')); });\nrouter.get('/total', (req: any, res: any) => { res.end(total()); });\nconst server = http.createServer((req: any, res: any) => { try { routes[req.url](req, res); } catch (e: any) { res.statusCode = 500; res.end((e as any).message); } });\nserver.listen(0, () => console.log('port ' + (server.address() as any).port));\n`).replace(/catch \(e: any\)/, types ? 'catch (e: any)' : 'catch (e)'),
    },
    one: { [`src/services/greeter.${at}`]: greeter('quiet', "quiet('HELLO ' + who)", "'total 1'") },
    two: { [`src/services/greeter.${at}`]: greeter('quiet', "quiet('HELLO ' + who)", "{ const basket = undefined as any; return 'total ' + basket.size; }") },
  };
};
const conf = (compilerOptions, more = {}) => JSON.stringify({ compilerOptions: { target: 'ES2022', strict: true, skipLibCheck: true, typeRoots: [path.join(ROOT, 'node_modules/@types')], types: ['node'], outDir: 'dist', ...compilerOptions }, ...more });

const WAYS = {
  'CommonJS, run as it is': { app: cjs, run: 'src/main.js' },
  'modules, run as they are': { app: esm('.js', false), files: { 'package.json': '{"name":"shop","type":"module"}' }, run: 'src/main.js' },
  'TypeScript to CommonJS': { app: esm('', true), files: { 'package.json': '{"name":"shop","scripts":{"build":"tsc"}}', 'tsconfig.json': conf({ module: 'commonjs', esModuleInterop: true, rootDir: 'src', declaration: true }) }, tsc: [], run: 'dist/main.js' },
  'TypeScript to CommonJS, with code outside src': { app: esm('', true), files: { 'package.json': '{"name":"shop","scripts":{"build":"tsc"}}', 'tsconfig.json': conf({ module: 'commonjs', esModuleInterop: true }), 'tools/seed.ts': 'export const seed = 1;\n' }, tsc: [], run: 'dist/src/main.js' },
  'TypeScript to CommonJS, no outDir': { app: esm('', true), files: { 'package.json': '{"name":"shop","scripts":{"build":"tsc"}}', 'tsconfig.json': conf({ module: 'commonjs', esModuleInterop: true, outDir: undefined }) }, tsc: [], run: 'src/main.js' },
  'TypeScript to modules': { app: esm('.js', true), files: { 'package.json': '{"name":"shop","type":"module","scripts":{"build":"tsc"}}', 'tsconfig.json': conf({ module: 'nodenext', rootDir: 'src' }) }, tsc: [], run: 'dist/main.js' },
  ...(process.features.typescript && { 'TypeScript, run by Node as it is': { app: esm('.ts', true), files: { 'package.json': '{"name":"shop","type":"module"}', 'tsconfig.json': conf({ module: 'nodenext', noEmit: true, allowImportingTsExtensions: true, outDir: undefined }) }, run: 'src/main.ts' } }),
  'TypeScript with a separate build config': { app: esm('', true), files: { 'package.json': '{"name":"shop","scripts":{"build":"tsc -p tsconfig.build.json"}}', 'tsconfig.json': conf({ module: 'commonjs', esModuleInterop: true, noEmit: true }), 'tsconfig.build.json': JSON.stringify({ extends: './tsconfig.json', compilerOptions: { noEmit: false, outDir: 'out' }, include: ['src'] }) }, tsc: ['-p', 'tsconfig.build.json'], run: 'out/main.js' },
};

for (const [name, way] of Object.entries(WAYS)) {
  test(name, async () => {
    const out = temp();
    const { board } = build(repo([{ ...way.app.start, ...way.files }, way.app.one, way.app.two]), out);
    assert.deepEqual(board.fuses.filter((f) => f.type === 'merge').map((f) => [f.id, f.locked, f.needs]), [['1', null, []], ['2', null, []]]);
    if (way.tsc) tsc(out, ...way.tsc);
    const file = path.join(temp(), 'fuses.json');
    const child = spawn('node', [path.join(out, way.run)], { env: { ...process.env, FUSEBOARD: file, NODE_OPTIONS: '' } });
    let log = '';
    child.stderr.on('data', (d) => (log += d));
    try {
      const port = await new Promise((ok, no) => { child.stdout.on('data', (d) => { const m = String(d).match(/port (\d+)/); if (m) ok(m[1]); }); child.on('exit', () => no(new Error('it stopped: ' + log))); });
      const get = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return r.status + ' ' + (await r.text()); };
      assert.equal(await get('/greet'), '200 hello una');
      for (let i = 0; i < 3; i++) assert.match(await get('/total'), /^500 Cannot read properties/);
      assert.equal(await get('/total'), '200 total 1');
      fs.writeFileSync(file, JSON.stringify({ off: ['1', 'endpoint-get-total'] }));
      await until(async () => (await get('/greet')) === '200 HI UNA');
      assert.match(await get('/total'), /^503 .*switched_off/);
    } finally { child.kill(); }
  });
}
