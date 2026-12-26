import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from '../dist/index.js';
import { load, repo, temp } from './helpers.js';

async function woven(steps, entry = 'src/main.ts') {
  const out = temp();
  delete globalThis.fuseboard;
  delete globalThis[Symbol.for('fuseboard.core')];
  const { board, files } = build(repo(steps), out, { features: false });
  const manifest = board.fuses;
  const mod = await load(out, entry);
  const f = (id) => manifest.find((m) => m.id === String(id));
  const only = (...ids) => { for (const m of manifest) globalThis.fuseboard.set(m.id, ids.map(String).includes(m.id)); };
  return { mod, f, only, files, manifest };
}

test('a changed constant is switched in every file that reads it', async () => {
  const { mod, f, only } = await woven([
    { 'src/rates.ts': 'export const VAT = 0.23;\n', 'src/main.ts': "import { VAT } from './rates';\nexport const tax = (n: number) => n * VAT;\nexport const both = () => ({ VAT });\n" },
    { 'src/rates.ts': 'export const VAT = 0.09;\n' },
  ]);
  assert.equal(f(1).locked, null);
  only(1); assert.equal(mod.tax(100), 9); assert.deepEqual(mod.both(), { VAT: 0.09 });
  only(); assert.equal(mod.tax(100), 23); assert.deepEqual(mod.both(), { VAT: 0.23 });
});

test('a constant read at start-up locks the merge that changed it', async () => {
  const { f } = await woven([
    { 'src/rates.ts': 'export const VAT = 0.23;\n', 'src/main.ts': "import { VAT } from './rates';\nexport const LABEL = `VAT ${VAT}`;\n" },
    { 'src/rates.ts': 'export const VAT = 0.09;\n' },
  ]);
  assert.match(f(1).locked, /read once at start-up/);
});

test('functions called at start-up lock, even through another function; handlers that are only passed do not', async () => {
  const { f, mod, only } = await woven([
    { 'src/main.ts': "const inner = () => 1;\nconst outer = () => inner();\nexport const seen = [0].map(outer)[0];\nconst routes: any = {};\nconst route = (p: string, fn: any) => { routes[p] = fn; };\nfunction hello() { return 'old'; }\nroute('/', hello);\nexport const call = (p: string) => routes[p]();\n" },
    { 'src/main.ts': "const inner = () => 2;\nconst outer = () => inner();\nexport const seen = [0].map(outer)[0];\nconst routes: any = {};\nconst route = (p: string, fn: any) => { routes[p] = fn; };\nfunction hello() { return 'old'; }\nroute('/', hello);\nexport const call = (p: string) => routes[p]();\n" },
    { 'src/main.ts': "const inner = () => 2;\nconst outer = () => inner();\nexport const seen = [0].map(outer)[0];\nconst routes: any = {};\nconst route = (p: string, fn: any) => { routes[p] = fn; };\nfunction hello() { return 'new'; }\nroute('/', hello);\nexport const call = (p: string) => routes[p]();\n" },
  ]);
  assert.match(f(1).locked, /called at start-up/);
  assert.equal(f(2).locked, null);
  only(); assert.equal(mod.call('/'), 'old');
  only(2); assert.equal(mod.call('/'), 'new');
});

test('deleted code and deleted files come back when the merge is off', async () => {
  const { f, mod, only } = await woven([
    { 'src/old.ts': "export function greet(n: string) { return 'Dear ' + n; }\n", 'src/main.ts': "import { greet } from './old';\nexport const hi = (n: string) => greet(n);\n" },
    { 'src/old.ts': null, 'src/new.ts': "export function greet(n: string) { return 'Hey ' + n; }\n", 'src/main.ts': "import { greet } from './new';\nexport const hi = (n: string) => greet(n) + '!';\n" },
  ]);
  assert.equal(f(1).locked, null);
  only(1); assert.equal(mod.hi('Una'), 'Hey Una!');
  only(); assert.equal(mod.hi('Una'), 'Dear Una');
});

test('a merge goes off with the one it was built on, and not with an unrelated one', async () => {
  const start = 'export function price(n: number) { return n; }\nexport function name() { return "a"; }\n';
  const { f } = await woven([
    { 'src/lib.ts': start, 'src/main.ts': "import { name, price } from './lib';\nexport const show = () => name() + price(1);\n" },
    { 'src/lib.ts': start.replace('return n;', 'return n * 2;') },
    { 'src/main.ts': "import { name, price } from './lib';\nexport const show = () => name() + ': ' + price(1);\n" },
    { 'src/lib.ts': start.replace('(n: number) { return n; }', '(n: number) { return { cents: n * 2 }; }') },
    { 'src/main.ts': "import { name, price } from './lib';\nexport const show = () => name() + ': ' + price(1).cents;\n" },
  ]);
  assert.deepEqual(f(2).needs, [], '#1 changed how price works, not its shape');
  assert.deepEqual(f(3).needs, ['1']);
  assert.deepEqual(f(4).needs.sort(), ['1', '2', '3']);
});

