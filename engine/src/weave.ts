// Writes the source back out with both versions of everything a switchable merge changed.
import MagicString from 'magic-string';
import type { Decl, FileInfo, Ref } from './types.js';
import type { Plan } from './plan.js';
import type { Door, Gate, Survey } from './survey.js';
import { layout, type Layout } from './layout.js';

export const layoutOf = (p: Plan): Layout => layout(p.scanner.repo, p.tree, (f) => p.read(f));

/** Returns the files that had to change, by path. Everything else in the repo is left exactly as it is. */
export function weave(p: Plan, s: Survey | null = null, l: Layout = layoutOf(p)): Map<string, string> {
  const { live, head } = p;
  const files = new Map<string, string>();
  const gatesOf = (key: string): Gate[] => s?.gates.get(key) ?? [];
  const versionsOf = (key: string) => live.get(key) ?? [];
  // Where a declaration is just as it was, use the copy in today's file: that is the one the survey marked up.
  const today = (key: string, d: Decl | null): Decl | null => {
    if (!d) return null;
    const [file = '', name = ''] = key.split('::');
    const f = head.get(file);
    const cut = name.indexOf('.');
    const h = f?.decls.get(name) ?? (cut > 0 ? f?.decls.get(name.slice(0, cut))?.members?.get(name.slice(cut + 1)) : undefined);
    return h && h.norm === d.norm ? h : d;
  };
  const switched = (key: string): boolean => (live.get(key)?.length || 0) > 1 && p.kindOf(key) !== 'class';
  const isValue = (key: string): boolean => p.kindOf(key) === 'value';
  const tag = (id: string): string => (/^\d+$/.test(id) ? '$pr' + id : '$' + id);

  // For each component: every switch that can change what it draws, found by following what it calls.
  const reach = (key: string): { ids: string[]; remount: string[] } => {
    const ids = new Set<string>(), remount = new Set<string>(), seen = new Set([key]);
    const go = (k: string): void => {
      for (const v of live.get(k) || []) for (const r of v.d?.refs || []) {
        const t = r.target;
        if (!t || seen.has(t) || p.kindOf(t) === 'component') continue;
        seen.add(t);
        if (switched(t)) for (const w of versionsOf(t).slice(1)) { ids.add(p.idOf(w.by)); if (/::use[A-Z]/.test(t)) remount.add(p.idOf(w.by)); }
        go(t);
      }
    };
    go(key);
    // A remembered value would outlive the switch, so these start afresh when one flips.
    const remembers = (live.get(key) || []).some((v) => v.d?.hooks);
    return { ids: [...ids], remount: [...(remembers ? ids : remount)] };
  };

  const retained = new Map<string, string[]>();
  for (const [key, vs] of live) {
    const [file = '', name = ''] = key.split('::');
    if (vs.length > 1 && !vs[0]?.d?.member && !vs.at(-1)!.d?.member && !head.get(file)?.decls.has(name)) retained.set(file, [...(retained.get(file) || []), key]);
  }

  for (const file of new Set([...head.keys(), ...retained.keys()])) {
    const info: FileInfo = head.get(file) || { file, text: '', decls: new Map(), effects: [], exports: [], imports: new Map(), top: new Set(), directive: null, directives: 0 };
    const side = s?.side(file) ?? 'client';
    const doors = s?.doors.get(file) ?? [];
    // Everything a 'use server' or 'use cache' file exports has to be async, and may not mention `this` or `arguments`.
    const strict = /^use (server|cache)/.test(info.directive ?? '');
    const typed = /\.[cm]?tsx?$/.test(file);
    const requires = l.requires(file, retained.get(file)?.flatMap((k) => versionsOf(k).flatMap((v) => v.d?.text ?? []))[0]);
    const ms = new MagicString(info.text || ' ');
    const added = new Map<string, string>(); // local name -> import line
    let usesReact = false, usesCore = false, usesServer = false, touched = false;
    const outName = (key: string): string => {
      const [f = '', name = ''] = key.split('::');
      return retained.get(f)?.includes(key) && f === file && info.top.has(name) ? name + '$kept' : name;
    };
    const addImport = (local: string, what: string, spec: string): string => {
      const from = JSON.stringify(spec);
      for (let name = local, k = 1; ; name = `${local}$${k++}`) {
        const l = requires ? `const ${what === '*' ? name : `{ ${what === name ? name : `${what}: ${name}`} }`} = require(${from});` : what === '*' ? `import * as ${name} from ${from};` : what === 'default' ? `import ${name} from ${from};` : `import { ${what === name ? name : `${what} as ${name}`} } from ${from};`;
        const mine = added.get(name);
        if (mine === l) return name;
        if (mine === undefined && !info.top.has(name)) { added.set(name, l); return name; }
      }
    };

    // What to write in place of one identifier, or null to leave it alone.
    const reroute = (r: Ref, own: boolean): string | null => {
      if (r.target && switched(r.target) && isValue(r.target)) {
        const get = r.target.split('::')[1] + '$v';
        const text = `(${r.imp && !r.target.startsWith(file + '::') ? addImport(get, get, r.imp.spec) : get}())`;
        return r.shorthand ? `${r.name}: ${text}` : text;
      }
      let name = r.name;
      if (r.imp && r.imp.local !== 'require') {
        const now = info.imports.get(r.imp.local);
        if (own && !(now && now.from === r.imp.from && now.what === r.imp.what)) name = addImport(r.imp.local, r.imp.what, r.imp.spec);
      } else if (r.target === `${file}::${r.name}` && !r.viaNamespace) name = outName(r.target);
      return name === r.name ? null : r.shorthand ? `${r.name}: ${name}` : name;
    };

    // Writes one stretch of source into place: names that moved, and the doors that stand in it.
    const lay = (into: MagicString, from: number, to: number, refs: Ref[], own: boolean): boolean => {
      let any = false;
      for (const r of refs) { const t = reroute(r, own); if (t !== null) { into.overwrite(r.at, r.end, t); any = true; } }
      for (const d of own ? [] : doors) {
        if (d.at < from || d.end > to) continue;
        any = usesCore = true;
        hang(into, d);
      }
      return any;
    };
    const hang = (into: MagicString, d: Door): void => {
      if (d.as === 'line') { into.overwrite(d.at, d.end, `__f.line(${JSON.stringify(d.id)})`); return; }
      into.prependRight(d.at, `__f.${d.as}(${JSON.stringify(d.id)}, `);
      into.appendLeft(d.end, ')');
    };
    // Puts a call to one declaration behind every breaker that covers it.
    const seal = (expr: string, gates: Gate[], async: boolean, args: string): string => gates.reduce((inner, g) => {
      usesCore = true;
      return g.as === 'entry' ? `__f.entry(${JSON.stringify(g.id)}, () => ${inner}, ${args})` : `__f.outlet(${JSON.stringify(g.id)}, () => ${inner}, ${JSON.stringify(g.blank)}, ${async}, ${g.counts})`;
    }, expr);

    const allRefs = (d: Decl): Ref[] => (d.members ? [d, ...d.members.values()].flatMap((m) => m.refs) : d.refs);
    const render = (d: Decl, name: string): string => {
      const s = new MagicString(d.text);
      const own = d.text !== info.text;
      lay(s, d.start, d.end, allRefs(d), own);
      // An older version calls the same service, so its line is watched too.
      const service = own && gatesOf(d.key).filter((g) => g.as === 'outlet' && !g.counts);
      if (service && service.length === 1) for (const f of d.fetches) { s.overwrite(f.at, f.end, `__f.line(${JSON.stringify(service[0]!.id)})`); usesCore = true; }
      const nameless = d.nameAt < 0;
      if (!nameless) s.overwrite(d.nameAt, d.nameEnd, name);
      const body = s.slice(d.code, d.end).trim();
      return nameless ? `const ${name} = ${body.replace(/;$/, '')};` : body;
    };

    // Both versions of one method, side by side inside the class, and the real name choosing between them.
    const memberBlock = (key: string, cls: Decl): string => {
      const vs = versionsOf(key);
      const last = vs.findLast((v) => v.d)!.d!;
      usesCore = true;
      const picks = vs.map((v, k) => ({ id: k ? p.idOf(v.by) : null, d: today(key, v.d), as: `${last.short}$${cls.name}${k ? tag(p.idOf(v.by)) : '$was'}` }));
      type Pick = (typeof picks)[number];
      const [floor, ...rest] = picks as [Pick, ...Pick[]];
      const field = last.form.endsWith('field'), getter = last.form.endsWith('getter');
      const args = field ? 'a' : 'arguments';
      const absent = cls.super && !last.short!.startsWith('#') ? (getter ? `super.${last.short}` : `super.${last.short}?.apply(this, ${args})`) : getter ? 'undefined' : `__f.gone(${JSON.stringify(last.name)}, ${JSON.stringify(rest[0]?.id)})`;
      const use = (x: Pick): string => {
        if (!x.d) return absent;
        const it = `this.${x.as}`;
        if (getter) return x.id ? `__f.run(${JSON.stringify(x.id)}, () => ${it}, this, [])` : it;
        return x.id ? `__f.${x.d.async ? 'runAsync' : 'run'}(${JSON.stringify(x.id)}, ${it}, this, ${args})` : `${it}.apply(this, ${args})`;
      };
      const chain = seal(rest.toReversed().map((x) => `__f.on(${JSON.stringify(x.id)}) ? ${use(x)}\n      : `).join('') + use(floor), gatesOf(key), last.async, args);
      const st = last.form.startsWith('static') ? 'static ' : '';
      const out = picks.filter((x) => x.d).map((x) => render(x.d!, x.as).replace(/;?$/, field ? ';' : ''));
      const any = typed ? ': any' : '', list_ = typed && !getter ? '...a: any[]' : '';
      out.push(field ? `${st}${last.short} = (...a${typed ? ': any[]' : ''})${any} => ${chain};` : `${st}${getter ? 'get ' : ''}${last.short}(${list_})${any} {\n    return ${chain};\n  }`);
      return out.join('\n\n  ');
    };

    const block = (key: string): string => {
      if (p.kindOf(key) === 'class') { const d = versionsOf(key).findLast((v) => v.d)!.d!; const n = outName(key); return `${d.exported && !d.isDefault && n === d.name ? 'export ' : ''}${render(d, n)}${d.isDefault ? `\nexport default ${n};` : d.exported && n !== d.name ? `\nexport { ${n} as ${d.name} };` : ''}`; }
      const vs = versionsOf(key);
      const gates = gatesOf(key);
      const name = outName(key) === 'default' ? '_default' : outName(key);
      const last = vs.findLast((v) => v.d)!.d!;
      const kind = p.kindOf(key);
      const picks = vs.map((v, k) => ({ id: k ? p.idOf(v.by) : null, d: today(key, v.d), as: name + (k ? tag(p.idOf(v.by)) : vs.length > 1 ? '$was' : '$only') }));
      type Pick = (typeof picks)[number];
      const [floor, ...rest] = picks as [Pick, ...Pick[]];
      const out = picks.filter((x) => x.d).map((x) => render(x.d!, x.as));
      const newest = rest.toReversed();
      const q = JSON.stringify;
      const pub = last.isDefault ? 'export default ' : last.exported && name === key.split('::')[1] ? 'export ' : '';
      if (kind === 'component') {
        const only = (x: Pick): string => (x.d ? x.as : 'null');
        const g = gates.find((x) => x.as === 'section' || x.as === 'page');
        const gate = g ? `{ id: ${q(g.id)}, sign: ${g.as === 'page'} }` : 'null';
        const list = `[${newest.map((x) => `[${q(x.id)}, ${only(x)}]`).join(', ')}]`;
        const { ids, remount } = reach(key);
        if (side === 'client') usesReact = true; else usesServer = true;
        const draw = side === 'client' ? `__r.slot(props, ${list}, ${only(floor)}, ${q(ids)}, ${q(remount)}, ${gate})` : `__s.${side === 'server' ? 'server' : 'either'}(props, ${list}, ${only(floor)}, ${gate})`;
        const as = picks.findLast((x) => x.d)!;
        const mine = `Parameters<typeof ${as.as}>[0]`;
        const type = !typed ? '' : /[=(]\s*(React\.)?memo\b/.test(as.d!.text.slice(as.d!.start, as.d!.end).slice(0, 200)) ? ': any' : `: ${mine} extends undefined ? {} : ${mine}`;
        if (typed && last.header) out.push(`${pub}function ${name}${last.header};`);
        out.push(`${pub}function ${name}(props${last.header ? ': any' : type})${typed ? ': any' : ''} {\n  return ${draw};\n}`);
      } else {
        usesCore = true;
        const none = (id: string | null | undefined): string => `__f.gone(${q(name)}, ${q(id)})`;
        if (kind === 'value') {
          const chain = newest.map((x) => `__f.on(${q(x.id)}) ? ${x.d ? x.as : none(x.id)} : `).join('') + (floor.d ? floor.as : none(rest[0]?.id));
          out.push(`${last.exported ? 'export ' : ''}function ${name}$v() {\n  return ${chain};\n}`);
          out.push(`${last.isDefault ? 'export default' : (last.exported ? 'export ' : '') + `const ${name} =`} ${picks.findLast((x) => x.d)!.as};`);
        } else {
          const plain = strict || !!last.directive, self = plain ? 'undefined' : 'this', args = plain ? 'a' : 'arguments';
          const fnWord = strict || last.directive ? 'async function' : 'function';
          const chain = newest.map((x) => `__f.on(${q(x.id)}) ? ${x.d ? `__f.${x.d.async ? 'runAsync' : 'run'}(${q(x.id)}, ${x.as}, ${self}, ${args})` : none(x.id)}\n    : `).join('');
          // Whoever imports it still sees its real type.
          const real = `typeof ${picks.findLast((x) => x.d)!.as}`;
          const type = typed && fnWord === 'function' ? `${pub}function ${name}${last.header ?? `(...a: Parameters<${real}>): ReturnType<${real}>`};\n` : '';
          const body = seal(`${chain}${floor.d ? `${floor.as}.apply(${self}, ${args})` : none(rest[0]?.id)}`, gates, last.async, args);
          out.push(`${type}${pub}${fnWord} ${name}(${plain ? `...a${typed ? ': any[]' : ''}` : typed ? 'this: any' : ''})${!typed ? '' : fnWord === 'function' ? ': any' : ': Promise<any>'} {\n${last.directive === 'use server' ? "  'use server';\n" : ''}  return ${body};\n}`);
        }
      }
      if (last.exported && !last.isDefault && name !== key.split('::')[1]) out.push(`export { ${name} as ${key.split('::')[1]} };`);
      return out.join('\n\n');
    };

    for (const [name, d] of info.decls) {
      const key = file + '::' + name;
      if (d.kind === 'class') {
        const members = d.members!;
        const keys = [...live.keys()].filter((k) => k.startsWith(key + '.') && (switched(k) || gatesOf(k).length));
        for (const k of keys) {
          const m = members.get(k.slice(key.length + 1));
          if (m) ms.overwrite(m.start, m.end, memberBlock(k, d)); else ms.appendLeft(d.open!, `\n  ${memberBlock(k, d)}\n`);
        }
        if (d.component && [...members.keys()].some((m) => reach(key + '.' + m).ids.length || switched(key + '.' + m))) { ms.appendLeft(d.open!, '\n  __fuse = __r.watch(this);\n'); usesReact = true; }
        const done = (at: number): boolean => keys.some((k) => { const m = members.get(k.slice(key.length + 1)); return !!m && at >= m.start && at < m.end; });
        for (const r of allRefs(d)) if (!done(r.at)) { const t = reroute(r, false); if (t !== null) { ms.overwrite(r.at, r.end, t); touched = true; } }
        for (const x of doors) if (x.at >= d.start && x.end <= d.end && !done(x.at)) { hang(ms, x); touched = usesCore = true; }
        touched ||= keys.length > 0 || usesReact;
        continue;
      }
      if (switched(key) || gatesOf(key).length) { ms.overwrite(d.start, d.end, block(key)); touched = true; continue; }
      const watch = d.kind === 'component' && side === 'client' ? reach(key) : { ids: [], remount: [] };
      if (watch.ids.length) { ms.overwrite(d.start, d.end, block(key)); touched = true; continue; }
      touched = lay(ms, d.start, d.end, d.refs, false) || touched;
    }
    for (const e of info.effects) touched = lay(ms, e.start, e.end, e.refs, false) || touched;
    for (const key of retained.get(file) || []) { ms.append('\n\n' + block(key)); touched = true; }
    if (!touched) continue;

    const lines = [...added.values()];
    if (usesCore) lines.push(l.load(file, '__f', 'runtime'));
    if (usesReact) lines.push(l.load(file, '__r', 'react'));
    if (usesServer) lines.push(l.load(file, '__s', 'server'));
    const bang = info.text.startsWith('#!') ? info.text.indexOf('\n') + 1 : 0;
    ms.appendLeft(Math.max(info.directives, bang), `${info.directives ? '\n' : ''}${lines.join('\n')}\n`);
    // The compiler only takes this line at the very top, before any 'use client'.
    const text = ms.toString().trimStart();
    const first = bang ? text.indexOf('\n') + 1 : 0;
    files.set(file, `${text.slice(0, first)}// @ts-nocheck\n${text.slice(first)}`);
  }
  return files;
}
