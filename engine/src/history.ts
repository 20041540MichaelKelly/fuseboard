// Reads the last few merges on the current branch. Each one becomes a switch.
import { execFileSync, spawnSync } from 'node:child_process';
import type { Merge, Options, Tree } from './types.js';

const MAX = 1 << 30;

export function git(repo: string, args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: MAX, stdio: ['ignore', 'pipe', 'pipe'] });
}

/** Merges on the first-parent line, oldest first, plus the commit they all sit on. */
export function merges(repo: string, { last = 20, days = 0, keep = [] }: Options = {}): { base: string; list: Merge[] } {
  const raw = git(repo, ['log', '--first-parent', '--format=%H%x1f%P%x1f%ct%x1f%an%x1f%s%x1f%b%x1e', 'HEAD']);
  const all: Merge[] = raw.split('\x1e').map((r) => r.replace(/^\n/, '')).filter(Boolean).map((r) => {
    const [sha = '', parents = '', time = '0', author = '', subject = '', body = ''] = r.split('\x1f');
    return { sha, parent: parents.split(' ')[0] || null, time: +time * 1000, author, ...name(sha, subject, body) };
  });
  const seen = new Set<string>();
  for (const m of all) {
    if (seen.has(m.id)) Object.assign(m, { id: m.sha.slice(0, 7), label: m.sha.slice(0, 7) });
    seen.add(m.id);
  }
  const since = days ? Date.now() - days * 864e5 : 0;
  let n = all.findIndex((m, i) => i >= last || m.time < since || !m.parent);
  if (n < 0) n = all.length;
  // A switch that is off must never age out: that would turn it back on by accident.
  for (const id of keep) {
    const at = all.findIndex((m) => m.id === id);
    if (at >= n && all[at]!.parent) n = at + 1;
  }
  const list = all.slice(0, n).reverse();
  return { base: (list.length ? list[0]!.parent : all[0]?.sha) ?? '', list };
}

function name(sha: string, subject: string, body: string): Pick<Merge, 'id' | 'label' | 'title'> {
  const merge = subject.match(/^Merge pull request #(\d+)/);
  if (merge?.[1]) return { id: merge[1], label: '#' + merge[1], title: body.trim().split('\n')[0] || subject };
  const squash = subject.match(/^(.*?)\s*\(#(\d+)\)$/);
  if (squash?.[2]) return { id: squash[2], label: '#' + squash[2], title: squash[1] ?? '' };
  return { id: sha.slice(0, 7), label: sha.slice(0, 7), title: subject };
}

/** path -> blob id for one commit. */
export function tree(repo: string, sha: string): Tree {
  const out: Tree = new Map();
  for (const row of git(repo, ['ls-tree', '-r', '-z', sha]).split('\0')) {
    const m = row.match(/^(\d+) blob (\w+)\t(.*)$/s);
    if (m?.[2] && m[3] && m[1] !== '120000') out.set(m[3], m[2]);
  }
  return out;
}

/** Loads many blobs in one git process. */
export function blobs(repo: string, ids: Iterable<string>, cache = new Map<string, string>()): Map<string, string> {
  const want = [...new Set(ids)].filter((id) => !cache.has(id));
  if (!want.length) return cache;
  const r = spawnSync('git', ['-C', repo, 'cat-file', '--batch'], { input: want.join('\n') + '\n', maxBuffer: MAX });
  if (r.status !== 0) throw new Error('git cat-file failed: ' + r.stderr);
  let at = 0;
  for (const id of want) {
    const eol = r.stdout.indexOf(10, at);
    const size = Number(r.stdout.toString('utf8', at, eol).split(' ')[2]);
    cache.set(id, r.stdout.toString('utf8', eol + 1, eol + 1 + size));
    at = eol + 1 + size + 1;
  }
  return cache;
}