test('anything that cannot be switched says why', async () => {
  const main = "let hits = 0;\nexport const hit = () => ++hits;\n";
  const { f } = await woven([
    { 'src/main.ts': main, 'package.json': '{"dependencies":{"a":"1.0.0"}}', 'schema.sql': 'a' },
    { 'schema.sql': 'b' },
    { 'package.json': '{"dependencies":{"a":"2.0.0"}}' },
    { 'src/main.ts': main.replace('hits = 0', 'hits = 10') },
    { 'src/main.ts': main.replace('hits = 0', 'hits = 10') + "console.log('up');\n" },
    { 'README.md': 'hello' },
  ]);
  assert.match(f(1).locked, /schema\.sql/);
  assert.match(f(2).locked, /moves a from 1\.0\.0 to 2\.0\.0/);
  assert.match(f(3).locked, /keeps its state in/);
  assert.match(f(4).locked, /runs once at start-up/);
  assert.equal(f(5), undefined, 'a change to the README is not on the board');
});

test('module state is shared by both versions, not doubled', async () => {
  const a = 'let hits = 0;\nexport function hit() { hits += 1; return hits; }\n';
  const { mod, only } = await woven([{ 'src/main.ts': a }, { 'src/main.ts': a.replace('return hits', "return 'n' + hits") }]);
  only(1); assert.equal(mod.hit(), 'n1');
  only(); assert.equal(mod.hit(), 2);
});

test('classes, defaults, spaces inside strings', async () => {
  const { mod, only, f } = await woven([
    { 'src/box.ts': 'export class Box { size() { return 1; } }\n', 'src/say.ts': "export default (n: string) => 'a b' + n;\n", 'src/main.ts': "import { Box } from './box';\nimport say from './say';\nexport const size = () => new Box().size();\nexport const is = (b: unknown) => b instanceof Box;\nexport const make = () => new Box();\nexport const talk = () => say('!');\n" },
    { 'src/box.ts': 'export class Box { size() { return 2; } }\n' },
    { 'src/say.ts': "export default (n: string) => 'a  b' + n;\n" },
  ]);
  assert.equal(f(1).locked, null);
  only(1); assert.equal(mod.size(), 2); assert.equal(mod.is(mod.make()), true); assert.equal(mod.talk(), 'a b!');
  only(2); assert.equal(mod.size(), 1); assert.equal(mod.is(mod.make()), true); assert.equal(mod.talk(), 'a  b!');
});

test('methods are switched one by one while the class stays the same class', async () => {
  const base = `class Animal { speak() { return 'silence'; } name() { return 'animal'; } }
export class Dog extends Animal {
  #age = 3;
  legs = 4;
  static of() { return new Dog(); }
  speak() { return 'woof ' + this.#years(); }
  #years() { return this.#age; }
  shout = (n: number) => 'WOOF'.repeat(n);
  get size() { return 'small'; }
}
`;
  const next = base.replace("'woof ' + this.#years()", "super.speak() + ' then woof ' + this.#years()").replace("return this.#age;", "return this.#age * 7;").replace("'WOOF'.repeat(n)", "'WOOF!'.repeat(n)").replace("return 'small'", "return 'big'")
    .replace("  static of()", "  name() { return 'dog'; }\n  static of()").replace("'silence'", "'hush'");
  const main = "import { Dog } from './dog';\nexport const KENNEL = [Dog];\nexport const dog = () => Dog.of();\nexport const is = (d: unknown) => d instanceof Dog;\n";
  const { mod, only, f } = await woven([{ 'src/dog.ts': base, 'src/main.ts': main }, { 'src/dog.ts': next }]);
  assert.equal(f(1).locked, null);
  only(1);
  const d = mod.dog();
  const all = () => [d.speak(), d.shout(2), d.size, d.name(), mod.is(d)];
  assert.deepEqual(all(), ['hush then woof 21', 'WOOF!WOOF!', 'big', 'dog', true]);
  only();
  assert.deepEqual(all(), ['woof 3', 'WOOFWOOF', 'small', 'animal', true], 'the same live object goes back too');
});

test('changing a constructor locks', async () => {
  const a = 'export class A { n: number; constructor() { this.n = 1; } get() { return this.n; } }\n';
  const { f } = await woven([{ 'src/main.ts': a }, { 'src/main.ts': a.replace('= 1', '= 2') }]);
  assert.match(f(1).locked, /how A is put together/);
});

test('JSX without React is left to plain functions, and unset variables keep their names', async () => {
  const a = "let seen: string | undefined;\nexport const Hi = () => { seen = 'x'; return seen; };\n";
  const { mod, only, files } = await woven([{ 'src/main.ts': a, 'package.json': '{}' }, { 'src/main.ts': a.replace("= 'x'", "= 'y'") }]);
  only(1); assert.equal(mod.Hi(), 'y');
  only(); assert.equal(mod.Hi(), 'x');
  assert.ok(![...files.values()].some((t) => t.includes('$kept') || t.includes('react.js')));
});
