// Ships inside the built app. Knows what is on, trips a merge whose code keeps crashing,
// and rests an outside service that has stopped answering until it comes back.
import manifest, { browser, refresh, timeouts, type Switch } from './manifest.js';

type Any = (...args: never[]) => unknown;
type Blank = 'nothing' | 'null' | 'empty' | 'error';
export interface BoardState { rev?: number; off?: string[]; tripped?: Record<string, string> | string[] }
interface Rest { until: number; wait: number; message: string }
interface Report { id: string; event: 'trip' | 'rest' | 'wake'; message: string }
interface Scope { live: Set<string>; over: boolean }

const CRASHES = 3;              // this many crashes in the same merge...
const WINDOW = 60_000;          // ...within this long, and it trips
const MISSES = 3;               // unanswered calls in a row before a service is rested
const FIRST_REST = 15_000;      // how long before one call is let through to see if it is back
const LONGEST_REST = 300_000;
const START_WAIT = 2_000;       // how long the first requests wait to hear from the board

interface Core {
  off: Set<string>;
  tripped: Map<string, string>;
  /** Trips decided here that whoever keeps the settings has not taken in yet. `rev` is the first settings that have. */
  own: Map<string, { message: string; rev?: number }>;
  resting: Map<string, Rest>;
  live: Set<string>;
  stamp: number;
  rev: number;
  heard: boolean;
  faults: Map<string, number[]>;
  misses: Map<string, number>;
  blamed: WeakSet<object>;
  listeners: Set<() => void>;
  scope: () => Set<string> | undefined;
  report: ((r: Report) => void) | null;
  /** Pages drawn before the last change are still being handed out. */
  stale: boolean;
  key: string;
  /** This copy of the app, for the board's records. */
  name: string;
}

// A bundler may load this file more than once in one process. The switches must still be one set.
const HOME = Symbol.for('fuseboard.core');
const shared = globalThis as unknown as Record<symbol, Core | undefined>;
const first = !shared[HOME];
const core: Core = shared[HOME] ??= {
  off: new Set(), tripped: new Map(), own: new Map(), resting: new Map(), live: new Set(), stamp: 0, rev: -1, heard: false, faults: new Map(), misses: new Map(),
  blamed: new WeakSet(), listeners: new Set(), scope: () => undefined, report: null, stale: false, key: '', name: 'an app',
};
const byId = new Map<string, Switch>(manifest.map((f) => [f.id, f]));
const settle = (): Set<string> => {
  const down = (id: string): boolean => core.off.has(id) || core.tripped.has(id);
  return new Set(manifest.filter((f) => f.locked || !(down(f.id) || f.needs.some(down))).map((f) => f.id));
};
if (first) core.live = settle();
const changed = (): void => { core.live = settle(); core.stamp++; core.stale = true; for (const fn of [...core.listeners]) fn(); };

export const on = (id: string): boolean => (core.scope() ?? core.live).has(id);
export const version = (): number => core.stamp;
export const subscribe = (fn: () => void): (() => void) => { core.listeners.add(fn); return () => { core.listeners.delete(fn); }; };

// ---- Merges: the old version and the new one, side by side.

export function run<T>(id: string, fn: Any, self: unknown, args: ArrayLike<unknown>): T {
  try { return Reflect.apply(fn, self, args) as T; } catch (e) { fault(id, e); throw e; }
}

export function runAsync<T>(id: string, fn: Any, self: unknown, args: ArrayLike<unknown>): Promise<T> {
  return (Reflect.apply(fn, self, args) as Promise<T>).then(undefined, (e: unknown) => { fault(id, e); throw e; });
}

export function gone(name: string, id: string): never {
  throw new Error(`${name} does not exist while ${byId.get(id)?.label ?? id} is set this way`);
}

// Only mistakes in the code count. A rejected card or a dead network says nothing about the merge.
const isBug = (e: unknown): e is Error => (e instanceof TypeError || e instanceof ReferenceError || e instanceof RangeError) && !isOutage(e);

