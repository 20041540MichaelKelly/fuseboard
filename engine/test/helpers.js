import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const temp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'fuse-'));
export const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' });

/** A throwaway repo: each step after the first is one merged pull request. */
export function repo(steps) {
  const dir = temp();
  git(dir, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) git(dir, 'config', k, v);
  steps.forEach((files, i) => {
    for (const [f, t] of Object.entries(files)) {
      const to = path.join(dir, f);
      if (t === null) { fs.rmSync(to); continue; }
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, t);
    }
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', i ? `Step ${i} (#${i})` : 'Start');
  });
  return dir;
}

let n = 0;
export async function load(dir, entry) {
  const out = path.join(temp(), 'out.mjs');
  await esbuild.build({ entryPoints: [path.join(dir, entry)], bundle: true, format: 'esm', platform: 'node', outfile: out, jsx: 'automatic', nodePaths: [path.join(ROOT, 'node_modules')], logLevel: 'error', banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } });
  return import(pathToFileURL(out).href + '?' + n++);
}

/** Every set of switches that can really occur: nothing is on without what it builds on. */
export function states(manifest) {
  const free = manifest.filter((f) => !f.locked);
  const out = [];
  for (let bits = 0; bits < 1 << free.length; bits++) {
    const on = new Set(free.filter((_, i) => bits & (1 << i)).map((f) => f.id));
    if (free.every((f) => !on.has(f.id) || f.needs.every((id) => on.has(id)))) out.push(on);
  }
  return out;
}

/** Bundles src/main.ts and runs it as a server that says which port it took. */
export async function start(dir, env) {
  const out = path.join(temp(), 'server.mjs');
  await esbuild.build({ entryPoints: [path.join(dir, 'src/main.ts')], bundle: true, format: 'esm', platform: 'node', outfile: out, logLevel: 'error' });
  const child = spawn('node', [out], { env: { ...process.env, ...env } });
  let log = '';
  child.stderr.on('data', (d) => (log += d));
  const port = await new Promise((ok) => child.stdout.on('data', (d) => { const m = String(d).match(/port (\d+)/); if (m) ok(m[1]); }));
  return { get: async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return r.status + ' ' + (await r.text()); }, stop: () => child.kill(), log: () => log };
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export const until = async (f, ms = 5000) => { const end = Date.now() + ms; for (;;) { if (await f()) return; if (Date.now() > end) throw new Error('gave up waiting for ' + f); await wait(20); } };
