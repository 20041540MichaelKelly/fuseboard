// Builds the demo page: the same shop twice, once as it is and once with Fuseboard woven in, both running in the page.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from '../engine/node_modules/esbuild/lib/main.js';
import { build } from '../engine/dist/index.js';
import { makeStore } from '../examples/store/make.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.join(here, 'dist');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'site-'));
const plain = makeStore(path.join(tmp, 'plain')), woven = path.join(tmp, 'woven');
const { board } = build(plain, woven);

const ENTRY = `
import { app } from './src/server/app';
import { clock } from './src/server/clock';
import { ProductPage } from './src/web/ProductPage';
export { app, clock };
export const mount = (el) => {
  const root = ReactDOM.createRoot(el, { onUncaughtError() {} });
  let n = 0;
  const open = () => root.render(<ProductPage key={++n} id="harbour-coat" />);
  open();
  return open;
};
`;
const react = { name: 'react', setup(b) { b.onResolve({ filter: /^react$/ }, () => ({ path: 'react', namespace: 'g' })); b.onLoad({ filter: /.*/, namespace: 'g' }, () => ({ contents: 'module.exports = window.React' })); } };
async function bundle(dir, name) {
  fs.writeFileSync(path.join(dir, 'entry.tsx'), ENTRY);
  const r = await esbuild.build({ entryPoints: [path.join(dir, 'entry.tsx')], bundle: true, format: 'iife', globalName: 'shop', write: false, jsx: 'transform', tsconfigRaw: {}, nodePaths: [path.join(here, '../engine/node_modules')], plugins: [react], logLevel: 'error' });
  // Each copy gets its own way out to the world, so the page can count what it does and break what it leans on.
  return `window.${name} = (fetch) => {\n${r.outputFiles[0].text}\nreturn shop;\n};\n`;
}
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out);
fs.writeFileSync(path.join(out, 'shops.js'), await bundle(plain, 'plainShop') + await bundle(woven, 'wovenShop'));
fs.writeFileSync(path.join(out, 'found.js'), `window.FOUND = ${JSON.stringify(board, null, 1).replace(/</g, '\\u003c')};\n`);
for (const f of ['board.js', 'board.css']) fs.copyFileSync(path.join(here, '../board/internal/web', f), path.join(out, f));
fs.copyFileSync(path.join(here, 'index.html'), path.join(out, 'index.html'));
for (const f of ['fuseboard-demo.mp4', 'fuseboard-demo.jpg']) fs.copyFileSync(path.join(here, '../docs', f), path.join(out, f));
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`The page is in ${path.relative(process.cwd(), out)}: ${board.fuses.length} breakers`);