export function fault(id: string, e: unknown, now = Date.now()): void {
  if (!isBug(e) || core.blamed.has(e)) return;
  core.blamed.add(e);
  const recent = (core.faults.get(id) ?? []).filter((t) => now - t < WINDOW).concat(now);
  core.faults.set(id, recent);
  if (recent.length >= CRASHES) trip(id, e);
}

export function trip(id: string, e: unknown): void {
  const f = byId.get(id);
  if (!f || f.locked || core.tripped.has(id) || core.off.has(id)) return;
  const message = String((e as Error | undefined)?.message ?? e);
  core.tripped.set(id, message);
  core.own.set(id, { message });
  core.faults.delete(id);
  console.error(`[fuseboard] ${f.label} tripped: ${message}`);
  changed();
  core.report?.({ id, event: 'trip', message });
}

// ---- Outside services: stop calling when they stop answering, and try again by itself.

/** What code sees when it asks a service that is switched off or resting. */
export class SwitchedOff extends Error {
  override name = 'SwitchedOff';
  readonly status = 503;
  constructor(readonly breaker: string) { super(`${byId.get(breaker)?.label ?? breaker} is switched off`); }
}

// Told apart by name: a bundler may have put this file into the app more than once.
const isOff = (e: unknown): e is SwitchedOff => !!e && typeof e === 'object' && (e as Error).name === 'SwitchedOff' && 'breaker' in e;

const NETWORK = /^(ECONN|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_)/;
interface Loose { code?: unknown; name?: unknown; message?: unknown; cause?: unknown; status?: unknown; statusCode?: unknown; response?: { status?: unknown }; $metadata?: { httpStatusCode?: unknown } }

/** Did the other end fail to answer, as opposed to answering no? */
export function isOutage(e: unknown): boolean {
  if (!e || typeof e !== 'object' || isOff(e)) return false;
  const x = e as Loose;
  const status = x.status ?? x.statusCode ?? x.response?.status ?? x.$metadata?.httpStatusCode;
  if (typeof status === 'number') return status >= 500;
  if (typeof x.code === 'string' && NETWORK.test(x.code)) return true;
  if (x.name === 'TimeoutError') return true;
  if (e instanceof TypeError && /fetch failed|failed to fetch|load failed|networkerror/i.test(String(x.message))) return true;
  return x.cause !== e && isOutage(x.cause);
}

const resting = (id: string, now: number): boolean => {
  const r = core.resting.get(id);
  if (!r) return false;
  if (now < r.until) return true;
  r.until = now + r.wait; // this one call goes through to see whether they are back; if it never ends, another goes later
  return false;
};

/** `trying` marks the call that went through to see whether a resting service is back. */
function missed(id: string, e: unknown, trying: boolean): void {
  const r = core.resting.get(id);
  const now = Date.now();
  if (r) {
    if (!trying) return; // set off before the rest began, so it says nothing new
    r.wait = Math.min(r.wait * 2, LONGEST_REST); r.until = now + r.wait;
    core.report?.({ id, event: 'rest', message: r.message });
    return;
  }
  const n = (core.misses.get(id) ?? 0) + 1;
  core.misses.set(id, n);
  if (n < MISSES) return;
  const message = String((e as Error | undefined)?.message ?? e);
  core.misses.delete(id);
  core.resting.set(id, { until: now + FIRST_REST, wait: FIRST_REST, message });
  console.error(`[fuseboard] ${byId.get(id)?.label ?? id} is not answering, so it is being rested: ${message}`);
  changed();
  core.report?.({ id, event: 'rest', message });
}

/** The call ended without saying whether the service is there: the caller gave up, say. Let the next one try. */
function unsaid(id: string, trying: boolean): void { const r = core.resting.get(id); if (r && trying) r.until = Date.now(); }
const gaveUp = (e: unknown): boolean => (e as Error | null)?.name === 'AbortError';

function answered(id: string): void {
  core.misses.delete(id);
  if (!core.resting.delete(id)) return;
  console.error(`[fuseboard] ${byId.get(id)?.label ?? id} is answering again`);
  changed();
  core.report?.({ id, event: 'wake', message: 'answering again' });
}

