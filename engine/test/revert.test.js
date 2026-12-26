// The promise: switching a merge off gives you what reverting it and redeploying would have given you.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from '../dist/index.js';
import { makeShop } from './make-shop.js';
import { git, load, states, temp } from './helpers.js';

const ENTRY = `
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { App } from './App';
export const draw = (start) => renderToStaticMarkup(createElement(App, { start }));
`;

test('every combination of switches matches a real git revert of the same merges', async (t) => {
  const dir = makeShop(path.join(temp(), 'shop'));
  const out = temp();
  const { board: { fuses: manifest } } = build(dir, out, { features: false });
  fs.writeFileSync(path.join(out, 'src/entry.ts'), ENTRY);
  const woven = await load(out, 'src/entry.ts');
  const board = globalThis.fuseboard;
  // Pages drawn with something off carry a mark for the browser. It is not part of what anyone sees.
  const bare = (html) => html.replace(/<template data-fuse-off="[^"]*"><\/template>/g, '');

  const baskets = [];
  for (const cod of [0, 1, 3]) for (const chips of [0, 1, 2]) for (const peas of [0, 1]) for (const cola of [0, 1, 4]) baskets.push({ cod, chips, peas, cola });

  let compared = 0, clashes = 0, sets = 0;
  for (const on of states(manifest)) {
    for (const f of manifest) board.set(f.id, on.has(f.id));
    const tree = temp();
    git(dir, 'worktree', 'add', '-q', '--detach', tree, 'HEAD');
    let clean = true;
    for (const f of manifest.toReversed()) {
      if (f.locked || on.has(f.id)) continue;
      try { git(tree, 'revert', '--no-edit', f.sha); } catch { clean = false; break; }
    }
    if (!clean) { clashes++; continue; }
    fs.writeFileSync(path.join(tree, 'src/entry.ts'), ENTRY);
    const plain = await load(tree, 'src/entry.ts');
    sets++;
    for (const b of baskets) {
      const show = (m) => { try { return m.draw(b); } catch (e) { return e.constructor.name + ': ' + e.message; } };
      assert.equal(bare(show(woven)), show(plain), `on: ${[...on]} basket: ${JSON.stringify(b)}`);
      compared++;
    }
  }
  t.diagnostic(`${sets} combinations, ${compared} pages compared, ${clashes} combinations git itself could not revert`);
  assert.ok(sets > 20);
});
