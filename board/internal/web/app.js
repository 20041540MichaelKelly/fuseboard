import { happened, mountBoard } from './board.js';

const $ = (id) => document.getElementById(id);
let board = '', view = null, ui = null, feed = null, me = null, asked = 0, again = 0;

async function ask(path, body) {
  const r = await fetch('/v1/' + path, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-fuseboard': '1' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = r.status === 204 ? null : await r.json();
  if (r.status === 401 && path !== 'sign-in') { gate(); }
  if (!r.ok) throw Object.assign(new Error(j?.error ?? 'The board did not answer.'), { status: r.status });
  return j;
}

function gate() { $('gate').hidden = false; $('past').hidden = true; $('board').replaceChildren(); $('board').className = ''; $('out').hidden = true; $('line').textContent = ''; feed?.close(); clearTimeout(again); ui = null; asked++; $('token').focus(); }

async function refresh() {
  const turn = ++asked, of = board;
  const got = await ask(`boards/${of}?events=60`);
  if (turn !== asked || of !== board) return; // a later question has been asked, and its answer is the one to show
  view = got;
  view.build ??= { app: { name: board }, fuses: [] };
  if (!ui) {
    ui = mountBoard($('board'), {
      now: () => view, locked: me.role !== 'operator', hello: me.role === 'operator' ? 'Tap a breaker to switch it. Tap a name to see what it does.' : 'You can look at this board but not change it.',
      flip: async (ids, on, why) => { for (const id of ids) await ask(`boards/${board}/switch`, { id, on, why }); await refresh(); },
    });
  } else ui.draw();
  $('log').replaceChildren(...view.history.map((h) => Object.assign(document.createElement('li'), { textContent: happened(h, view.build.fuses) })));
  $('past').hidden = !view.history.length;
  $('line').textContent = view.listening ? `${view.listening} ${view.listening === 1 ? 'copy' : 'copies'} of the app listening` : 'No app is listening yet';
}

function follow() {
  feed?.close(); clearTimeout(again);
  feed = new EventSource(`/v1/boards/${board}/live`);
  feed.onmessage = () => { refresh().catch(() => {}); };
  feed.onerror = () => {
    $('line').textContent = 'Reconnecting. Your apps keep the last settings they were given.';
    if (feed.readyState !== EventSource.CLOSED) return;
    // The browser has given up, most likely because the sign-in ran out. Asking shows which it is.
    clearTimeout(again);
    again = setTimeout(() => { refresh().then(follow, () => { if ($('gate').hidden) follow(); }); }, 3000);
  };
}

async function open(name) { board = name; ui = null; $('title').textContent = name.split('/')[0]; document.title = `${name}: Fuseboard`; history.replaceState(null, '', '#' + name); follow(); await refresh(); }

async function start() {
  try { me = await ask('me'); } catch { return; }
  $('gate').hidden = true; $('out').hidden = me.open;
  const all = await ask('boards');
  $('boards').replaceChildren(...all.map((b) => new Option(b.name + (b.tripped ? ` (${b.tripped} tripped)` : b.off ? ` (${b.off} off)` : ''), b.name)));
  $('boards').parentElement.hidden = all.length < 2;
  if (!all.length) { $('line').textContent = 'No builds have been sent here yet. Run fuseboard publish from a build.'; return; }
  const wanted = all.find((b) => b.name === location.hash.slice(1)) ?? all[0];
  $('boards').value = wanted.name;
  await open(wanted.name);
}

$('boards').onchange = (e) => { void open(e.target.value); };
$('gate').onsubmit = async (e) => {
  e.preventDefault(); $('wrong').textContent = '';
  try { await ask('sign-in', { token: $('token').value }); $('token').value = ''; await start(); } catch (err) { $('wrong').textContent = err.message; }
};
$('out').onclick = async () => { await ask('sign-out', {}); gate(); };
start().catch((e) => { $('line').textContent = e.message; });