const blankFor = (blank: Blank, id: string): unknown => { if (blank === 'error') throw new SwitchedOff(id); return blank === 'empty' ? [] : blank === 'null' ? null : undefined; };

/** Around a function that calls an outside service. `counts` is false where the call to fetch is already being watched. */
export function outlet<T>(id: string, call: () => T, blank: Blank, async: boolean, counts: boolean): T {
  const rested = counts ? resting(id, Date.now()) : (core.resting.get(id)?.until ?? 0) > Date.now();
  if (!on(id) || rested) {
    if (!async) return blankFor(blank, id) as T;
    return new Promise((ok) => { ok(blankFor(blank, id)); }) as T;
  }
  // While a service is being tried again, whoever happens to be the one trying gets the blank, not the error.
  const trying = core.resting.has(id);
  const bad = (e: unknown): T => {
    if (counts) { if (isOutage(e)) missed(id, e, trying); else if (isOff(e) || gaveUp(e) || isBug(e)) unsaid(id, trying); else answered(id); }
    if (blank !== 'error' && ((isOff(e) && e.breaker === id) || (trying && isOutage(e)))) return blankFor(blank, id) as T;
    throw e;
  };
  const good = <V>(v: V): V => { if (counts) answered(id); return v; };
  try {
    const r = call();
    return async ? (r as Promise<unknown>).then(good, bad) as T : good(r);
  } catch (e) { return bad(e); }
}

/** Stands in for fetch where the address belongs to somebody else. */
export function line(id: string): typeof fetch {
  return async (input, init) => {
    if (!on(id) || resting(id, Date.now())) throw new SwitchedOff(id);
    const trying = core.resting.has(id);
    const limit = init?.signal ? 0 : timeouts[id] ?? 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (limit) {
      // The limit is on how long they take to answer. Reading a long answer may take longer.
      const late = new AbortController(), theirs = input instanceof Request ? [input.signal] : [];
      timer = setTimeout(() => { late.abort(new DOMException(`no answer within ${limit} ms`, 'TimeoutError')); }, limit);
      init = { ...init, signal: AbortSignal.any([late.signal, ...theirs]) };
    }
    try {
      const r = await fetch(input, init);
      if (r.status >= 500) missed(id, new Error(`answered ${r.status}`), trying); else answered(id);
      return r;
    } catch (e) {
      if (isOutage(e)) missed(id, e, trying); else unsaid(id, trying);
      throw e;
    } finally { clearTimeout(timer); }
  };
}

// ---- Doors: endpoints and jobs, checked each time they are used rather than once at start-up.

const CLOSED = { error: 'switched_off', message: 'This is switched off for the moment. Please try again later.' };
const HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'retry-after': '60' };

/** Says "switched off" in the dialect of whichever server framework is asking. */
function closed(args: ArrayLike<unknown>): unknown {
  const [a, b] = Array.from(args, (x) => (x !== null && (typeof x === 'object' || typeof x === 'function') ? x as Record<string, unknown> : undefined));
  const answer = (): Response => new Response(JSON.stringify(CLOSED), { status: 503, headers: HEADERS });
  if (b && typeof b['setHeader'] === 'function' && typeof b['end'] === 'function') {          // Express, Next.js pages, plain Node
    const res = b as unknown as { statusCode: number; setHeader(k: string, v: string): void; end(s: string): void };
    res.statusCode = 503;
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    res.end(JSON.stringify(CLOSED));
    return undefined;
  }
  if (b && typeof b['code'] === 'function' && typeof b['send'] === 'function') {               // Fastify
    const reply = b as unknown as { code(n: number): { headers(h: object): { send(x: unknown): unknown } } };
    return reply.code(503).headers(HEADERS).send(CLOSED);
  }
  if (a && 'app' in a && 'res' in a && typeof a['set'] === 'function' && 'request' in a) {      // Koa
    const ctx = a as unknown as { status: number; body: unknown; set(h: object): void };
    ctx.set(HEADERS); ctx.status = 503; ctx.body = CLOSED;
    return undefined;
  }
  return answer();                                                                               // Hono, Next.js, anything on web standards
}

