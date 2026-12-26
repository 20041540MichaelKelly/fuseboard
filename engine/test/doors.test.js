// Every server framework says "switched off" in its own way.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { build } from '../dist/index.js';
import { load, repo, temp } from './helpers.js';

const APPS = {
  express: `import express from 'express';\nconst app = express();\napp.get('/things', (req: any, res: any) => { res.json({ ok: true }); });\nexport const start = async () => app;\n`,
  koa: `import Koa from 'koa';\nconst handlers: any = {};\nconst router = { get(path: string, fn: any) { handlers[path] = fn; } };\nrouter.get('/things', async (ctx: any) => { ctx.body = { ok: true }; });\nconst app = new Koa();\napp.use((ctx: any) => handlers[ctx.path](ctx));\nexport const start = async () => app.callback();\n`,
  fastify: `import Fastify from 'fastify';\nconst app = Fastify();\napp.get('/things', async (request: any, reply: any) => ({ ok: true }));\nexport const start = async () => { await app.ready(); return (req: any, res: any) => app.server.emit('request', req, res); };\n`,
  hono: `import { Hono } from 'hono';\nimport { getRequestListener } from '@hono/node-server';\nconst app = new Hono();\napp.get('/things', (c) => c.json({ ok: true }));\nexport const start = async () => getRequestListener(app.fetch);\n`,
};
for (const [name, source] of Object.entries(APPS)) {
  test(name, async () => {
    delete globalThis.fuseboard; delete globalThis[Symbol.for('fuseboard.core')];
    const out = temp();
    const { board } = build(repo([{ 'src/main.ts': source }]), out);
    assert.deepEqual(board.fuses.map((f) => f.id), ['endpoint-get-things']);
    const server = http.createServer(await (await load(out, 'src/main.ts')).start());
    await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
    const get = async () => { const r = await fetch(`http://127.0.0.1:${server.address().port}/things`); return [r.status, r.headers.get('retry-after'), await r.json()]; };
    try {
      assert.deepEqual(await get(), [200, null, { ok: true }]);
      globalThis.fuseboard.set('endpoint-get-things', false);
      const [status, retry, body] = await get();
      assert.deepEqual([status, retry, body.error], [503, '60', 'switched_off']);
      globalThis.fuseboard.set('endpoint-get-things', true);
      assert.equal((await get())[0], 200);
    } finally { server.closeAllConnections(); server.close(); }
  });
}
