// Draws a board: every part of the product on its own breaker, grouped into circuits.
// Used by the board itself, by the report, and by the demo page.

const KIND = { page: 'Page', section: 'Page part', endpoint: 'Endpoint', job: 'Job', supplier: 'Outside service', store: 'Data', merge: 'Recent merge' };
const MERGES = 'Recent merges';
const LAST = ['Behind the scenes', 'Other endpoints', 'Outside services', 'Your data', MERGES];

const make = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids.filter((k) => k !== null && k !== undefined && k !== false)); return e; };
const list = (a) => (a.length < 2 ? a.join('') : a.slice(0, -1).join(', ') + ' and ' + a.at(-1));
const short = (a, n = 5) => list(a.length > n ? [...a.slice(0, n), `${a.length - n} more`] : a);

/** Works out how each switch stands from what has been switched, tripped or rested. */
export function standing(fuses, { off = [], tripped = {}, resting = {} }) {
  const gone = new Set(off);
  const down = (id) => gone.has(id) || id in tripped;
  return new Map(fuses.map((f) => {
    const cause = f.needs.find(down);
    const s = f.locked ? 'fixed' : f.id in tripped ? 'trip' : gone.has(f.id) ? 'off' : cause ? 'with' : f.id in resting ? 'rest' : 'on';
    return [f.id, { s, on: s === 'on' || s === 'fixed' || s === 'rest', cause, message: tripped[f.id] ?? resting[f.id]?.message ?? null }];
  }));
}
const id = (f) => f.id;

/**
 * now(): { build, off, tripped, resting, history }
 * flip(ids, on, why): change some. May be async, may throw.
 * direct: flip on the first tap, for a demo. Otherwise switching off is asked about first.
 * locked: look only.
 */