export function door<F extends Any>(id: string, handler: F): F {
  const f = function (this: unknown, ...args: unknown[]): unknown { return on(id) ? Reflect.apply(handler, this, args) : closed(args); };
  // Express tells error handlers apart by how many arguments they take.
  return Object.defineProperties(f, { length: { value: handler.length }, name: { value: handler.name } }) as unknown as F;
}

export const entry = <T>(id: string, call: () => T, args: ArrayLike<unknown>): T => (on(id) ? call() : closed(args) as T);

/** What it hands back can always be waited for, because schedulers often add a .catch(). */
export function job<F extends Any>(id: string, fn: F): F {
  return function (this: unknown, ...args: unknown[]): unknown { return on(id) ? Reflect.apply(fn, this, args) : Promise.resolve(); } as unknown as F;
}

// ---- Being told what to do.

export function set(id: string, isOn: boolean): boolean {
  const f = byId.get(id);
  if (!f || f.locked) return false;
  if (isOn) { core.off.delete(id); core.tripped.delete(id); core.own.delete(id); core.faults.delete(id); core.resting.delete(id); core.misses.delete(id); } else core.off.add(id);
  changed();
  return true;
}

export function apply(state: BoardState): void {
  if (state.rev !== undefined) { if (state.rev < core.rev) return; core.rev = state.rev; }
  core.heard = true;
  const off = new Set((state.off ?? []).filter((id) => byId.has(id)));
  const entries: [string, string][] = Array.isArray(state.tripped) ? state.tripped.map((id) => [id, 'tripped']) : Object.entries(state.tripped ?? {});
  const tripped = new Map(entries.filter(([id]) => byId.has(id)));
  // A trip of our own stands until these settings have taken it in. From then on they decide.
  for (const [id, t] of core.own) {
    if (off.has(id) || tripped.has(id) || (t.rev !== undefined && core.rev >= t.rev)) core.own.delete(id);
    else tripped.set(id, t.message);
  }
  const same = (a: { size: number; keys(): Iterable<string> }, b: { size: number; has(k: string): boolean }): boolean => a.size === b.size && [...a.keys()].every((k) => b.has(k));
  if (same(off, core.off) && same(tripped, core.tripped)) return;
  core.off = off; core.tripped = tripped;
  changed();
}

export function status(): { id: string; label: string; on: boolean; off: boolean; tripped: string | null; resting: string | null; with: string | null }[] {
  return manifest.map((f) => {
    const down = (id: string): boolean => core.off.has(id) || core.tripped.has(id);
    return { id: f.id, label: f.label, on: core.live.has(f.id), off: core.off.has(f.id), tripped: core.tripped.get(f.id) ?? null, resting: core.resting.get(f.id)?.message ?? null, with: down(f.id) ? null : f.needs.find(down) ?? null };
  });
}

interface NodeParts { http: typeof import('node:http'); https: typeof import('node:https') }

