// Fastify's own tests, run against Fastify with switches in it. Fastify is CommonJS throughout. See README.md here for how to set it up.
//   node fastify.mjs REPO on    everything on, against today's tests
//   node fastify.mjs REPO off   each switchable merge off in turn, against the tests as they stand once it is reverted for real
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { build } from '../engine/dist/index.js';

const [repo, mode] = process.argv.slice(2);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fastify-')), out = path.join(tmp, 'woven'), state = path.join(tmp, 'fuses.json');
const git = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: 'pipe' });
const merges = build(repo, out).board.fuses.filter((f) => f.type === 'merge');
const run = (off) => {
  fs.writeFileSync(state, JSON.stringify({ off }));
  const r = spawnSync('npx', ['borp', '--reporter=spec'], { cwd: out, env: { ...process.env, FUSEBOARD: state }, encoding: 'utf8', maxBuffer: 1e9 });
  const text = r.stdout + r.stderr, n = (what) => Number(text.match(new RegExp(`^ℹ ${what} (\\d+)`, 'm'))?.[1] ?? NaN);
  const failed = [...new Set((text.split('failing tests:')[1] ?? text.slice(-1500)).split('\n').filter((l) => /^\s*✖/.test(l)).map((l) => l.trim().replace(out + '/', '').replace(/ \([\d.]+ms\)/, '')))];
  return `${n('pass')} pass, ${n('fail')} fail, ${n('cancelled')} timed out${failed.length ? '\n     ' + failed.join('\n     ') : ''}`;
};
if (mode === 'on') console.log('everything on:', run([]));
else for (const f of merges.filter((x) => !x.locked && x.changes.length)) {
  const off = merges.filter((m) => m.id === f.id || m.needs.includes(f.id));
  const was = path.join(tmp, 'reverted');
  fs.rmSync(was, { recursive: true, force: true }); git(repo, 'worktree', 'prune');
  git(repo, 'worktree', 'add', '-q', '--detach', was, 'HEAD');
  try { for (const m of off.toReversed()) git(was, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'revert', '--no-edit', m.sha); } catch { console.log(f.label, 'git could not revert it'); continue; }
  fs.rmSync(path.join(out, 'test'), { recursive: true, force: true });
  fs.cpSync(path.join(was, 'test'), path.join(out, 'test'), { recursive: true });
  console.log(`${f.label} ${f.name.slice(0, 60)}, off with ${off.map((m) => m.label).join(' ')}:`, run([f.id]));
}
git(repo, 'worktree', 'prune');