export function mountBoard(el, { now, flip, direct = false, locked = false, mains = false, picked = () => {}, hello = '' }) {
  el.classList.add('fb');
  const say = make('p', { className: 'fb-say', textContent: hello });
  say.setAttribute('role', 'status');
  const find = make('input', { type: 'search', className: 'fb-find', placeholder: 'Find something', id: 'fb-find' });
  find.setAttribute('aria-label', 'Find something on the board');
  const top = make('div', { className: 'fb-top' }, say, find);
  const rails = make('div', { className: 'fb-rails' });
  el.replaceChildren(top, rails);
  let chosen = null, before = new Map(), shape = '';
  const mods = new Map();
  const nameOf = (f) => (f.type === 'merge' ? f.label : f.name);
  const names = (ids, all) => ids.map((x) => { const f = all.find((y) => y.id === x); return f ? nameOf(f) : x; });

  find.oninput = () => { shape = ''; draw(); };

  function circuits(fuses) {
    const q = find.value.trim().toLowerCase();
    const m = new Map();
    for (const f of fuses) {
      if (q && !`${f.name} ${f.label} ${f.circuit ?? ''} ${f.where ?? ''}`.toLowerCase().includes(q)) continue;
      const c = f.type === 'merge' ? MERGES : f.circuit;
      m.set(c, [...(m.get(c) || []), f]);
    }
    const rank = (c) => LAST.indexOf(c);
    const order = ['page', 'endpoint', 'section', 'job', 'supplier', 'store'];
    for (const l of m.values()) l.sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind));
    return [...m].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b));
  }

  async function act(ids, on, why, said) {
    try { await flip(ids, on, why); say.textContent = said; } catch (e) { say.textContent = e.message; }
    draw();
  }

  function press(f) {
    const { build, ...rest } = now();
    const at = standing(build.fuses, rest);
    const me = at.get(f.id);
    if (f.locked) { say.textContent = `${nameOf(f)} is fixed in place: it ${f.locked}.`; pick(f.id); return; }
    if (locked) { pick(f.id); return; }
    if (me.on && me.s !== 'rest' && !direct) { pick(f.id, true); return; }
    if (me.on) {
      const took = build.fuses.filter((x) => !x.locked && at.get(x.id).on && x.needs.includes(f.id));
      void act([f.id], false, '', `${nameOf(f)} is off. ` + (f.type === 'merge' ? 'The code from before it is running.' : f.off) + (took.length ? ` ${list(took.map(nameOf))} went off with it: ${took.map((x) => `${nameOf(x)} ${(x.why[f.id] || '').replace(/\bit\b/, nameOf(f))}`).join('; ')}.` : ''));
    } else {
      const also = f.needs.filter((n) => !at.get(n)?.on);
      void act([...also, f.id], true, '', `${nameOf(f)} is on.` + (also.length ? ` ${list(names(also, build.fuses))} came on too, because ${nameOf(f)} builds on ${also.length > 1 ? 'them' : 'it'}.` : ''));
    }
    pick(f.id);
  }

  function pick(x) { chosen = chosen === x && !direct ? null : x; shape = ''; draw(); if (chosen) picked(chosen); }

  function main(circuit, fuses) {
    const { build, ...rest } = now();
    const at = standing(build.fuses, rest);
    const free = fuses.filter((f) => !f.locked);
    const on = !free.some((f) => at.get(f.id).on);
    void act(free.map(id), on, '', on ? `${circuit}: everything is back on.` : `${circuit}: everything is off.`);
  }

  function module(f) {
    const lever = make('button', { type: 'button' });
    const text = make('button', { type: 'button', className: 'fb-text' });
    const li = make('li', { className: 'fb-mod' }, lever, text);
    const m = { li, lever, text };
    if (f) { lever.onclick = () => press(m.f); text.onclick = () => pick(m.f.id); }
    return m;
  }

  function details(f, me, data) {
    const all = data.build.fuses;
    const box = make('li', { className: 'fb-more' });
    const row = (k, v, cls = '') => (v && v.length ? [make('dt', { textContent: k }), make('dd', { textContent: v, className: cls })] : []);
    const merge = f.type === 'merge';
    const goes = all.filter((x) => x.needs.includes(f.id));
    const facts = make('dl', {},
      ...row('Now', { on: 'On', off: 'Off', with: `Off, because ${nameOf(all.find((x) => x.id === me.cause) || { type: 'merge', label: me.cause })} is off`, trip: `Tripped by itself: ${me.message}`, rest: `Not answering, so it is being rested and tried again by itself: ${me.message}`, fixed: 'Always on' }[me.s]),
      ...row('If it is off', merge ? 'The code from before this merge runs instead.' : f.off),
      ...row('Goes off with it', short(goes.map(nameOf))),
      ...row('Who notices', short(names(f.touches || [], all))),
      ...row('Leans on', short(names(f.uses || [], all))),
      ...row('Today it can take down', short(names(f.takesDown || [], all)), 'warn'),
      ...row('Changed', merge ? `${f.changes.slice(0, 6).join(', ')} by ${f.author}` : f.changed ? new Date(f.changed).toLocaleDateString('en-IE', { day: 'numeric', month: 'long', year: 'numeric' }) : ''),
      ...row('Looked after by', f.owner || ''),
      ...row('Where', f.where || ''));
    box.append(make('h4', { textContent: merge ? `${f.label} ${f.name}` : f.name }), make('p', { textContent: f.locked ? `This one is fixed in place: it ${f.locked}.` : merge ? 'A recent merge' : `${KIND[f.kind]}${f.detail ? ': ' + f.detail : ''}` }), facts);
    if (!f.locked && !locked && !direct) {
      const off = !me.on;
      const why = make('input', { type: 'text', maxLength: 500, id: 'fb-why', placeholder: f.critical ? 'Say why. This one matters.' : 'Why? (optional)' });
      why.setAttribute('aria-label', 'Why');
      const go = make('button', { type: 'button', textContent: off ? 'Switch on' : 'Switch off', className: off ? '' : 'off' });
      const need = () => { go.disabled = f.critical && !off && !why.value.trim(); };
      why.oninput = need; need();
      go.onclick = async () => { go.disabled = true; await act(off ? [...f.needs.filter((n) => !standing(all, data).get(n)?.on), f.id] : [f.id], off, why.value.trim(), `${nameOf(f)} is ${off ? 'on' : 'off'}.`); pick(f.id); };
      box.append(make('div', { className: 'fb-act' }, off ? null : why, go));
    }
    const mine = (data.history || []).filter((h) => h.id === f.id).slice(0, 3);
    if (mine.length) box.append(...mine.map((h) => make('p', { textContent: happened(h, all) })));
    return box;
  }

  function draw() {
    const data = now();
    const { build } = data;
    const at = standing(build.fuses, data);
    find.hidden = build.fuses.length < 24;
    const plan = circuits(build.fuses);
    const next = JSON.stringify([plan.map(([c, l]) => [c, l.map(id)]), chosen]);
    const focus = document.activeElement?.closest?.('.fb-more');
    if (next !== shape && !(focus && el.contains(focus) && shape.endsWith(JSON.stringify(chosen) + ']') && find !== document.activeElement)) {
      shape = next; mods.clear();
      rails.replaceChildren(...plan.map(([circuit, l]) => {
        const ul = make('ul', { className: 'fb-mods' });
        const count = make('span');
        if (mains && !locked && l.some((f) => !f.locked)) {
          const m = module(null);
          m.li.dataset.main = ''; m.lever.onclick = m.text.onclick = () => main(circuit, l);
          m.text.append('All of these'); m.circuit = l; mods.set('main ' + circuit, m); ul.append(m.li);
        }
        for (const f of l) { const m = module(f); mods.set(f.id, m); ul.append(m.li); }
        mods.set('count ' + circuit, { count, l });
        const rail = make('section', { className: 'fb-rail' }, make('h3', {}, circuit, count), ul);
        if (l.length < 4 && !l.some((f) => f.id === chosen && !direct)) rail.dataset.small = '';
        return rail;
      }));
      const open = !direct && mods.get(chosen)?.li;
      if (open) {
        // Opens under the row the breaker sits in, so the row itself stays whole.
        const ul = open.parentElement, all = [...ul.children];
        const across = getComputedStyle(ul).gridTemplateColumns.split(' ').length;
        all[Math.min(all.length, Math.ceil((all.indexOf(open) + 1) / across) * across) - 1].after(details(build.fuses.find((f) => f.id === chosen), at.get(chosen), data));
      }
      if (!plan.length) rails.append(make('p', { textContent: 'Nothing here goes by that name.' }));
    }
    const picked_ = build.fuses.find((f) => f.id === chosen);
    const feels = new Set(picked_ ? [...(picked_.touches || []), ...build.fuses.filter((x) => x.needs.includes(chosen)).map(id)] : []);
    for (const [key, m] of mods) {
      if (m.count) { const off = m.l.filter((f) => !at.get(f.id).on).length; m.count.textContent = off ? `${off} of ${m.l.length} off` : `${m.l.length} on`; continue; }
      const f = m.circuit ? null : build.fuses.find((x) => x.id === key);
      const s = m.circuit ? (m.circuit.some((x) => !x.locked && at.get(x.id).on) ? 'on' : 'off') : at.get(key).s;
      m.f = f; m.li.dataset.s = s;
      if (m.shown !== s) m.lever.innerHTML = `<div class="fb-body">${s === 'fixed' ? '' : `<div class="fb-slot"><i>${{ on: 'On', off: 'Off', with: 'Off', trip: 'Trip', rest: 'Rest' }[s]}</i></div>`}</div>`;
      m.shown = s;
      if (s === 'fixed') { m.lever.removeAttribute('role'); m.lever.removeAttribute('aria-checked'); } else { m.lever.setAttribute('role', 'switch'); m.lever.setAttribute('aria-checked', String(s === 'on' || s === 'rest')); }
      m.lever.setAttribute('aria-label', f ? (f.type === 'merge' ? `${f.label} ${f.name}` : f.name) : 'All of these');
      if (!f) continue;
      m.li.toggleAttribute('data-picked', key === chosen);
      m.li.toggleAttribute('data-feels', feels.has(key));
      const title = f.type === 'merge' ? f.label : f.name, sub = f.type === 'merge' ? f.name : KIND[f.kind];
      if (m.text.dataset.t !== title + sub) { m.text.dataset.t = title + sub; m.text.replaceChildren(title, make('small', { textContent: sub })); }
      if (before.size && before.get(key) !== s) {
        if (s === 'trip') say.textContent = `${nameOf(f)} tripped by itself: ${at.get(key).message}. The code from before it has taken over.`;
        if (s === 'rest') say.textContent = `${f.name} stopped answering, so the app has stopped asking. It will keep trying by itself.`;
        if (s === 'on' && before.get(key) === 'rest') say.textContent = `${f.name} is answering again.`;
      }
    }
    before = new Map([...at].map(([k, v]) => [k, v.s]));
  }
  draw();
  return { draw, pick, say: (t) => { say.textContent = t; } };
}

/** One event in plain words. */
export function happened(h, fuses) {
  const f = fuses.find((x) => x.id === h.id);
  const what = f ? (f.type === 'merge' ? `${f.label} ${f.name}` : f.name) : h.id;
  const when = new Date(h.at).toLocaleString('en-IE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const why = h.why ? `: ${h.why}` : '';
  const said = ({
    switch: `${h.who} switched ${what} ${h.on ? 'on' : 'off'}${why}`,
    trip: `${what} tripped by itself in ${h.who}${why}`,
    rest: `${what} stopped answering ${h.who}${why}`,
    wake: `${what} is answering again`,
    manifest: `${h.who} sent a new build`,
  }[h.kind] ?? `${what} changed`);
  return `${when}. ${said[0].toUpperCase()}${said.slice(1)}`;
}