/** Keeps a line open to the board. If the board goes away, the last answer stands. Resolves on the first answer. */
function follow(url: string, token: string | undefined, { http, https }: NodeParts, heard: (s: BoardState) => void): Promise<void> {
  const root = url.replace(/\/$/, '');
  const auth: Record<string, string> = token ? { authorization: `Bearer ${token}` } : {};
  let last: BoardState = {};
  const take = (state: BoardState): void => { last = state; apply(state); };
  const tell = async (r: Report, wait = 1000): Promise<void> => {
    const mine = r.event === 'trip' ? core.own.get(r.id) : undefined;
    try {
      const res = await fetch(`${root}/report`, { method: 'POST', headers: { 'content-type': 'application/json', ...auth }, body: JSON.stringify({ ...r, from: core.name }), signal: AbortSignal.timeout(5000) });
      if (res.status >= 500) throw new Error(`the board answered ${res.status}`);
      const said = res.ok ? await res.json().catch(() => null) as { rev?: number } | null : null;
      if (mine && said?.rev !== undefined) { mine.rev = said.rev; take(last); }
    } catch {
      // A trip matters enough to say again. The rest is repeated anyway.
      if (mine) { const t = setTimeout(() => { if (core.own.get(r.id) === mine) void tell(r, Math.min(wait * 2, 30_000)); }, wait); (t as { unref?: () => void }).unref?.(); }
    }
  };
  core.report = (r) => { void tell(r); };
  return new Promise((ready) => {
    const listen = (wait: number): void => {
      let next = Math.min(wait * 2, 15_000), ended = false;
      const end = (why: string): void => {
        if (ended) return;
        ended = true;
        req.destroy();
        if (!core.heard) console.error(`[fuseboard] can't reach the board yet: ${why}`);
        setTimeout(() => { listen(next); }, next / 2 + Math.random() * next / 2).unref();
      };
      // Node's own client rather than fetch, because its socket can be told not to keep a finished script running.
      const req = (root.startsWith('https:') ? https : http).get(`${root}/events`, { headers: { accept: 'text/event-stream', ...auth }, agent: false }, (res) => {
        if (res.statusCode !== 200) { end(`the board answered ${res.statusCode}`); return; }
        let text = '';
        res.setEncoding('utf8');
        res.on('data', (more: string) => {
          text += more;
          for (let cut = text.indexOf('\n\n'); cut >= 0; cut = text.indexOf('\n\n')) {
            const data = text.slice(0, cut).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('');
            text = text.slice(cut + 2);
            if (!data) continue;
            let state: BoardState;
            try { state = JSON.parse(data) as BoardState; } catch { end('it said something that makes no sense'); return; }
            const fresh = next !== 500;
            next = 500;
            // A board restored from an old copy starts counting again, so a new line always wins.
            if (fresh) { core.rev = -1; for (const t of core.own.values()) delete t.rev; }
            take(state); heard(state); ready();
            if (fresh) for (const [id, t] of core.own) void tell({ id, event: 'trip', message: t.message });
          }
        });
        res.on('error', (e) => { end(e.message); });
        res.on('close', () => { end('the line closed'); });
      });
      req.on('socket', (s) => { s.unref(); });
      req.on('error', (e) => { end(e.message); });
      // The board says something every 15 seconds. Longer than that and the line is dead.
      req.setTimeout(40_000, () => { end('it went quiet'); });
    };
    listen(500);
  });
}

const visible = { set, status, subscribe, trip, apply };
(globalThis as { fuseboard?: typeof visible }).fuseboard ??= visible;

