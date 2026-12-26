// Hono's own tests, run against Hono with switches in it. See README.md here for how to set it up.
//   node hono.mjs REPO TOOLS on    everything on, against today's tests
//   node hono.mjs REPO TOOLS off   each switchable merge off in turn, against the tests as they stand once it is reverted for real
import os from 'node:os';
import { build } from '../engine/dist/index.js';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs'; import path from 'node:path';
const [repo, tools, mode] = process.argv.slice(2);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hono-')), out = path.join(tmp, 'woven'), state = path.join(tmp, 'fuses.json'), report = path.join(tmp, 'report.json');
const git = (d, ...a) => execFileSync('git', ['-C', d, ...a], { encoding: 'utf8', stdio: 'pipe' });
const manifest = build(repo, out, { last: 30 }).board.fuses.filter((f) => f.type === 'merge');
const vt = (dir) => {
  const r = spawnSync('node', [path.join(tools, 'node_modules/vitest/vitest.mjs'), 'run', '--root', dir, '--config', path.join(tools, 'config.mjs'), '--reporter=json', `--outputFile=${report}`], { cwd: dir, env: { ...process.env, FUSEBOARD: state, HROOT: dir, CI: '1' }, encoding: 'utf8', maxBuffer: 1e9 });
  try { const j = JSON.parse(fs.readFileSync(report, 'utf8')); fs.rmSync(report); return { pass: j.numPassedTests, fail: j.numFailedTests, files: j.numTotalTestSuites, failed: j.testResults.flatMap((t) => t.assertionResults.filter((a) => a.status === 'failed').map((a) => path.relative(dir, t.name) + ' > ' + a.fullName)).concat(j.testResults.filter((t) => t.status === 'failed' && !t.assertionResults.length).map((t) => path.relative(dir, t.name) + ' ! ' + t.message.slice(0, 200))) }; }
  catch (e) { return { err: (r.stdout + r.stderr).slice(-1500) }; }
};
if (mode === 'on') {
  fs.writeFileSync(state, '{"off":[]}');
  console.log('woven ', JSON.stringify(vt(out)).slice(0, 1800));
} else {
  const isTest = (p) => /\.test\.tsx?$/.test(p);
  for (const f of manifest.filter((f) => !f.locked && f.changes.length )) {
    const off = manifest.filter((m) => m.id === f.id || m.needs.includes(f.id)).map((m) => m.id);
    const wt = path.join(tmp, 'reverted'); fs.rmSync(wt, { recursive: true, force: true }); git(repo, 'worktree', 'prune');
    git(repo, 'worktree', 'add', '-q', '--detach', wt, 'HEAD');
    let clean = true;
    for (const m of manifest.toReversed().filter((m) => off.includes(m.id))) { try { git(wt, '-c', 'user.name=t', '-c', 'user.email=t@e.c', 'revert', '--no-edit', ...(git(repo, 'rev-list', '--parents', '-n1', m.sha).trim().split(' ').length > 2 ? ['-m', '1'] : []), m.sha); } catch { clean = false; break; } }
    if (!clean) { console.log(f.label, 'git could not revert'); continue; }
    for (const t of git(repo, 'ls-files', 'src').split('\n').filter(isTest)) fs.copyFileSync(path.join(repo, t), path.join(out, t));
    for (const t of git(repo, 'ls-files', 'src').split('\n').filter(isTest)) { if (fs.existsSync(path.join(wt, t))) fs.copyFileSync(path.join(wt, t), path.join(out, t)); else fs.rmSync(path.join(out, t), { force: true }); }
    fs.writeFileSync(state, JSON.stringify({ off: [f.id] }));
    const r = vt(out);
    console.log(f.label, f.name.slice(0, 50), '| off', off.join(), '|', r.err ? 'ERR ' + r.err : `${r.pass} pass ${r.fail} fail`, r.failed?.slice(0, 5).join('\n     ') || '');
  }
}
