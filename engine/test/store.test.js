// The promise about features: turn one thing off and only what the survey said would feel it, feels it.
import test, { before, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from '../dist/index.js';
import { makeStore } from '../../examples/store/make.mjs';
import { load, temp } from './helpers.js';

const ENTRY = `
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { StarRating } from './src/web/StarRating';
import { GoesWith } from './src/web/GoesWith';
import { ReturnsPage } from './src/web/ReturnsPage';
export { app } from './src/server/app';
export { clock } from './src/server/clock';
const all = { StarRating: [StarRating, { rating: { stars: 4.6, count: 212 } }], GoesWith: [GoesWith, { items: [{ id: 'x', name: 'Scarf', cents: 4500 }] }], ReturnsPage: [ReturnsPage, {}] };
export const draw = (name) => renderToString(createElement(...all[name])).replace(/<template[^>]*><\\/template>/g, '');
`;
const down = new Set();
const sent = [];
const answers = { ratings: { stars: 4.6, count: 212 }, suggestions: [{ id: 'scarf', name: 'Scarf', cents: 4500 }], cards: { reference: 'A1' }, email: {} };
globalThis.fetch = async (url) => {
  const who = new URL(url).host.split('.')[1].replace('-co', '');
  sent.push(who);
  if (down.has(who)) throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  return Response.json(answers[who]);
};
let shop, board, fuses;
before(async () => {
  const dir = makeStore(path.join(temp(), 'shop')), out = temp();
  fuses = build(dir, out).board.fuses;
  fs.writeFileSync(path.join(out, 'entry.ts'), ENTRY);
  shop = await load(out, 'entry.ts');
  board = globalThis.fuseboard;
  shop.clock.now = () => new Date('2026-12-16T10:00:00Z');
});
const ask = async (method, url, body) => { const r = await shop.app.request(url, { method, ...(body && { body: JSON.stringify(body) }) }); return `${r.status} ${await r.text()}`; };
const product = () => ask('GET', '/api/products/harbour-coat');
const order = () => ask('POST', '/api/orders', { id: 'harbour-coat', card: 'tok', email: 'una@example.com' });

test('the survey finds the parts of the shop, and who they lean on', () => {
  const f = (id) => fuses.find((x) => x.id === id);
  assert.deepEqual(fuses.filter((x) => x.type === 'feature').map((x) => x.id).sort(), [
    'endpoint-get-api-products-id', 'endpoint-post-api-gift-notes', 'endpoint-post-api-orders', 'job-recount-stock', 'page-products-id', 'page-returns',
    'section-buy-box', 'section-gift-note', 'section-goes-with', 'section-product-picture', 'section-star-rating', 'supplier-cards-co', 'supplier-email-co', 'supplier-ratings-co', 'supplier-suggestions-co']);
  assert.deepEqual(f('supplier-ratings-co').takesDown, ['endpoint-get-api-products-id']);
  assert.deepEqual(f('supplier-ratings-co').touches.sort(), ['endpoint-get-api-products-id', 'page-products-id']);
  assert.deepEqual(f('page-products-id').uses.sort(), ['supplier-cards-co', 'supplier-email-co', 'supplier-ratings-co', 'supplier-suggestions-co']);
  assert.equal(f('supplier-cards-co').blank, 'error');
  assert.equal(f('supplier-suggestions-co').blank, 'empty');
  assert.equal(f('supplier-email-co').owner, '@larkfield/platform');
});

test('turning any one thing off changes only what the survey said it would', async (t) => {
  const probes = {
    'endpoint-get-api-products-id': product, 'endpoint-post-api-orders': order, 'endpoint-post-api-gift-notes': () => ask('POST', '/api/gift-notes', { note: 'Happy Christmas' }),
    'section-star-rating': async () => shop.draw('StarRating'), 'section-goes-with': async () => shop.draw('GoesWith'), 'page-returns': async () => shop.draw('ReturnsPage'),
  };
  const all = async () => Object.fromEntries(await Promise.all(Object.entries(probes).map(async ([id, f]) => [id, await f()])));
  const normal = await all();
  let checked = 0;
  for (const f of fuses.filter((x) => x.type === 'feature')) {
    board.set(f.id, false);
    const now = await all();
    board.set(f.id, true);
    for (const id of Object.keys(probes)) { checked++; if (now[id] !== normal[id]) assert.ok(id === f.id || f.touches.includes(id), `${f.id} off changed ${id}, which the survey did not predict`); }
    if (probes[f.id]) assert.notEqual(now[f.id], normal[f.id], `${f.id} off did nothing`);
  }
  assert.deepEqual(await all(), normal, 'and it all comes back');
  t.diagnostic(`${checked} checks`);
});

test('off means the call is never made', async () => {
  board.set('supplier-ratings-co', false);
  sent.length = 0;
  assert.match(await product(), /^200 .*"rating":null,"goesWith":\[\{/);
  assert.deepEqual(sent, ['suggestions']);
  board.set('supplier-ratings-co', true);
  board.set('supplier-cards-co', false);
  assert.match(await order(), /^500 .*Cards co is switched off/);
  board.set('supplier-cards-co', true);
});

test('a service that stops answering is rested, then tried again by itself', async () => {
  mock.timers.enable({ apis: ['Date'], now: Date.now() });
  try {
    down.add('ratings');
    const seen = [];
    for (let i = 0; i < 6; i++) seen.push((await product()).slice(0, 3));
    assert.deepEqual(seen, ['500', '500', '500', '200', '200', '200']);
    sent.length = 0;
    await product();
    assert.ok(!sent.includes('ratings'), 'nobody waits on it while it rests');
    mock.timers.tick(15_001);
    assert.match(await product(), /^200/, 'the one call that tries again does not cost a customer anything');
    assert.ok(sent.includes('ratings'));
    down.delete('ratings');
    mock.timers.tick(29_000);
    sent.length = 0; await product();
    assert.ok(!sent.includes('ratings'), 'each failed try doubles the rest');
    mock.timers.tick(2_000);
    assert.match(await product(), /"stars":4\.6/);
    assert.match(await product(), /"stars":4\.6/);
  } finally { mock.timers.reset(); down.clear(); }
});

test('Saturday: a merge that crashes trips, and only that merge goes back', async () => {
  shop.clock.now = () => new Date('2026-12-19T10:00:00Z');
  const seen = [];
  for (let i = 0; i < 5; i++) seen.push((await product()).slice(0, 3));
  assert.deepEqual(seen, ['500', '500', '500', '200', '200']);
  assert.match(await product(), /Arrives in 3 to 5 days/);
  assert.deepEqual(board.status().filter((f) => !f.on).map((f) => f.id), ['214']);
});
