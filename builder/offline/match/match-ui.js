/* Stop matching screen, used by the PDF import and by the editor. Text from the feed is only ever set as text.
   An adapter describes the timetable and applies the chosen stops:
   {title, back, entries, rows, trips, lines: [{id, short}], apply(changes, names)} with changes [{entry, parts: [{rows, stop}]}].
   rows is null for all rows of the stop. A part without a stop keeps the current values. */
window.StopMatcher = (function () {
  'use strict';

  const STEP_MS = 120000, MAX_SHOWN = 400;
  let feed = null, worker = null, asked = 0, waiting = null, M = null;

  /* ---------- worker ---------- */
  function ask(message) {
    if (!worker) {
      const url = URL.createObjectURL(new Blob([document.getElementById('feed-worker').textContent], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = ({ data: got }) => {
        if (got.progress) { statusText(got.progress); return; }
        if (!waiting || got.id !== waiting.id) return;
        const w = waiting; waiting = null; clearTimeout(w.timer);
        if (got.error) w.reject(Error(got.error)); else w.resolve(got.result);
      };
      worker.onerror = (e) => { e.preventDefault(); stop('The feed could not be read. It may be damaged or too large for this device.'); };
    }
    return new Promise((resolve, reject) => {
      const id = ++asked;
      waiting = { id, resolve, reject, timer: setTimeout(() => stop('Reading took more than ' + STEP_MS / 1000 + ' seconds and was stopped.'), STEP_MS) };
      worker.postMessage({ id, ...message });
    });
  }
  function stop(reason) {
    if (worker) worker.terminate();
    worker = null; feed = null;
    const w = waiting; waiting = null;
    if (w) { clearTimeout(w.timer); w.reject(Error(reason)); }
  }

  /* ---------- helpers ---------- */
  function h(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'value' || (k in n && typeof v === 'boolean')) n[k] = v;
      else n.setAttribute(k, v);
    }
    n.append(...kids.flat(9).filter((c) => c !== null && c !== undefined && c !== false));
    return n;
  }
  const btn = (text, onclick, props) => h('button', { type: 'button', onclick, 'data-key': text, ...props }, text);
  const many = (n, one, more = one + 's') => n + ' ' + (n === 1 ? one : more);
  const stopText = (s) => s.id + ' · ' + s.name + (s.platform && !s.name.endsWith(' ' + s.platform) ? ' (platform ' + s.platform + ')' : '');

  /* ---------- flow ---------- */
  // Another screen may have replaced this one while a feed was being read.
  const gone = (mine) => { if (M === mine && document.getElementById('match-review')) return false; if (M === mine) M = null; return true; };
  function start(adapter) {
    M = { adapter, busy: false, choice: [], extra: [], names: false, error: '', apart: new Set(), opened: new Set(['check']) };
    if (feed) prepare(); else show(true);
  }
  async function load(file) {
    if (!file || !M || M.busy) return;
    const mine = M;
    M.busy = true; M.error = ''; feed = null; show();
    statusText('Reading ' + file.name + '…');
    try {
      const summary = await ask({ action: 'open', file, name: file.name });
      feed = { ...summary, file: file.name, index: StopMatch.indexFeed(summary.stops), known: new Map() };
      if (gone(mine)) return;
      M.busy = false;
      await prepare();
    } catch (e) {
      if (gone(mine)) return;
      M.busy = false; M.error = e.message; show();
      statusText('The GTFS feed was not loaded. ' + e.message);
    }
  }
  async function prepare() {
    M.lines = M.adapter.lines.map((l) => (feed.lines ? StopMatch.findLines(l, feed.routes) : []));
    await compare(true);
  }
  // Reads the stop order of each chosen line once, then compares.
  // With keep, decisions that the user has already made for other stops stay.
  async function compare(top, keep) {
    const mine = M, nameOf = (e) => e.base + ':' + e.row, made = new Map(keep ? M.items.map((e, i) => [nameOf(e), [M.choice[i], M.extra[i]]]) : []);
    M.busy = true; show();
    try {
      for (const chosen of M.lines) {
        const key = chosen.join();
        if (!chosen.length || feed.known.has(key)) continue;
        feed.known.set(key, await ask({ action: 'line', routes: chosen }));
        if (gone(mine)) return;
      }
      const lines = M.lines.map((chosen) => (chosen.length ? { label: feed.routes[chosen[0]].short || feed.routes[chosen[0]].id, patterns: feed.known.get(chosen.join()).patterns } : null));
      // Stops that the user separates get one entry for each row, so every row can have its own platform.
      const at = new Map();
      M.items = [];
      M.adapter.entries.forEach((e, base) => {
        const rows = M.adapter.rows.map((r, i) => i).filter((i) => M.adapter.rows[i].entry === base);
        if (M.apart.has(base)) for (const i of rows) { at.set(i, M.items.length); M.items.push({ ...e, group: base, base, row: i, count: 1 }); } else { for (const i of rows) at.set(i, M.items.length); M.items.push({ ...e, group: base, base, row: null, count: rows.length }); }
      });
      const rows = M.adapter.rows.map((r, i) => ({ entry: at.has(i) ? at.get(i) : null, cells: r.cells }));
      M.result = StopMatch.match({ entries: M.items, rows, trips: M.adapter.trips, lines, index: feed.index });
      M.choice = M.result.map((r) => (r.status === 'sure' ? r.pick : null));
      M.extra = M.result.map(() => []);
      M.items.forEach((e, i) => { if (made.has(nameOf(e))) [M.choice[i], M.extra[i]] = made.get(nameOf(e)); });
      M.busy = false;
      show(top);
      const n = (s) => M.result.filter((r) => r.status === s).length;
      statusText('Compared with ' + feed.file + ' on this device · ' + n('sure') + ' matched, ' + (n('check') + n('none')) + ' for you to decide' + (n('same') ? ', ' + n('same') + ' already correct' : '') + '.');
    } catch (e) {
      if (gone(mine)) return;
      M.busy = false; M.error = e.message; if (!worker) M.result = null; show();
      statusText('The line could not be read. ' + e.message);
    }
  }
  function leave() { const a = M && M.adapter; M = null; if (a) a.back(); }

  /* ---------- choices ---------- */
  const samePick = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  function clashes() {
    const users = new Map(), out = [];
    M.items.forEach((e, i) => {
      const c = M.choice[i];
      // An unchanged stop keeps its ID, so another stop cannot take that ID.
      const ids = c ? StopMatch.picked(c).map((s) => feed.stops[s].id) : e.id ? [e.id] : [];
      for (const id of ids) users.set(id, [...(users.get(id) || []), i]);
    });
    for (const [id, l] of users) if (new Set(l.map((i) => M.items[i].base)).size > 1 && l.some((i) => M.choice[i])) out.push('Stop ' + id + ' is chosen for ' + [...new Set(l.map((i) => '“' + M.items[i].name + '”'))].join(' and ') + '. Choose a different stop for one of them.');
    return out;
  }

  function card(i) {
    const e = M.items[i], r = M.result[i], stops = feed.stops, now = M.choice[i], group = 'match-' + i;
    const times = e.row === null ? [] : M.adapter.rows[e.row].cells.filter((t) => t !== null).map((t) => pad(Math.floor(t / 60)) + ':' + pad(t % 60));
    const radio = (key, checked, choice, ...text) => h('label', { class: 'match-option' }, h('input', { type: 'radio', name: group, checked, 'data-key': group + ' ' + key, onchange: () => { M.choice[i] = choice; show(); } }), h('span', null, text));
    const line = (o) => [h('b', null, stopText(stops[o.stop])), h('span', null, [...o.why, o.times && o.times.of ? o.times.ok + ' of ' + o.times.of + ' times agree' : ''].filter(Boolean).join(' · '))];
    const options = [...r.options, ...M.extra[i].filter((s) => !r.options.some((o) => o.stop === s)).map((s) => ({ stop: s, why: ['Chosen by you'], times: null }))];
    const split = r.offer && r.offer.split ? r.offer : null;
    const has = [e.id && 'ID ' + e.id, e.lat && e.lon && 'position ' + e.lat + ', ' + e.lon].filter(Boolean).join(' · ');
    const find = h('input', { type: 'search', maxlength: '80', autocomplete: 'off', placeholder: 'Name or stop ID', 'aria-label': 'Search the feed for ' + e.name, 'data-key': 'search ' + i });
    const results = h('div', { class: 'match-results', role: 'group', 'aria-label': 'Search results for ' + e.name });
    find.addEventListener('input', () => {
      const hits = StopMatch.search(feed.index, find.value);
      results.replaceChildren(...hits.map((s) => btn(stopText(stops[s]), () => { if (!M.extra[i].includes(s)) M.extra[i].push(s); M.choice[i] = { stop: s }; show(); }, { 'data-key': 'hit ' + i + '.' + s })), ...(find.value.trim().length > 1 && !hits.length ? [h('p', null, 'No stop found.')] : []));
    });
    return h('li', { class: 'match-card', 'data-stop': e.name, 'data-row': e.row === null ? null : String(e.row) },
      h('div', { class: 'match-head' }, h('b', null, (e.name || 'Stop without a name') + (e.row === null ? '' : ' · row ' + (e.row + 1))), h('span', { class: 'match-tag ' + (now ? 'yes' : r.status === 'same' ? 'yes' : 'open') }, now ? 'Will be filled in' : r.status === 'same' ? 'Already correct' : 'Not matched')),
      times.length > 0 && h('p', null, 'Times: ' + times.slice(0, 6).join(', ') + (times.length > 6 ? '…' : '')),
      has && h('p', null, 'Now: ' + has),
      r.notes.length > 0 && h('p', { class: 'match-note' }, r.notes.join(' ')),
      h('fieldset', null, h('legend', null, 'Stop in the feed for ' + e.name),
        split && radio('split', Boolean(now && now.split), split, h('b', null, 'Use a separate stop for each'), split.split.map((p) => h('span', null, 'Row ' + p.rows.map((x) => x + 1).join(', ') + ': ' + stopText(stops[p.stop])))),
        options.map((o) => radio(String(o.stop), samePick(now, { stop: o.stop }), { stop: o.stop }, line(o))),
        radio('none', !now, null, h('b', null, e.id || (e.lat && e.lon) ? 'Keep the current values' : 'Leave empty for now'))),
      h('details', null, h('summary', null, 'Search for another stop'), find, results),
      e.count > 1 && btn('Choose for each of the ' + e.count + ' rows', () => { M.apart.add(e.base); M.opened.add('check').add('sure'); compare(false, true); }, { 'data-key': 'apart ' + e.base }),
      e.row !== null && btn('Use one stop for all rows', () => { M.apart.delete(e.base); compare(false, true); }, { 'data-key': 'together ' + i }));
  }

  function show(top) {
    if (!M) return;
    const a = document.activeElement, key = a && a.dataset ? a.dataset.key : null;
    const dock = document.getElementById('p6-dock');
    if (dock) dock.hidden = true;
    const file = h('input', { type: 'file', id: 'match-file', accept: '.zip,.txt,.csv', hidden: true, onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; load(f); } });
    const pick = btn(feed ? 'Choose another GTFS file' : 'Choose GTFS file ↑', () => file.click(), { 'data-key': 'choose', class: feed ? '' : 'primary', disabled: M.busy });
    app.replaceChildren(h('section', { id: 'match-review', 'aria-labelledby': 'match-title', 'aria-busy': String(M.busy) },
      h('div', { class: 'pdf-head' }, h('h2', { id: 'match-title', tabindex: '-1' }, 'Match stops – ' + M.adapter.title), btn('Back without changes', leave)),
      h('p', null, 'Fill in stop IDs and positions from a GTFS feed that you already have. The feed is read on this device and is not uploaded. A complete GTFS ZIP works best, because the line, stop order and times can then be checked. A single stops.txt only allows comparing names.'),
      h('div', { class: 'pdf-actions' }, pick, file),
      M.busy && h('p', { role: 'status' }, 'Reading the feed. A large feed can take up to a minute.'),
      M.error && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, M.error)),
      feed && !M.busy && M.result && body()));
    if (top) { document.getElementById('match-title').focus({ preventScroll: true }); app.scrollIntoView({ block: 'start' }); } else if (key) {
      const n = app.querySelector('[data-key="' + CSS.escape(key) + '"]');
      (n && !n.disabled ? n : document.getElementById('match-title')).focus({ preventScroll: true });
    }
  }

  function body() {
    const { adapter, result } = M, routes = feed.routes, clash = clashes(), chosen = M.choice.filter(Boolean).length;
    const lineName = (r) => [r.short || r.id, r.long].filter(Boolean).join(' · ') + ' [' + r.id + ']';
    const order = routes.map((r, i) => i).sort((a, b) => lineName(routes[a]).localeCompare(lineName(routes[b]), 'fi', { numeric: true })).slice(0, 5000);
    const lineNotes = [...new Set(M.lines.filter((l) => l.length).flatMap((l) => { const k = feed.known.get(l.join()); return [...k.notes, ...(k.trips ? [] : ['A chosen line has no trips in this feed.'])]; }))];
    const lines = feed.lines && adapter.lines.map((l, n) => h('label', null, 'Line in the feed for ' + (l.short || l.id ? 'line ' + (l.short || l.id) : 'this timetable'),
      h('select', { 'data-key': 'line ' + n, onchange: (e) => { M.lines[n] = e.target.value === 'found' ? StopMatch.findLines(l, routes) : e.target.value === '' ? [] : [+e.target.value]; compare(); } },
        h('option', { value: '', selected: !M.lines[n].length }, 'Not checked'),
        M.lines[n].length > 1 && h('option', { value: 'found', selected: true }, many(M.lines[n].length, 'line') + ' called ' + (l.short || l.id)),
        order.map((i) => h('option', { value: String(i), selected: M.lines[n].length === 1 && M.lines[n][0] === i }, lineName(routes[i]))))));
    const unchecked = feed.lines && M.lines.some((l) => !l.length);
    const groups = [['check', 'For you to decide', (r) => r.status === 'check' || r.status === 'none'], ['sure', 'Matched with evidence', (r) => r.status === 'sure'], ['same', 'Already correct', (r) => r.status === 'same']];
    const single = result.map((r, i) => i).filter((i) => result[i].nameOnly && !M.choice[i]);
    const open = M.items.filter((e, i) => !M.choice[i] && (!e.id || StopMatch.isTemp(e.id) || !e.lat || !e.lon)).length;
    return [
      h('div', { class: 'pdf-box' }, h('p', null, feed.file + ' · ' + many(feed.stops.length, 'stop') + (feed.lines ? ' · ' + many(routes.length, 'line') : '')), [...feed.notes, ...lineNotes].length > 0 && h('ul', null, [...feed.notes, ...lineNotes].map((t) => h('li', null, t)))),
      lines && h('div', { class: 'pdf-form' }, lines),
      unchecked && h('div', { class: 'pdf-box must' }, h('p', null, 'Choose the line to check stop order and times. Without it, nothing is matched automatically, because a name can belong to the wrong platform or direction.')),
      single.length > 0 && h('div', { class: 'pdf-box must' }, h('p', null, many(single.length, 'stop has', 'stops have') + ' a name that occurs only once in the feed, at a place with one stop. The line was not checked.'), h('div', { class: 'pdf-actions' }, btn('Select ' + many(single.length, 'unique name'), () => { for (const i of single) M.choice[i] = { stop: feed.index.byName.get(StopMatch.nameKey(M.items[i].name))[0] }; show(); }, { 'data-key': 'unique' }))),
      groups.map(([id, title, test]) => { const l = result.map((r, i) => i).filter((i) => test(result[i])); return l.length > 0 && h('details', { 'data-group': id, open: M.opened.has(id), ontoggle: (e) => { if (!M) return; if (e.target.open) M.opened.add(id); else M.opened.delete(id); } }, h('summary', null, title + ': ' + l.length), h('ul', { class: 'match-list' }, l.slice(0, MAX_SHOWN).map(card)), l.length > MAX_SHOWN && h('p', null, 'Only the first ' + MAX_SHOWN + ' are shown.')); }),
      h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: M.names, 'data-key': 'names', onchange: (e) => { M.names = e.target.checked; show(); } }), 'Also replace the names of these stops with the names in the feed'),
      clash.length > 0 && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('ul', null, clash.map((t) => h('li', null, t)))),
      h('div', { class: 'pdf-foot' }, h('p', null, (chosen ? many(chosen, 'stop') + ' will be filled in. ' : 'No stop is chosen yet. ') + (open ? many(open, 'stop stays', 'stops stay') + ' without a confirmed ID or position, so GTFS export stays blocked until you complete ' + (open > 1 ? 'them.' : 'it.') : '')),
        h('div', { class: 'pdf-actions' }, btn('Fill in ' + many(chosen, 'stop'), apply, { 'data-key': 'apply', class: 'primary', disabled: !chosen || clash.length > 0 }))),
    ];
  }

  function apply() {
    const { adapter, choice, names } = M;
    if (clashes().length) return;
    const pickOf = (s) => { const f = feed.stops[s]; return { id: f.id, lat: f.lat, lon: f.lon, name: f.name + (f.platform && !f.name.endsWith(' ' + f.platform) ? ' ' + f.platform : '') }; };
    const changes = adapter.entries.flatMap((_, entry) => {
      const mine = M.items.map((e, i) => i).filter((i) => M.items[i].base === entry), byStop = new Map();
      if (!mine.some((i) => choice[i])) return [];
      if (mine.length === 1 && !choice[mine[0]].split && M.items[mine[0]].row === null) return [{ entry, parts: [{ rows: null, stop: pickOf(choice[mine[0]].stop) }] }];
      for (const i of mine) for (const p of choice[i] ? (choice[i].split || [{ stop: choice[i].stop, rows: [M.items[i].row] }]) : [{ stop: null, rows: [M.items[i].row] }]) byStop.set(p.stop, [...(byStop.get(p.stop) || []), ...p.rows]);
      // Rows that split without a decision, and rows that no trip uses, keep the current values.
      const covered = new Set([...byStop.values()].flat()), rest = adapter.rows.map((r, i) => i).filter((i) => adapter.rows[i].entry === entry && !covered.has(i));
      if (rest.length) byStop.set(null, [...(byStop.get(null) || []), ...rest]);
      const parts = [...byStop].map(([s, rows]) => ({ rows, stop: s === null ? null : pickOf(s) }));
      return [{ entry, parts: parts.sort((a, b) => (a.stop !== null) - (b.stop !== null)) }];
    });
    M = null;
    adapter.apply(changes, names);
    statusText('Filled in ' + many(changes.length, 'stop') + ' from ' + feed.file + '. Undo restores the previous values.');
  }

  /* ---------- editor: works on the open workbook ---------- */
  function fromWorkbook() {
    const b = current, lineOf = new Map(), lines = [], ids = new Map(), names = new Map();
    const entries = b.Stops.slice(1).map(([id, name, lat, lon], i) => { if (id.trim()) ids.set(id, i); names.set(name, names.has(name) ? null : i); return { id: id.trim(), name, lat: lat.trim(), lon: lon.trim() }; });
    const rows = b.Times.slice(1).map(([id, name, ...cells]) => ({ entry: (id.trim() ? ids.get(id) : names.get(name)) ?? null, cells: cells.map((v) => { const t = seconds(v); return t === null ? null : Math.floor(t / 60) % 1440; }) }));
    const line = (id) => { if (!lineOf.has(id)) { const r = b.Routes.slice(1).find((x) => x[0] === id); lineOf.set(id, lines.length); lines.push({ id, short: r ? r[1] : '' }); } return lineOf.get(id); };
    const trips = b.Times[0].slice(2).map((t) => line(b.Trips ? (b.Trips.slice(1).find((r) => r[0] === t) || ['', ''])[1] : (b.Routes[1] || [''])[0]));
    return { title: baseName + '.xlsx', entries, rows, trips, lines, back: () => render(), apply: (changes, useNames) => {
      const before = { Stops: b.Stops.map((r) => [...r]), Times: b.Times.map((r) => [...r]) }, added = [];
      for (const { entry, parts } of changes) {
        const old = b.Stops[entry + 1];
        parts.first = old;
        parts.forEach(({ rows: only, stop: s }, n) => {
          if (!s) return;
          const name = useNames ? s.name : old[1], next = [s.id, name, s.lat || old[2], s.lon || old[3]];
          rows.forEach((r, i) => { if (r.entry === entry && (!only || only.includes(i))) { b.Times[i + 1][0] = s.id; if (useNames) b.Times[i + 1][1] = name; } });
          if (n) added.push([entry + 1, next]); else parts.first = next;
        });
      }
      for (const { entry, parts } of changes) b.Stops[entry + 1] = parts.first;
      for (const [at, row] of added.reverse()) b.Stops.splice(at + 1, 0, row);
      undoStack.push({ s: 'Stops', r: 1, sheets: before });
      dirty = true; view = 'Stops'; page = 0; focusCell = null;
      refresh();
    } };
  }
  const oldUndo = undo;
  undo = function () {
    const last = undoStack[undoStack.length - 1];
    if (!last || !last.sheets) { oldUndo(); return; }
    undoStack.pop();
    Object.assign(current, last.sheets);
    view = 'Stops'; page = 0; focusCell = null; dirty = true;
    refresh();
  };
  const oldRender = render;
  render = function () {
    M = null;
    oldRender();
    const aside = document.querySelector('#app aside');
    if (!current || !aside || !current.Stops || !current.Times || aside.querySelector('#match-open')) return;
    const missing = current.Stops.slice(1).filter((r) => !r[0].trim() || StopMatch.isTemp(r[0]) || !r[2].trim() || !r[3].trim()).length;
    const button = h('button', { type: 'button', id: 'match-open', class: 'wide p6-aside-btn', onclick: () => start(fromWorkbook()) }, 'Match stops to a GTFS feed');
    aside.insertBefore(button, aside.querySelector('.hint'));
    if (missing) button.after(h('p', { class: 'hint' }, many(missing, 'stop has', 'stops have') + ' no confirmed ID or position. A GTFS feed that you already have can fill them in.'));
  };
  const oldDraw = draw;
  draw = function () { M = null; oldDraw(); };

  return { start };
}());