interface NodeProcess { pid: number; versions?: { node?: string }; env: Record<string, string | undefined>; getBuiltinModule?: (id: string) => unknown }
const proc = (globalThis as { process?: NodeProcess }).process;
if (first && proc?.versions?.node && proc.getBuiltinModule && proc.env['NEXT_PHASE'] !== 'phase-production-build') {
  const http = proc.getBuiltinModule('node:http') as typeof import('node:http');
  const https = proc.getBuiltinModule('node:https') as typeof import('node:https');
  const fs = proc.getBuiltinModule('node:fs') as typeof import('node:fs');
  const { AsyncLocalStorage } = proc.getBuiltinModule('node:async_hooks') as typeof import('node:async_hooks');
  const store = new AsyncLocalStorage<Scope>();
  // Timers and connections made during a request outlive it. Once it is over they follow the switches like everything else.
  core.scope = () => { const s = store.getStore(); return s && !s.over ? s.live : undefined; };
  core.name = `${(proc.getBuiltinModule('node:os') as typeof import('node:os')).hostname()}:${proc.pid}`;
  core.key = (proc.getBuiltinModule('node:crypto') as typeof import('node:crypto')).randomUUID();

  const where = proc.env['FUSEBOARD'];
  const spare = proc.env['FUSEBOARD_FALLBACK'];
  let seen = '';
  const read = (file: string): boolean => {
    try {
      const { mtimeMs, size, ino } = fs.statSync(file), now = [mtimeMs, size, ino].join();
      if (now === seen) return true;
      const state = JSON.parse(fs.readFileSync(file, 'utf8')) as BoardState;
      seen = now;
      core.own.clear(); // somebody has written the settings anew, so they win over a trip from before
      apply(state);
      return true;
    } catch { return false; /* missing or half written: the last answer stands */ }
  };
  let ready: Promise<unknown> | null = null;
  if (where && /^https?:/.test(where)) {
    // The last settings are a better start than everything on, even for the moment before the board answers.
    const had = !!spare && read(spare);
    core.heard = false;
    const keep = (s: BoardState): void => { if (!spare) return; try { fs.writeFileSync(spare + '.tmp', JSON.stringify({ off: s.off, tripped: s.tripped })); fs.renameSync(spare + '.tmp', spare); } catch { /* a spare copy is a nicety */ } };
    const late = new Promise<void>((ok) => { setTimeout(() => { if (!core.heard) console.error(`[fuseboard] starting without the board, ${had ? 'on the last settings it gave' : 'with everything on'}`); ok(); }, START_WAIT).unref(); });
    ready = Promise.race([follow(where, proc.env['FUSEBOARD_TOKEN'], { http, https }, keep), late]).finally(() => { ready = null; });
  } else if (where) {
    read(where);
    setInterval(() => { read(where); }, 1000).unref();
  }

  for (const { prototype } of [http.Server, https.Server]) {
    const emit = prototype.emit as (this: unknown, event: string, ...args: unknown[]) => boolean;
    prototype.emit = function (this: unknown, event: string, ...args: unknown[]): boolean {
      if (event !== 'request') return emit.call(this, event, ...args);
      const [req, res] = args as [import('node:http').IncomingMessage, import('node:http').ServerResponse];
      const url = req.url;
      // Next.js keeps pages it drew earlier, even from the build. After a change, the first visitor waits a moment while those are thrown away.
      if (refresh && core.stale && url !== refresh) {
        core.stale = false;
        const port = ((this as import('node:http').Server).address() as { port?: number } | null)?.port;
        const clear = fetch(`http://127.0.0.1:${port}${refresh}`, { method: 'POST', headers: { 'x-fuseboard-key': core.key }, signal: AbortSignal.timeout(5000) })
          .then((r) => { if (r.status !== 204) throw new Error(`it answered ${r.status}`); }).catch((e: unknown) => { console.error(`[fuseboard] pages drawn earlier could not be thrown away: ${String((e as Error).message)}`); });
        ready = Promise.all([ready, clear]).finally(() => { ready = null; });
      }
      const go = (): boolean => {
        const scope: Scope = { live: core.live, over: false };
        res.once('close', () => { scope.over = true; });
        return store.run(scope, () => {
          if (browser && url?.split('?')[0] === browser) {
            // Browsers learn which switches are off and nothing more.
            res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'public, max-age=2' }).end(JSON.stringify({ off: [...core.off], tripped: [...core.tripped.keys()] }));
            return true;
          }
          return emit.call(this, event, ...args);
        });
      };
      return ready && url !== refresh ? (void ready.then(() => { setImmediate(go); }), true) : go();
    } as typeof http.Server.prototype.emit;
  }
}

// In a browser: ask our own server now and then, and whenever the visitor comes back to the tab.
const asked = typeof document === 'undefined' ? null : (globalThis as { FUSEBOARD_URL?: string }).FUSEBOARD_URL ?? browser;
if (first && asked) {
  const pull = async (): Promise<void> => { try { const r = await fetch(asked, { signal: AbortSignal.timeout(4000) }); if (r.ok) apply(await r.json() as BoardState); } catch { /* the last answer stands */ } };
  const again = (): void => { setTimeout(() => { void (document.hidden ? Promise.resolve() : pull()).then(again); }, 8_000 + Math.random() * 4_000); };
  void pull().then(again);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void pull(); });
}
