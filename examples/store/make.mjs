// Builds "Larkfield", a small made-up shop with a real git history, for the demo and the tests.
// Nothing in it knows that Fuseboard exists.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FIRST = {
  'package.json': `{
  "name": "larkfield-shop",
  "private": true,
  "type": "module",
  "dependencies": { "hono": "^4.6.0", "@hono/node-server": "^1.13.0", "node-cron": "^3.0.3", "react": "^19.0.0", "react-dom": "^19.0.0" }
}
`,
  'tsconfig.json': '{ "compilerOptions": { "strict": true, "jsx": "react-jsx", "module": "ESNext", "moduleResolution": "Bundler", "target": "ES2022", "skipLibCheck": true } }\n',
  '.github/CODEOWNERS': '* @larkfield/web\nsrc/server/services/ @larkfield/platform\nsrc/server/orders.ts @larkfield/payments\n',
  'src/shared/types.ts': `export interface Product { id: string; name: string; cents: number; blurb: string }
export interface Rating { stars: number; count: number }
export interface Suggestion { id: string; name: string; cents: number }
export interface ProductPageData { product: Product; rating: Rating | null; goesWith: Suggestion[]; arrives: string }
export interface OrderResult { number: string; paid: number }
`,
  'src/server/catalogue.ts': `import type { Product } from '../shared/types';

const PRODUCTS: Product[] = [
  { id: 'harbour-coat', name: 'The Harbour coat', cents: 18000, blurb: 'Waxed cotton, wool lining' },
  { id: 'pier-boots', name: 'Pier boots', cents: 14500, blurb: 'Full-grain leather, resoleable' },
];

export function findProduct(id: string): Product | undefined {
  return PRODUCTS.find((p) => p.id === id);
}
`,
  'src/server/services/ratings.ts': `import type { Rating } from '../../shared/types';

/** Star ratings, kept by the Ratings Co. Null when nobody has reviewed it yet. */
export async function getRating(id: string): Promise<Rating | null> {
  const res = await fetch(\`https://api.ratings-co.example/v1/products/\${id}\`);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('Ratings Co answered ' + res.status);
  return res.json();
}
`,
  'src/server/services/suggestions.ts': `import type { Suggestion } from '../../shared/types';

/** What other people bought with it, from the Suggestions Co. */
export async function getSuggestions(id: string): Promise<Suggestion[]> {
  const res = await fetch(\`https://api.suggestions-co.example/v2/goes-with/\${id}\`);
  if (!res.ok) throw new Error('Suggestions Co answered ' + res.status);
  return res.json();
}
`,
  'src/server/services/cards.ts': `/** Takes the money. */
export async function chargeCard(cents: number, card: string): Promise<{ reference: string }> {
  const res = await fetch('https://api.cards-co.example/v1/charges', { method: 'POST', body: JSON.stringify({ cents, card }) });
  if (!res.ok) throw new Error('Card was not accepted');
  return res.json();
}
`,
  'src/server/services/email.ts': `export async function sendReceipt(to: string, order: string, cents: number): Promise<void> {
  const res = await fetch('https://api.email-co.example/v3/send', { method: 'POST', body: JSON.stringify({ to, order, cents }) });
  if (!res.ok) throw new Error('Email Co answered ' + res.status);
}
`,
  'src/server/delivery.ts': `/** What we tell people about when it will arrive. */
export function arrives(now: Date): string {
  return 'Arrives in 3 to 5 days';
}
`,
  'src/server/orders.ts': `import { findProduct } from './catalogue';
import { chargeCard } from './services/cards';
import { sendReceipt } from './services/email';
import type { OrderResult } from '../shared/types';

export async function placeOrder(id: string, card: string, email: string): Promise<OrderResult> {
  const product = findProduct(id);
  if (!product) throw new Error('No such product');
  const { reference } = await chargeCard(product.cents, card);
  await sendReceipt(email, reference, product.cents);
  return { number: reference, paid: product.cents };
}
`,
  'src/server/clock.ts': `/** One place to ask the time, so tests can choose it. */
export const clock = { now: (): Date => new Date() };
`,
  'src/server/app.ts': `import { Hono } from 'hono';
import { findProduct } from './catalogue';
import { clock } from './clock';
import { arrives } from './delivery';
import { placeOrder } from './orders';
import { getRating } from './services/ratings';
import { getSuggestions } from './services/suggestions';

export const app = new Hono();

app.onError((err, c) => c.json({ error: err.message }, 500));

app.get('/api/products/:id', async (c) => {
  const product = findProduct(c.req.param('id'));
  if (!product) return c.json({ error: 'not found' }, 404);
  const [rating, goesWith] = await Promise.all([getRating(product.id), getSuggestions(product.id)]);
  return c.json({ product, rating, goesWith, arrives: arrives(clock.now()) });
});

app.post('/api/orders', async (c) => {
  const { id, card, email } = await c.req.json();
  return c.json(await placeOrder(id, card, email));
});

app.post('/api/gift-notes', async (c) => {
  const { note } = await c.req.json();
  return c.json({ saved: String(note).slice(0, 200) });
});
`,
  'src/server/main.ts': `import { serve } from '@hono/node-server';
import cron from 'node-cron';
import { app } from './app';
import { recountStock } from './jobs/stock';

cron.schedule('0 3 * * *', recountStock);
serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) });
`,
  'src/server/jobs/stock.ts': `export async function recountStock(): Promise<void> {
  console.log('Recounting stock');
}
`,
  'src/web/money.ts': `export function euro(cents: number): string {
  return '€' + (cents / 100).toFixed(cents % 100 ? 2 : 0);
}
`,
  'src/web/App.tsx': `import { Route, Routes } from 'react-router-dom';
import { ProductPage } from './ProductPage';
import { ReturnsPage } from './ReturnsPage';

export function App() {
  return (
    <Routes>
      <Route path="/products/:id" element={<ProductPage id="harbour-coat" />} />
      <Route path="/returns" element={<ReturnsPage />} />
    </Routes>
  );
}
`,
  'src/web/ReturnsPage.tsx': `export function ReturnsPage() {
  return (
    <main>
      <h1>Send it back</h1>
      <p>Thirty days, no questions.</p>
    </main>
  );
}
`,
  'src/web/ProductPage.tsx': `import { useEffect, useState } from 'react';
import type { ProductPageData } from '../shared/types';
import { BuyBox } from './BuyBox';
import { GiftNote } from './GiftNote';
import { GoesWith } from './GoesWith';
import { ProductPicture } from './ProductPicture';
import { StarRating } from './StarRating';
import { euro } from './money';

export function ProductPage({ id }: { id: string }) {
  const [data, setData] = useState<ProductPageData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    fetch(\`/api/products/\${id}\`)
      .then((r) => { if (!r.ok) throw new Error('failed'); return r.json(); })
      .then(setData, () => setFailed(true));
  }, [id]);
  if (failed) return <p className="broken">Sorry, something went wrong. Please try again later.</p>;
  if (!data) return <p className="loading">Loading</p>;
  return (
    <main className="product">
      <ProductPicture />
      <h1>{data.product.name}</h1>
      <p className="price">{euro(data.product.cents)}</p>
      <StarRating rating={data.rating} />
      <p className="arrives">{data.arrives}</p>
      <BuyBox product={data.product} />
      <GiftNote />
      <GoesWith items={data.goesWith} />
    </main>
  );
}
`,
  'src/web/ProductPicture.tsx': `export function ProductPicture() {
  return (
    <svg className="picture" viewBox="0 0 160 120" role="img" aria-label="A long green coat on a hook">
      <rect width="160" height="120" fill="#e7dcc6" />
      <rect y="98" width="160" height="22" fill="#cdbb9a" />
      <path d="M80 8v10M80 18c-6 0-9 3-9 6h18c0-3-3-6-9-6z" fill="none" stroke="#7a6a50" strokeWidth="2.5" />
      <path d="M66 24c-12 3-19 8-22 20l-7 40 11 3 6-26v45h52V61l6 26 11-3-7-40c-3-12-10-17-22-20l-14 9z" fill="#2f5d50" />
      <path d="M66 24l14 9 14-9 3 5-13 16h-8L63 29z" fill="#24483e" />
      <path d="M80 45v61" stroke="#1b372f" strokeWidth="1.5" />
      <path d="M58 76h13v11H58zM89 76h13v11H89z" fill="#24483e" />
      <circle cx="76" cy="58" r="1.8" fill="#d9b56a" />
      <circle cx="76" cy="72" r="1.8" fill="#d9b56a" />
      <circle cx="76" cy="86" r="1.8" fill="#d9b56a" />
    </svg>
  );
}
`,
  'src/web/StarRating.tsx': `import type { Rating } from '../shared/types';

export function StarRating({ rating }: { rating: Rating | null }) {
  if (!rating) return null;
  const full = Math.round(rating.stars);
  return (
    <p className="stars">
      <span aria-hidden="true">{'★'.repeat(full)}{'☆'.repeat(5 - full)}</span>
      <span>
        {rating.stars.toFixed(1)} from {rating.count}
      </span>
    </p>
  );
}
`,
  'src/web/GoesWith.tsx': `import type { Suggestion } from '../shared/types';
import { euro } from './money';

export function GoesWith({ items }: { items: Suggestion[] }) {
  if (items.length === 0) return null;
  return (
    <section className="goes">
      <h2>Goes well with</h2>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            <span>{item.name}</span>
            <span>{euro(item.cents)}</span>
          </li>
        ))}
      </ul>
    </section>
  );
}
`,
  'src/web/GiftNote.tsx': `import { useState } from 'react';

export function GiftNote() {
  const [note, setNote] = useState('');
  const [saved, setSaved] = useState(false);
  const save = async () => {
    const res = await fetch('/api/gift-notes', { method: 'POST', body: JSON.stringify({ note }) });
    setSaved(res.ok);
  };
  return (
    <details className="gift">
      <summary>Add a gift note</summary>
      <textarea aria-label="Gift note" value={note} onChange={(e) => setNote(e.target.value)} />
      <button type="button" onClick={save}>{saved ? 'Saved' : 'Save note'}</button>
    </details>
  );
}
`,
  'src/web/BuyBox.tsx': `import { useState } from 'react';
import type { OrderResult, Product } from '../shared/types';

export function BuyBox({ product }: { product: Product }) {
  const [state, setState] = useState<'ready' | 'busy' | 'failed' | OrderResult>('ready');
  const buy = async () => {
    setState('busy');
    const res = await fetch('/api/orders', { method: 'POST', body: JSON.stringify({ id: product.id, card: 'tok_test', email: 'una@example.com' }) });
    setState(res.ok ? await res.json() : 'failed');
  };
  if (typeof state === 'object') return <p className="bought">Bought. Order {state.number}</p>;
  return (
    <button className="buy" type="button" disabled={state === 'busy'} onClick={buy}>
      {state === 'failed' ? 'Failed. Try again' : 'Buy now'}
    </button>
  );
}
`,
};

