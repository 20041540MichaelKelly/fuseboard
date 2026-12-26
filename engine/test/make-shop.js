// Builds a small takeaway app with a real git history, so there is something to switch.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const at = (dir, f) => path.join(dir, f);
const write = (dir, files) => { for (const [f, t] of Object.entries(files)) { fs.mkdirSync(path.dirname(at(dir, f)), { recursive: true }); fs.writeFileSync(at(dir, f), t.trimStart()); } };
const edit = (dir, f, pairs) => { let t = fs.readFileSync(at(dir, f), 'utf8'); for (const [a, b] of pairs) { if (!t.includes(a)) throw new Error(`not in ${f}: ${a}`); t = t.replace(a, () => b); } fs.writeFileSync(at(dir, f), t); };

export function makeShop(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const git = (args, env) => execFileSync('git', ['-C', dir, ...args], { env: { ...process.env, ...env }, stdio: 'pipe' });
  git(['init', '-q', '-b', 'main']);
  git(['config', 'user.name', 'Shop team']); git(['config', 'user.email', 'team@example.com']); git(['config', 'commit.gpgsign', 'false']);
  let hour = 0;
  const commit = (msg) => { const d = new Date(Date.UTC(2026, 11, 14, 9) + hour++ * 72e5).toISOString(); git(['add', '-A']); git(['commit', '-q', '-m', msg], { GIT_AUTHOR_DATE: d, GIT_COMMITTER_DATE: d }); };

  write(dir, {
    'package.json': '{ "name": "chipper", "private": true, "type": "module", "dependencies": { "react": "^18.3.1", "react-dom": "^18.3.1" } }\n',
    'src/menu.ts': `
export type Dish = { id: string; name: string; cents: number; minutes: number; contains: string[] };

export const MENU: Dish[] = [
  { id: 'chips', name: 'Large chips', cents: 480, minutes: 8, contains: [] },
  { id: 'peas', name: 'Mushy peas', cents: 250, minutes: 3, contains: [] },
  { id: 'cola', name: 'Bottle of cola', cents: 270, minutes: 0, contains: [] },
  { id: 'cod', name: 'Fresh cod', cents: 950, minutes: 12, contains: ['fish', 'wheat'] },
];

export type Basket = Record<string, number>;

export function lines(basket: Basket) {
  return MENU.filter((d) => basket[d.id] > 0).map((d) => ({ dish: d, count: basket[d.id] }));
}
`,
    'src/pricing.ts': `
import { lines, type Basket } from './menu';

export const DELIVERY = 350;

export function euro(cents: number) {
  return '€' + (cents / 100).toFixed(2);
}

export function subtotal(basket: Basket) {
  return lines(basket).reduce((sum, l) => sum + l.dish.cents * l.count, 0);
}

export function deliveryFee(basket: Basket) {
  return DELIVERY;
}

export function total(basket: Basket) {
  return subtotal(basket) + deliveryFee(basket);
}
`,
    'src/DishRow.tsx': `
import { euro } from './pricing';
import type { Dish } from './menu';

type Props = { dish: Dish; count: number; onAdd: () => void; onRemove: () => void };

export function DishRow({ dish, count, onAdd, onRemove }: Props) {
  return (
    <li className="dish">
      <div className="what">
        <b>{dish.name}</b>
        <span>{euro(dish.cents)}</span>
      </div>
      <div className="count">
        <button aria-label={'Remove ' + dish.name} disabled={!count} onClick={onRemove}>−</button>
        <output>{count}</output>
        <button aria-label={'Add ' + dish.name} onClick={onAdd}>+</button>
      </div>
    </li>
  );
}
`,
    'src/Summary.tsx': `
import { deliveryFee, euro, total } from './pricing';
import type { Basket } from './menu';

export function Summary({ basket }: { basket: Basket }) {
  const fee = deliveryFee(basket);
  return (
    <dl className="summary">
      <div>
        <dt>Delivery</dt>
        <dd>{fee ? euro(fee) : 'Free'}</dd>
      </div>
      <div className="total">
        <dt>Total</dt>
        <dd>{euro(total(basket))}</dd>
      </div>
    </dl>
  );
}
`,
    'src/ReadyTime.tsx': `
import type { Basket } from './menu';

export function ReadyTime({ basket }: { basket: Basket }) {
  return <p className="ready">Usually ready in 25 minutes</p>;
}
`,
    'src/OrderButton.tsx': `
import type { Basket } from './menu';

export function OrderButton({ basket }: { basket: Basket }) {
  return <button className="order">Place order</button>;
}
`,
    'src/App.tsx': `
import { useState } from 'react';
import { MENU, type Basket } from './menu';
import { DishRow } from './DishRow';
import { OrderButton } from './OrderButton';
import { ReadyTime } from './ReadyTime';
import { Summary } from './Summary';

export function App({ start = {} }: { start?: Basket }) {
  const [basket, setBasket] = useState<Basket>(start);
  const change = (id: string, by: number) => setBasket((b) => ({ ...b, [id]: Math.max(0, (b[id] || 0) + by) }));
  return (
    <div className="shop">
      <header>
        <h2>Harbour Chipper</h2>
        <button className="clear" onClick={() => setBasket({})}>Empty basket</button>
      </header>
      <ul>
        {MENU.map((d) => (
          <DishRow key={d.id} dish={d} count={basket[d.id] || 0} onAdd={() => change(d.id, 1)} onRemove={() => change(d.id, -1)} />
        ))}
      </ul>
      <ReadyTime basket={basket} />
      <Summary basket={basket} />
      <OrderButton basket={basket} />
    </div>
  );
}
`,
  });
  commit('First version of the ordering page');

  edit(dir, 'src/DishRow.tsx', [["        <span>{euro(dish.cents)}</span>\n", "        <span>{euro(dish.cents)}</span>\n        {dish.contains.length > 0 && <small>Contains {dish.contains.join(' and ')}</small>}\n"]]);
  commit('Show allergens on each dish (#31)');

  edit(dir, 'src/pricing.ts', [
    ['export const DELIVERY = 350;\n', 'export const DELIVERY = 350;\nexport const FREE_FROM = 2000;\n'],
    ['  return DELIVERY;\n', '  return subtotal(basket) >= FREE_FROM ? 0 : DELIVERY;\n'],
  ]);
  commit('Free delivery from €20 (#32)');

  edit(dir, 'src/pricing.ts', [
    ['export function total(basket: Basket) {\n  return subtotal(basket) + deliveryFee(basket);\n}\n',
      `/** €1.50 off for every chips and cola bought together. */\nexport function mealDeal(basket: Basket) {\n  return Math.min(basket.chips || 0, basket.cola || 0) * 150;\n}\n\nexport function total(basket: Basket) {\n  return subtotal(basket) - mealDeal(basket) + deliveryFee(basket);\n}\n`],
  ]);
  commit('Meal deal: €1.50 off chips and a cola (#33)');

  edit(dir, 'src/Summary.tsx', [
    ["import { deliveryFee, euro, total } from './pricing';", "import { deliveryFee, euro, mealDeal, total } from './pricing';"],
    ['  const fee = deliveryFee(basket);\n', '  const fee = deliveryFee(basket);\n  const saved = mealDeal(basket);\n'],
    ['      <div className="total">\n', '      {saved > 0 && (\n        <div className="saved">\n          <dt>Meal deal</dt>\n          <dd>−{euro(saved)}</dd>\n        </div>\n      )}\n      <div className="total">\n'],
  ]);
  commit('Show the meal deal saving in the basket (#34)');

  write(dir, { 'src/OrderButton.tsx': `
import { euro, total } from './pricing';
import type { Basket } from './menu';

export function OrderButton({ basket }: { basket: Basket }) {
  return <button className="order big">Order now, {euro(total(basket))}</button>;
}
` });
  commit('Bigger order button with the total on it (#35)');

  write(dir, { 'src/ReadyTime.tsx': `
import { lines, type Basket } from './menu';

export function ReadyTime({ basket }: { basket: Basket }) {
  const slowest = lines(basket).sort((a, b) => b.dish.minutes - a.dish.minutes)[0];
  return <p className="ready live">Ready in about {slowest.dish.minutes + 5} minutes</p>;
}
` });
  commit('Work out the ready time from the order (#36)');

  edit(dir, 'src/menu.ts', [['export const MENU: Dish[] = [\n', "const SOLD_OUT = new Set((globalThis as any).SOLD_OUT ?? []);\n\nexport const MENU: Dish[] = [\n"], ["'wheat'] },\n];\n", "'wheat'] },\n].filter((d) => !SOLD_OUT.has(d.id));\n"]]);
  commit('Read sold-out dishes at start-up (#37)');
  return dir;
}

if (process.argv[1] && import.meta.url.endsWith(path.basename(process.argv[1]))) console.log('Made', makeShop(path.resolve(process.argv[2] || 'shop')));