const MERGES = [
  ['Round prices to whole euros where we can (#208)', { 'src/web/money.ts': [["(cents / 100).toFixed(cents % 100 ? 2 : 0)", "(cents / 100).toLocaleString('en-IE', { minimumFractionDigits: cents % 100 ? 2 : 0 })"]] }],
  ['Say how many people reviewed it (#211)', { 'src/web/StarRating.tsx': [['{rating.stars.toFixed(1)} from {rating.count}', "{rating.stars.toFixed(1)} from {rating.count} {rating.count === 1 ? 'review' : 'reviews'}"]] }],
  ['Promise a delivery day, not a range (#214)', { 'src/server/delivery.ts': [["  return 'Arrives in 3 to 5 days';\n", "  const arrival: Record<string, string> = { Mon: 'Wednesday', Tue: 'Thursday', Wed: 'Friday', Thu: 'Monday', Fri: 'Tuesday' };\n  const today = now.toLocaleDateString('en-IE', { weekday: 'short' });\n  return 'Arrives ' + arrival[today]!.toString();\n"]] }],
  ['Put the price on the buy button (#215)', { 'src/web/BuyBox.tsx': [["import type { OrderResult, Product } from '../shared/types';\n", "import type { OrderResult, Product } from '../shared/types';\nimport { euro } from './money';\n"], ["{state === 'failed' ? 'Failed. Try again' : 'Buy now'}", "{state === 'failed' ? 'Failed. Try again' : 'Buy for ' + euro(product.cents)}"]] }],
];

export function makeStore(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  const write = (f, t) => { const to = path.join(dir, f); fs.mkdirSync(path.dirname(to), { recursive: true }); fs.writeFileSync(to, t); };
  for (const [f, t] of Object.entries(FIRST)) write(f, t);
  const git = (args, env) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, ...env }, stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  for (const [k, v] of [['user.name', 'Larkfield web'], ['user.email', 'web@larkfield.example'], ['commit.gpgsign', 'false']]) git(['config', k, v]);
  let day = 0;
  const commit = (message) => { const at = new Date(Date.UTC(2026, 11, 14 + day++, 10)).toISOString(); git(['add', '-A']); git(['commit', '-q', '-m', message], { GIT_AUTHOR_DATE: at, GIT_COMMITTER_DATE: at }); };
  commit('The shop as it opened');
  for (const [message, changes] of MERGES) {
    for (const [f, edits] of Object.entries(changes)) {
      let t = fs.readFileSync(path.join(dir, f), 'utf8');
      for (const [a, b] of edits) { if (!t.includes(a)) throw new Error(`${f} has no: ${a}`); t = t.replace(a, () => b); }
      write(f, t);
    }
    commit(message);
  }
  return dir;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log('Made', makeStore(path.resolve(process.argv[2] ?? 'larkfield')));
