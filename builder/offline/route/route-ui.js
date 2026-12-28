/* Screen for editing the stops, the way and the times of one trip pattern of a GTFS feed.
   Nothing is approved in advance. An approval belongs to exactly what was shown, and is dropped if that changes. */
window.RouteEditor = (function () {
  'use strict';

  const SHOWN = 300, ROADS_MB = 60, WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const Core = window.RouteCore, client = FeedClient((text) => statusText(text));
  let M = null;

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
  const hm = (t) => (t === null || t === undefined ? '–' : pad(Math.floor(t / 3600)) + ':' + pad(Math.floor(t / 60) % 60) + (t % 60 ? ':' + pad(t % 60) : ''));
  const minutes = (t) => Math.floor(t / 60) + ':' + pad(Math.round(t) % 60);
  const km = (m) => (m < 1000 ? Math.round(m) + ' m' : (m / 1000).toFixed(1) + ' km');
  const dateText = (d) => new Date(d * 86400000).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(',', '');
  const dates = (l) => (l.length < 5 ? l.map(dateText).join(' · ') : many(l.length, 'date') + ' from ' + dateText(l[0]) + ' to ' + dateText(l[l.length - 1]));
  const iso = (d) => new Date(d * 86400000).toISOString().slice(0, 10);
  const gone = (mine) => { if (M === mine && document.getElementById('route-review')) return false; if (M === mine) M = null; return true; };
  const name = (i) => M.feed.stops[i].name, lineText = (r) => [r.short || r.id, r.long].filter(Boolean).join(' · ') + ' [' + r.id + ']';
  const begin = (t) => UpdateCore.refTime(t, 0, false);

  /* ---------- state ---------- */
  const pattern = () => M.patterns[M.at], history = () => { const k = pattern().key; if (!M.edits.has(k)) M.edits.set(k, { list: [Core.start(pattern())], now: 0 }); return M.edits.get(k); };
  const edit = () => { const s = history(); return s.list[s.now]; }, edited = () => Boolean(M && [...M.edits.values()].some((s) => s.list[s.now] !== (s.saved || s.list[0])));
  function change(next, text, focus) {
    const s = history();
    if (next === s.list[s.now]) return;
    s.list = [...s.list.slice(0, s.now + 1), next].slice(-200); s.now = s.list.length - 1;
    update(text, focus);
  }
  function step(by) { const s = history(); s.now = Math.max(0, Math.min(s.list.length - 1, s.now + by)); M.chosen = null; M.candidate = null; update(by < 0 ? 'Undone.' : 'Done again.'); }
  function scope() {
    const { from, to, week, all } = M.scope;
    if (all) return null;
    const out = new Set(), a = UpdateCore.toDay(from.replaceAll('-', '')), b = UpdateCore.toDay(to.replaceAll('-', ''));
    if (a !== null && b !== null) for (let d = Math.max(a, M.feed.range[0]); d <= Math.min(b, M.feed.range[1]); d++) if (week[UpdateCore.weekday(d)]) out.add(d);
    return out;
  }
  const world = () => ({ stops: M.feed.stops, shapes: M.data.shapes, roads: M.roads && M.roads.graph, type: M.feed.routes[M.line].type });
  // Works out everything again. An approval survives only if the user would see exactly the same content.
  function update(text, focus) {
    const got = Core.items(edit(), pattern(), { days: M.data.days, scope: scope(), ...world() }), before = M.approved.size;
    M.items = got.items; M.geo = got.geo; M.old = M.old && M.old.key === pattern().key ? M.old : { key: pattern().key, pieces: Core.geometry(Core.start(pattern()), pattern(), world()).pieces };
    for (const [id, stamp] of M.approved) { const it = M.items.find((x) => x.id === id); if (!it || it.blocked || UpdateCore.stamp(it) !== stamp) M.approved.delete(id); }
    if (M.items.length && !M.items.some((i) => i.trip.id === M.trip)) M.trip = M.items[0].trip.id;
    const dropped = before - M.approved.size, bad = M.items.filter((i) => i.blocked).length;
    M.done = null;
    statusText((text ? text + ' ' : '') + (M.items.length ? many(M.items.length, 'departure') + ' would change' + (bad ? ', ' + bad + ' of them cannot be applied yet' : '') + '.' : 'No departure changes.') + (dropped ? ' ' + many(dropped, 'approval was', 'approvals were') + ' removed because the changes are different now.' : ''));
    show(focus);
  }
  const approvedItems = () => M.items.filter((i) => !i.blocked && M.approved.get(i.id) === UpdateCore.stamp(i));

  /* ---------- flow ---------- */
  function start() {
    M = { feed: null, busy: false, error: '', roads: null, line: -1, patterns: [], at: -1, edits: new Map(), approved: new Map(), items: [], scope: { all: true, from: '', to: '', week: Array(7).fill(true) }, query: '', chosen: null, candidate: null, trip: '', view: null, adding: false, compare: 'proposed', opened: new Set(), done: null };
    show('top');
  }
  function leave() { if (edited() && !confirm('Discard the changes to this route?')) return; client.stop('stopped'); M = null; if (current) render(); else draw(); }
  async function work(task, failed) {
    const mine = M;
    M.busy = true; M.error = ''; show();
    try { await task(mine); if (gone(mine)) return; M.busy = false; show(); } catch (e) {
      if (gone(mine)) return;
      M.busy = false; M.error = e.message; show();
      statusText(failed + ' ' + e.message);
    }
  }
  function load(file) {
    if (!file || !M || M.busy || (edited() && !confirm('Discard the changes to this route?'))) return;
    Object.assign(M, { feed: null, line: -1, patterns: [], at: -1, edits: new Map(), approved: new Map(), items: [], done: null, chosen: null, candidate: null, view: null });
    statusText('Reading ' + file.name + '…');
    work(async (mine) => {
      client.stop('stopped');
      const feed = await client.ask({ action: 'open', file, name: file.name });
      if (M !== mine) return;
      M.feed = { ...feed, name: file.name, size: file.size };
      Object.assign(M.scope, { all: true, from: iso(feed.range[0]), to: iso(feed.range[1]), week: Array(7).fill(true) });
      statusText('Choose a line of ' + file.name + '.');
    }, 'The feed was not loaded.');
  }
  function chooseLine(i) {
    if (edited() && !confirm('Discard the changes to this route?')) { show(); return; }
    Object.assign(M, { line: i, patterns: [], at: -1, edits: new Map(), approved: new Map(), items: [], done: null, chosen: null, candidate: null });
    if (i < 0) { show(); return; }
    work(async (mine) => {
      const got = await client.ask({ action: 'load', routes: [i] });
      if (M !== mine) return;
      M.data = { ...got, days: new Map(got.days.map(([id, l]) => [id, new Set(l)])), weekly: new Set(got.weekly), shapes: new Map(got.shapes) };
      M.patterns = Core.patterns(got.trips);
      if (!M.patterns.length) throw Error('This line has no trips with at least two stops.');
      choosePattern(0);
    }, 'The line was not loaded.');
  }
  function choosePattern(i) { Object.assign(M, { at: i, approved: new Map(), chosen: null, candidate: null, view: null, adding: false, trip: M.patterns[i].trips[0].id }); update(); }
  function loadRoads(file) {
    if (!file) return;
    if (file.size > ROADS_MB * 1048576) { M.error = 'Choose a road file up to ' + ROADS_MB + ' MiB. Cut out the area around the line.'; show(); return; }
    work(async (mine) => {
      const text = await file.text();
      let data;
      try { data = JSON.parse(text); } catch { throw Error('This is not a GeoJSON file.'); }
      const graph = Roads.build(data);
      if (M !== mine) return;
      M.roads = { name: file.name, graph, credit: typeof data.attribution === 'string' ? data.attribution.slice(0, 200) : '' };
      const said = 'Loaded ' + many(graph.lines.length, 'road') + ' from ' + file.name + '.';
      if (M.at >= 0) update(said); else statusText(said);
    }, 'The roads were not loaded.');
  }
  function write() {
    const items = approvedItems();
    if (!items.length) return;
    statusText('Writing the updated feed…');
    work(async (mine) => {
      const plan = UpdateCore.plan(items, { days: M.data.days, weekly: M.data.weekly, mates: M.data.mates }), result = await client.ask({ action: 'write', plan, approved: items });
      if (M !== mine) return;
      M.done = { ...result, items, name: M.feed.name.replace(/\.zip$/i, '') + '-edited.zip' };
      saveAs(result.blob, M.done.name);
      history().saved = edit();
      statusText('Saved ' + M.done.name + '. The original file was not changed.');
    }, 'The feed was not updated.');
  }
  function report() {
    const d = M.done, days = UpdateCore.sorted(new Set(M.items.flatMap((i) => i.days))), log = UpdateCore.report({ feed: { name: M.feed.name, bytes: M.feed.size }, timetable: null, updated: d.name, result: { items: M.items, outside: [], scope: days }, items: d.items, done: d, routes: M.feed.routes, stops: M.feed.stops, edit: Core.summary(edit(), pattern(), M.geo, M.feed.stops, M.roads && M.roads.name) });
    saveAs(new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }), d.name.replace(/\.zip$/, '-report.json'));
  }

  /* ---------- stops ---------- */
  const add = (stop, at) => { const e = Core.insert(edit(), at, stop); M.candidate = null; M.query = ''; M.chosen = e.rows[at].key; change(e, 'Added ' + name(stop) + (at ? ' after ' + name(e.rows[at - 1].stop) : ' as the first stop') + '.', 'row ' + M.chosen); };
  const others = () => { const used = new Set(edit().rows.map((r) => r.stop)); return M.feed.stops.map((s, i) => i).filter((i) => M.feed.stops[i].type === '0' && M.feed.stops[i].lat && !used.has(i)); };
  function found() {
    const q = M.query.trim().toLocaleLowerCase('fi');
    if (q.length < 2) return null;
    const near = M.chosen && edit().rows.find((r) => r.key === M.chosen.split('>')[0]), middle = M.feed.stops[near ? near.stop : edit().rows[Math.floor(edit().rows.length / 2)].stop];
    return M.feed.stops.map((s, i) => [s, i]).filter(([s]) => s.type === '0' && (s.id.toLocaleLowerCase('fi') === q || s.code.toLocaleLowerCase('fi') === q || s.name.toLocaleLowerCase('fi').includes(q))).map(([s, i]) => [s.lat && middle.lat ? UpdateCore.metres(s, middle) : Infinity, s, i]).sort((a, b) => a[0] - b[0] || a[2] - b[2]).slice(0, 12);
  }
  function results() {
    const l = found();
    if (l === null) return h('p', { class: 'update-hint' }, 'Type a part of the name or the exact ID, or select a small dot on the map.');
    if (!l.length) return h('p', { class: 'match-note' }, 'The feed has no such stop. This editor only uses stops that are already in the feed.');
    return h('ul', { class: 'route-found' }, l.map(([d, s, i]) => h('li', null, btn(s.name + ' [' + s.id + ']' + (d < Infinity ? ' · ' + km(d) + ' away' : ' · no position'), () => { M.candidate = i; show('place'); }, { 'data-key': 'found ' + s.id }))));
  }
  function adder() {
    const c = M.candidate, rows = edit().rows, box = h('div', { id: 'route-found' }, results());
    return h('div', { class: 'route-add' }, h('label', null, 'Add a stop of this feed', h('input', { type: 'search', 'data-key': 'search', id: 'route-search', value: M.query, autocomplete: 'off', oninput: (e) => { M.query = e.target.value; box.replaceChildren(results()); } })), box,
      c !== null && (() => {
        const best = Core.place(edit(), c, M.feed.stops), select = h('select', { 'data-key': 'place' }, rows.map((r, i) => h('option', { value: String(i + 1), selected: i + 1 === best }, 'After ' + (i + 1) + ' ' + name(r.stop) + (i + 1 === best ? ' (shortest way)' : ''))), h('option', { value: '0', selected: best === 0 }, 'Before the first stop' + (best === 0 ? ' (shortest way)' : '')));
        return h('div', { class: 'pdf-box', id: 'route-candidate' }, h('p', null, h('b', null, name(c) + ' [' + M.feed.stops[c].id + ']')), h('div', { class: 'pdf-form' }, h('label', null, 'Place in the order', select)), h('div', { class: 'pdf-actions' }, btn('Add this stop', () => add(c, +select.value), { 'data-key': 'add', class: 'primary' }), btn('Cancel', () => { M.candidate = null; show('search'); }, { 'data-key': 'cancel add' })));
      })());
  }
  const kinds = { feed: 'route shape of the feed', road: 'along roads', straight: 'straight line, not a road', none: 'no route shape in the feed', open: 'way not known' };
  function wayRow(p, j, shown) {
    const key = p.from + '>' + p.to, open = M.chosen === key, set = (value, text) => { M.adding = false; M.chosen = key; change(Core.way(edit(), p.from, p.to, value), text, 'way ' + key); }, legs = name(p.a) + ' to ' + name(p.b), run = shown && shown.arr[j + 1] !== null && shown.dep[j] !== null ? shown.arr[j + 1] - shown.dep[j] : null, own = edit().runs[key], text = (p.kind === 'open' ? '' : km(p.metres) + ' · ') + kinds[p.kind] + (run === null || p.kind === 'open' ? '' : ' · ' + minutes(run) + ' min') + (own !== undefined ? ' · set by hand' : '');
    const radio = (mode, text, more, usable) => h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'way ' + key, checked: p.kind === mode || (mode === 'road' && p.mode === 'road' && p.kind === 'open'), disabled: !usable, 'data-key': 'way ' + key + ' ' + mode, onchange: () => { M.chosen = key; M.adding = false; change(Core.way(edit(), p.from, p.to, { mode, via: mode === 'road' ? p.via : [] }), 'From ' + legs + ': ' + text.toLowerCase() + '.', 'way ' + key + ' ' + mode); } }), h('span', null, h('b', null, text), h('span', null, more)));
    const bus = Core.isBus(M.feed.routes[M.line].type), spot = h('input', { type: 'text', 'data-key': 'spot ' + key, placeholder: '61.4980, 23.7600', autocomplete: 'off' });
    const addSpot = () => { const m = /^\s*(-?\d{1,2}(?:\.\d+)?)\s*[,; ]\s*(-?\d{1,3}(?:\.\d+)?)\s*$/.exec(spot.value); if (!m || Math.abs(m[1]) > 90 || Math.abs(m[2]) > 180) { statusText('Write the point as latitude, longitude, for example 61.4980, 23.7600.'); spot.setAttribute('aria-invalid', 'true'); spot.focus(); return; } through({ lat: +m[1], lon: +m[2] }); };
    const time = h('input', { type: 'text', inputmode: 'numeric', 'data-key': 'run ' + key, placeholder: run === null ? '' : minutes(run), value: own === undefined ? '' : minutes(own), autocomplete: 'off', onchange: (e) => {
      const m = /^\s*(\d{1,3})(?::([0-5]\d))?\s*$/.exec(e.target.value), empty = !e.target.value.trim();
      if (!m && !empty) { statusText('Write the travel time as minutes or minutes:seconds, for example 3 or 2:30.'); e.target.setAttribute('aria-invalid', 'true'); return; }
      M.chosen = key; change(Core.run(edit(), p.from, p.to, empty ? null : m[1] * 60 + +(m[2] || 0)), 'Travel time from ' + legs + (empty ? ' is calculated again.' : ' set by hand.'), 'run ' + key);
    } });
    return h('li', { class: 'route-way' + (p.kind === 'open' ? ' wrong' : p.kind === 'straight' ? ' must' : '') + (p.changed ? ' changed' : ''), 'data-way': p.kind },
      h('button', { type: 'button', 'data-key': 'way ' + key, 'aria-expanded': String(open), 'aria-label': 'Way from ' + legs + ': ' + text, onclick: () => { M.chosen = open ? null : key; M.adding = false; show('way ' + key); } }, text),
      open && h('div', { class: 'route-panel' }, p.kind === 'open' && h('p', { class: 'match-note' }, h('b', null, 'The way is not known. '), p.why),
        h('fieldset', null, h('legend', null, 'Way from ' + legs), p.canFeed && radio('feed', 'Follow the route shape of the feed', 'As the line runs now', true),
          radio('road', 'Follow roads', !bus ? 'Only for buses' : M.roads ? 'Shortest way in ' + M.roads.name + (M.roads.graph.oneway ? ', with one-way streets' : '') : 'Load a road file first', bus && Boolean(M.roads)),
          p.kind === 'none' ? null : radio('straight', 'Accept a straight line', 'Not a road. It is marked as such on the map and in the report', true)),
        (p.mode === 'road' || p.kind === 'road') && M.roads && h('div', { class: 'route-via' }, h('p', null, h('b', null, 'Detour: '), p.via.length ? 'the way passes ' + many(p.via.length, 'chosen point') + '.' : 'choose points on the road that the bus must pass.'),
          p.via.length > 0 && h('ol', null, p.via.map((v, i) => h('li', null, v.lat.toFixed(5) + ', ' + v.lon.toFixed(5) + ' ', btn('Remove', () => set({ mode: 'road', via: p.via.filter((_, k) => k !== i) }, 'Point removed.'), { 'data-key': 'via ' + key + i, 'aria-label': 'Remove point ' + (i + 1) })))),
          h('div', { class: 'pdf-actions' }, btn(M.adding ? 'Cancel choosing on the map' : 'Choose a point on the map', () => { M.adding = !M.adding; if (M.adding) { zoomTo(p); statusText('Select a place on a road on the map.'); } show('on map'); }, { 'data-key': 'on map', 'aria-pressed': String(M.adding) })),
          h('div', { class: 'route-row' }, h('label', null, 'or type latitude, longitude', spot), btn('Add point', addSpot, { 'data-key': 'add spot' }))),
        h('div', { class: 'route-row' }, h('label', null, 'Travel time for all departures (min:s), empty = calculated', time))));
  }
  function through(point) {
    const p = M.geo.pieces.find((x) => x.from + '>' + x.to === M.chosen);
    if (!p) return;
    if (!Roads.snap(M.roads.graph, point).size) { statusText('There is no road within ' + Roads.REACH + ' m of this point. Choose a place on a road.'); return; }
    // The new point goes where it adds the least way.
    const ends = [M.feed.stops[p.a], ...p.via, M.feed.stops[p.b]], more = ends.slice(1).map((b, i) => UpdateCore.metres(ends[i], point) + UpdateCore.metres(point, b) - UpdateCore.metres(ends[i], b)), at = more.indexOf(Math.min(...more)), via = [...p.via];
    via.splice(at, 0, { lat: +point.lat.toFixed(6), lon: +point.lon.toFixed(6) });
    M.adding = false;
    change(Core.way(edit(), p.from, p.to, { mode: 'road', via }), 'The way passes the chosen point.', 'on map');
  }
  function stopList() {
    const e = edit(), it = M.items.find((i) => i.trip.id === M.trip), trip = pattern().trips.find((t) => t.id === M.trip), shown = it ? it.next : trip, out = [];
    e.rows.forEach((r, j) => {
      const s = M.feed.stops[r.stop], on = M.chosen === r.key, tag = r.k < 0 ? 'Added' : M.geo.moved[j] ? 'Moved' : '', act = (text, sign, by) => btn(sign, () => { M.chosen = r.key; change(Core.move(e, r.key, by), s.name + ' moved ' + text + '.', 'row ' + r.key); }, { 'data-key': text + ' ' + r.key, 'aria-label': 'Move ' + s.name + ' ' + text, title: 'Move ' + text, disabled: j + by < 0 || j + by >= e.rows.length });
      out.push(h('li', { class: 'route-stop' + (on ? ' on' : ''), 'data-row': s.id }, h('span', { class: 'route-number', 'aria-hidden': 'true' }, String(j + 1)),
        h('button', { type: 'button', class: 'route-name', 'data-key': 'row ' + r.key, 'aria-pressed': String(on), onclick: () => { M.chosen = on ? null : r.key; if (!on) center(r.stop); show('row ' + r.key); } }, h('b', null, s.name), h('small', null, ' ' + s.id), tag && h('span', { class: 'match-tag yes' }, tag)),
        h('span', { class: 'route-buttons' }, act('earlier', '↑', -1), act('later', '↓', 1), btn('✕', () => { M.chosen = null; change(Core.remove(e, r.key), s.name + ' taken out of this pattern. The stop stays in the feed.', 'row ' + (e.rows[j + 1] || e.rows[j - 1] || r).key); }, { 'data-key': 'remove ' + r.key, 'aria-label': 'Take ' + s.name + ' out', title: 'Take out of this pattern', disabled: e.rows.length < 3 }))));
      if (j < M.geo.pieces.length) out.push(wayRow(M.geo.pieces[j], j, shown.dep.length === e.rows.length ? shown : null));
    });
    return h('ol', { class: 'route-list', 'aria-label': 'Stops of the pattern and the way between them' }, out);
  }

  /* ---------- map ---------- */
  const spots = (rows) => rows.map((i) => M.feed.stops[i]).filter((s) => s.lat).map((s) => [+s.lat, +s.lon]);
  const mapWidth = () => { const w = app.clientWidth - (innerWidth > 820 ? 46 : 30); return innerWidth > 1000 ? Math.floor(w * 0.52) : w; };
  function view() { const [W, H] = RouteView.size(mapWidth()), all = [...M.old.pieces, ...M.geo.pieces].flatMap((p) => p.points).concat(spots(edit().rows.map((r) => r.stop))); return RouteView.fit(all.length ? all : [[0, 0]], W, H); }
  function zoomTo(p) { const [W, H] = RouteView.size(mapWidth()); M.view = RouteView.fit([...p.points, ...spots([p.a, p.b]), ...p.via.map((v) => [v.lat, v.lon])], W, H, 0.004); }
  function center(stop) { const s = M.feed.stops[stop]; if (s.lat && M.view) M.view = { ...M.view, lat: +s.lat, lon: +s.lon }; }
  const covers = (p) => { const l = M.geo.pieces.filter((x) => x.kind === p.kind && (p.kind === 'feed' || (x.a === p.a && x.b === p.b))); return p.kind !== 'feed' ? l.length > 0 : l.sort((a, b) => a.range[0] - b.range[0]).reduce((at, x) => (x.range[0] <= at + 1 ? Math.max(at, x.range[1]) : at), p.range[0]) >= p.range[1] - 1; };
  const lostPieces = () => M.old.pieces.filter((p) => p.points.length > 1 && !covers(p));
  function mapBox() {
    const e = edit(), geo = M.geo, look = M.view || view(), old = lostPieces(), chosen = geo.pieces.find((p) => p.from + '>' + p.to === M.chosen), row = e.rows.find((r) => r.key === M.chosen);
    const marks = [...e.rows.map((r, j) => ({ stop: r.stop, key: r.key, number: j + 1, end: !j || j === e.rows.length - 1, state: r.k < 0 ? 'new' : geo.moved[j] ? 'moved' : 'kept' })), ...geo.lost.filter((k) => !e.rows.some((r) => r.stop === pattern().stops[k])).map((k) => ({ stop: pattern().stops[k], key: 'lost ' + k, state: 'dropped' }))];
    const kind = (k) => geo.pieces.filter((p) => p.kind === k), label = 'Map of the pattern with ' + many(e.rows.length, 'stop') + ', ' + many(kind('road').length, 'new part') + ' along roads and ' + many(kind('straight').length, 'straight line') + ' that ' + (kind('straight').length === 1 ? 'is' : 'are') + ' not a road. The same facts are in the lists.';
    const { svg, said } = RouteView.map({ width: mapWidth(), view: look, stops: M.feed.stops, roads: M.roads && M.roads.graph, old, geo, marks, others: others(), via: chosen ? chosen.via : [], selected: M.chosen, candidate: M.candidate, adding: M.adding, label,
      pick: ({ piece, other, row: mark, point }) => { if (point) { through(point); return; } if (piece) { M.chosen = piece.from + '>' + piece.to; show('way ' + M.chosen); } else if (other !== undefined) { M.candidate = other; show('place'); } else if (mark.state === 'dropped') { M.chosen = null; show('back ' + mark.key.slice(5)); } else { M.chosen = mark.key; show('row ' + mark.key); } }, moveTo: (v) => { M.view = v; show(); } });
    const go = (change) => { M.view = { ...look, ...change }; show(); }, far = 140 / look.scale, wide = far / Math.cos(look.lat * Math.PI / 180), tool = (sign, text, onclick) => btn(sign, onclick, { 'data-key': 'map ' + text, 'aria-label': text, title: text });
    const key = [[marks.some((m) => m.state === 'new'), 'stop new', '', 'Added stop'], [marks.some((m) => m.state === 'moved'), 'stop retimed', '', 'Moved stop'], [marks.some((m) => m.state === 'dropped'), 'stop dropped', '', 'Taken out'], [kind('feed').length, 'seg kept', 'solid', 'Route shape of the feed'], [kind('road').length, 'seg new', 'solid', 'New way along roads'], [kind('straight').length + kind('none').length + geo.joins.length, 'seg new', 'straight', 'Straight line, not a road'], [old.length, 'seg dropped', 'solid', 'No longer used'], [M.roads, 'roads', 'solid', 'Roads from your file'], [true, 'other', '', 'Other stop of the feed']];
    const facts = [['Added', e.rows.filter((r) => r.k < 0).map((r) => name(r.stop))], ['Taken out', geo.lost.map((k) => name(pattern().stops[k]))], ['Moved', e.rows.filter((_, j) => geo.moved[j]).map((r) => name(r.stop))], ...[['road', 'New way along roads'], ['straight', 'Straight line, not a road'], ['open', 'Way not known']].map(([k, text]) => [text, kind(k).map((p) => name(p.a) + ' → ' + name(p.b))])].filter(([, l]) => l.length);
    return h('div', { class: 'route-mapbox' }, h('div', { class: 'pdf-actions route-tools' }, btn('Whole route', () => { M.view = null; show(); }, { 'data-key': 'map whole' }), (chosen || row) && btn('Selected part', () => { if (chosen) zoomTo(chosen); else M.view = RouteView.fit(spots([row.stop]), ...RouteView.size(mapWidth()), 0.006); show(); }, { 'data-key': 'map selected' }), tool('+', 'Zoom in', () => go({ scale: look.scale * 1.7 })), tool('−', 'Zoom out', () => go({ scale: look.scale / 1.7 })), tool('←', 'Move left', () => go({ lon: look.lon - wide })), tool('→', 'Move right', () => go({ lon: look.lon + wide })), tool('↑', 'Move up', () => go({ lat: look.lat + far })), tool('↓', 'Move down', () => go({ lat: look.lat - far }))),
      M.adding && h('p', { class: 'pdf-box must' }, 'Select a place on a road. The bus will pass it between ' + (chosen ? name(chosen.a) + ' and ' + name(chosen.b) : 'the two stops') + '.'), svg,
      said.length > 0 && h('p', { class: 'update-hint' }, said.join(' ')), h('ul', { class: 'update-key' }, key.filter(([on]) => on).map(([, k, line, text]) => h('li', null, RouteView.swatch(k, line), text))),
      facts.length > 0 && h('ul', { class: 'update-facts', id: 'route-facts' }, facts.map(([t, l]) => h('li', null, h('b', null, t + ': '), l.join('; ')))));
  }

  /* ---------- times ---------- */
  function timesBox() {
    const e = edit(), p = pattern(), it = M.items.find((i) => i.trip.id === M.trip), trip = p.trips.find((t) => t.id === M.trip), hand = e.times[trip.id] || {}, timing = p.trips.some((t) => t.tp.includes('1')), on = scope(), runs = !on || [...(M.data.days.get(trip.service) || [])].some((d) => on.has(d)), free = runs && (it ? it.next.stops.length === e.rows.length : e.rows.length === trip.stops.length);
    const [{ cells }] = UpdateCore.grid([it || { kind: 'same', trip, days: [] }], () => true).columns, later = (value, text, more) => h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'later', checked: e.later === value || (!timing && value === 'all' && e.later === 'timing'), 'data-key': 'later ' + value, onchange: () => change(Core.set(edit(), { later: value }), text + '.', 'later ' + value) }), h('span', null, h('b', null, text), h('span', null, more)));
    const speed = h('input', { type: 'text', inputmode: 'numeric', 'data-key': 'speed', value: e.speed === null ? '' : String(e.speed), placeholder: 'as each trip now', autocomplete: 'off', onchange: (x) => { const v = x.target.value.trim(), n = Number(v.replace(',', '.')); if (v && !(n >= 5 && n <= 100)) { statusText('Write a speed from 5 to 100 km/h.'); x.target.setAttribute('aria-invalid', 'true'); return; } change(Core.set(edit(), { speed: v ? n : null }), 'Speed for estimates changed.', 'speed'); } });
    const input = (c) => { const r = e.rows[c.j]; return h('td', null, h('input', { type: 'text', inputmode: 'numeric', class: 'route-time' + (hand[r.key] !== undefined ? ' hand' : ''), 'data-key': 'time ' + r.key, 'aria-label': 'New time at ' + name(c.stop), value: hm(c.after).replace('–', ''), autocomplete: 'off', onchange: (x) => {
      const v = x.target.value.trim(), m = /^(\d{1,3}):([0-5]\d)(?::([0-5]\d))?$/.exec(v);
      if (!m && v) { statusText('Write the time as HH:MM, for example 07:05, or 24:10 after midnight.'); x.target.setAttribute('aria-invalid', 'true'); return; }
      change(Core.time(edit(), trip.id, r.key, v ? m[1] * 3600 + m[2] * 60 + +(m[3] || 0) : null), v ? 'Time at ' + name(c.stop) + ' set to ' + v + '.' : 'Time at ' + name(c.stop) + ' is calculated again.', 'time ' + r.key);
    } }), hand[r.key] !== undefined ? [h('small', null, ' set by hand '), btn('Reset', () => change(Core.time(edit(), trip.id, r.key, null), 'Time at ' + name(c.stop) + ' is calculated again.', 'time ' + r.key), { 'data-key': 'reset ' + r.key, 'aria-label': 'Calculate the time at ' + name(c.stop) + ' again' })] : c.estimated && h('small', null, ' estimate')); };
    return h('section', { 'aria-labelledby': 'route-times-title' }, h('h3', { id: 'route-times-title' }, 'Times'),
      h('fieldset', { class: 'update-scope' }, h('legend', null, 'What happens to later stops'),
        timing ? later('timing', 'Later stops move, timing points keep their times', 'The feed marks exact times (timepoint = 1). If they cannot be kept, the change is refused') : null,
        later('all', timing ? 'All later stops move, also timing points' : 'Later stops move', 'By the extra travel time'), later('hold', 'All other stops keep their times', 'Only if there is enough time for the new way')),
      h('div', { class: 'pdf-form' }, h('label', null, 'Departure to look at', h('select', { 'data-key': 'trip', onchange: (x) => { M.trip = x.target.value; show(); } }, p.trips.map((t) => h('option', { value: t.id, selected: t.id === M.trip }, hm(begin(t)) + ' · ' + t.id + (e.times[t.id] ? ' · times set by hand' : ''))))), h('label', null, 'Speed for estimates (km/h)', speed)),
      !runs && h('p', { class: 'match-note' }, 'This departure does not run on the chosen dates, so it stays as it is.'), it && it.blocked && h('p', { class: 'match-note' }, h('b', null, 'Cannot be applied. '), it.blocked),
      h('div', { class: 'pdf-scroll', tabindex: '0', role: 'group', 'aria-label': 'Times of the departure ' + hm(begin(trip)) }, h('table', { id: 'route-times' }, h('thead', null, h('tr', null, ['Stop', 'Now', 'New'].map((t) => h('th', { scope: 'col' }, t)))),
        h('tbody', null, cells.map((c) => h('tr', { class: c.state === 'same' ? null : 'update-differs', 'data-stop': M.feed.stops[c.stop].id }, h('td', null, name(c.stop) + (c.k >= 0 && trip.tp[c.k] === '1' ? ' · timing point' : '')), h('td', null, hm(c.before)), c.j < 0 ? h('td', null, 'taken out') : free ? input(c) : h('td', null, hm(c.after))))))),
      h('p', { class: 'update-hint' }, '“estimate” marks a time that was calculated from the length of the way and the speed. Type a time to correct it; empty the field to calculate it again.'));
  }

  /* ---------- approval ---------- */
  function card(it) {
    const ok = M.approved.has(it.id), own = it.notes.filter((n) => !M.geo.notes.includes(n)), from = hm(begin(it.trip)), to = hm(it.next.dep[0] ?? it.next.arr[0]);
    return h('li', { class: 'match-card', 'data-trip': it.trip.id }, h('div', { class: 'match-head' }, h('b', null, (from === to ? from : from + ' → ' + to) + ' · trip ' + it.trip.id), h('span', { class: 'match-tag ' + (ok ? 'yes' : 'open') }, it.blocked ? 'Cannot be applied' : ok ? 'Approved' : 'Not approved')),
      h('p', null, dates(it.days) + ' · service ' + it.trip.service), own.length > 0 && h('p', { class: 'match-note' }, own.join(' ')), it.blocked && h('p', { class: 'match-note' }, h('b', null, 'Cannot be applied. '), it.blocked),
      h('div', { class: 'pdf-actions' }, btn('Look at the times', () => { M.trip = it.trip.id; show('trip'); }, { 'data-key': 'look ' + it.trip.id })),
      !it.blocked && h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: ok, 'data-key': 'approve ' + it.id, onchange: (x) => { if (x.target.checked) M.approved.set(it.id, UpdateCore.stamp(it)); else M.approved.delete(it.id); M.done = null; show(); } }), 'Approve this change on ' + many(it.days.length, 'date')));
  }
  function approval() {
    const free = M.items.filter((i) => !i.blocked), bad = M.items.filter((i) => i.blocked), ok = approvedItems(), reasons = [...new Set(bad.map((i) => i.blocked))], use = (it) => (M.compare === 'approved' ? M.approved.has(it.id) : !it.blocked);
    if (!M.items.length) return h('div', { class: 'pdf-box' }, h('p', null, 'Nothing is changed yet' + (edit() !== history().list[0] ? ' on the chosen dates' : '') + '. Add, move or take out a stop, or choose another way between two stops.'));
    const view = (value, text) => h('label', { class: 'pdf-check' }, h('input', { type: 'radio', name: 'compare', checked: M.compare === value, 'data-key': 'compare ' + value, onchange: () => { M.compare = value; show(); } }), text), head = (it, on) => [hm(on ? it.next.dep[0] ?? it.next.arr[0] : begin(it.trip)), it.blocked ? 'Cannot be applied' : M.approved.has(it.id) ? 'Changed · approved' : 'Changed · not approved', it.trip.id + ' · ' + many(it.days.length, 'date')];
    const fold = (id, text, ...kids) => h('details', { 'data-group': id, open: M.opened.has(id), ontoggle: (e) => { if (!M || e.target.open === M.opened.has(id)) return; if (e.target.open) M.opened.add(id); else M.opened.delete(id); show(); } }, h('summary', { 'data-key': 'fold ' + id }, text), M.opened.has(id) && kids.map((k) => k()));
    return h('section', { 'aria-labelledby': 'route-approve-title' }, h('h3', { id: 'route-approve-title' }, 'Check and approve'),
      M.geo.notes.length > 0 && h('ul', { class: 'update-facts', id: 'route-notes' }, M.geo.notes.map((n) => h('li', null, n))),
      reasons.length > 0 && h('div', { class: 'pdf-box wrong', id: 'route-blocked' }, h('p', null, h('b', null, many(bad.length, 'departure') + ' cannot be applied.')), h('ul', null, reasons.slice(0, 6).map((r) => h('li', null, r))), reasons.length > 6 && h('p', null, 'More reasons are listed with the departures.')),
      fold('grid', 'All departures before and after', () => h('fieldset', { class: 'update-view' }, h('legend', null, 'What to compare with the feed'), view('proposed', 'All proposed changes'), view('approved', 'Only what is approved, as it will be saved')), () => UpdateView.timetable({ h, hm, grid: UpdateCore.grid(M.items, use), stops: M.feed.stops, isNew: () => false, head, label: 'Timetable before and after' })),
      fold('items', 'Departures that change: ' + M.items.length, () => h('ul', { class: 'match-list' }, M.items.slice(0, SHOWN).map(card)), () => (M.items.length > SHOWN ? h('p', null, 'Only the first ' + SHOWN + ' are shown.') : null)),
      free.length > 0 && h('div', { class: 'pdf-actions' }, btn('Approve all ' + free.length + ' departures', () => { for (const i of free) M.approved.set(i.id, UpdateCore.stamp(i)); M.done = null; show(); }, { 'data-key': 'approve all', disabled: ok.length === free.length }), ok.length > 0 && btn('Clear all approvals', () => { M.approved.clear(); M.done = null; show('approve all'); }, { 'data-key': 'clear' })),
      M.done && doneBox(),
      h('div', { class: 'pdf-foot' }, h('p', null, ok.length ? 'Approved: ' + many(ok.length, 'departure') + ' on ' + many(new Set(ok.flatMap((i) => i.days)).size, 'date') + '. Everything else stays as it is.' : 'Nothing is approved yet. Only approved departures are written.'), h('div', { class: 'pdf-actions' }, btn('Save edited GTFS ↓', write, { 'data-key': 'write', class: 'primary', disabled: !ok.length }))));
  }
  function doneBox() {
    const d = M.done, f = (n) => d.files.find((x) => x.name === n);
    return h('div', { class: 'pdf-box done', role: 'status', id: 'route-done' }, h('p', null, h('b', null, 'Saved ' + d.name + '.')),
      h('ul', null, h('li', null, 'The new file was read again: on all ' + d.check.days + ' service days, the line contains exactly the approved changes.'), h('li', null, many(d.check.untouched, 'file') + ' copied without any change, also stops.txt. In stop_times.txt, ' + f('stop_times.txt').kept.toLocaleString('en-GB') + ' other rows kept their exact text.'),
        d.shapes.map((s) => h('li', null, 'New route shape ' + s.id + ': ' + s.note + ' Old shapes were not changed.')),
        d.services.length ? h('li', null, many(d.services.length, 'new service') + ' for trips that change only on some dates: ' + d.services.map((s) => s.id).join(', ') + '. Existing services were not changed.') : h('li', null, 'The calendar files were not changed.'),
        d.cleared.length > 0 && h('li', null, 'The vehicle block was removed from ' + d.cleared.join(', ') + ', because the new times overlap another trip of the same vehicle.')),
      h('p', null, 'Run a full GTFS validator before you publish the feed.'), h('div', { class: 'pdf-actions' }, btn('Save again', () => saveAs(d.blob, d.name)), btn('Save change report', report), btn('Edit the saved feed further', () => load(new File([d.blob], d.name)))));
  }

  /* ---------- screen ---------- */
  function show(focus) {
    if (!M) return;
    const a = document.activeElement, key = focus || (a && a.dataset ? a.dataset.key : null), dock = document.getElementById('p6-dock'), list = document.querySelector('#route-review .route-list'), at = list ? list.scrollTop : 0;
    if (dock) dock.hidden = true;
    const picker = (id, accept, use) => h('input', { type: 'file', id, accept, hidden: true, onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; use(f); } }), file = picker('route-file', '.zip', load), roads = picker('route-roads', '.geojson,.json,application/geo+json,application/json', loadRoads);
    app.replaceChildren(h('section', { id: 'route-review', 'aria-labelledby': 'route-title', 'aria-busy': String(M.busy) },
      h('div', { class: 'pdf-head' }, h('h2', { id: 'route-title', tabindex: '-1' }, 'Edit a route in a GTFS feed'), btn('Close', leave)),
      h('p', null, 'Add stops that the feed already has, take stops out of a trip pattern, change their order, or lead the bus along other roads. You approve each departure and save a copy. All files stay on this device, and the original is not changed.'),
      h('div', { class: 'pdf-actions' }, btn(M.feed ? 'Choose another GTFS ZIP' : 'Choose GTFS ZIP ↑', () => file.click(), { 'data-key': 'choose', class: M.feed ? '' : 'primary', disabled: M.busy }), file, btn(M.roads ? 'Choose another road file' : 'Load roads (GeoJSON) ↑', () => roads.click(), { 'data-key': 'roads', disabled: M.busy }), roads),
      h('p', { class: 'update-hint', id: 'route-roads-state' }, M.roads ? M.roads.name + ' · ' + many(M.roads.graph.lines.length, 'road') + (M.roads.graph.left ? ', ' + many(M.roads.graph.left, 'path') + ' not for buses left out' : '') + ' · ' + (M.roads.graph.oneway ? 'with one-way streets' : 'no one-way streets in the file') + (M.roads.credit ? ' · ' + M.roads.credit : '') : 'No roads loaded. They are needed only for new ways, for example an extract of OpenStreetMap in longitude and latitude.'),
      M.busy && h('p', { role: 'status' }, 'Working. A large feed can take up to a minute.'), M.error && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, M.error)),
      M.feed && !M.busy && body()));
    const next = document.querySelector('#route-review .route-list');
    if (next) next.scrollTop = at;
    if (focus === 'top') { document.getElementById('route-title').focus({ preventScroll: true }); app.scrollIntoView({ block: 'start' }); } else if (key) {
      const n = app.querySelector('[data-key="' + CSS.escape(key) + '"]');
      (n && !n.disabled ? n : document.getElementById('route-title')).focus({ preventScroll: true });
      if (focus && n) n.scrollIntoView({ block: 'nearest' });
    }
  }
  function body() {
    const { feed } = M, order = feed.routes.map((_, i) => i).sort((a, b) => lineText(feed.routes[a]).localeCompare(lineText(feed.routes[b]), 'fi', { numeric: true })).slice(0, 5000), when = (change) => { Object.assign(M.scope, change); update(); };
    const patternText = (p) => name(p.stops[0]) + ' → ' + name(p.stops.at(-1)) + ' · ' + many(p.trips.length, 'departure') + ' · ' + many(p.stops.length, 'stop') + (p.headsigns.length ? ' · towards ' + p.headsigns.slice(0, 2).join(', ') : '');
    const top = [h('div', { class: 'pdf-box' }, h('p', null, feed.name + ' · ' + many(feed.routes.length, 'line') + ' · service from ' + dateText(feed.range[0]) + ' to ' + dateText(feed.range[1]))),
      h('div', { class: 'pdf-form' }, h('label', null, 'Line', h('select', { 'data-key': 'line', onchange: (e) => chooseLine(+e.target.value) }, h('option', { value: '-1', selected: M.line < 0 }, 'Not chosen'), order.map((i) => h('option', { value: String(i), selected: M.line === i }, lineText(feed.routes[i]))))),
        M.patterns.length > 0 && h('label', null, 'Trip pattern', h('select', { 'data-key': 'pattern', onchange: (e) => choosePattern(+e.target.value) }, M.patterns.map((p, i) => h('option', { value: String(i), selected: M.at === i }, patternText(p))))))];
    if (M.at < 0) return top;
    const s = history(), { all, from, to, week } = M.scope;
    return [...top,
      h('h3', null, 'Dates'), h('fieldset', { class: 'update-scope' }, h('legend', null, 'Where the changes apply'),
        h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'route-scope', checked: all, 'data-key': 'scope all', onchange: () => when({ all: true }) }), h('span', null, h('b', null, 'All dates of each departure'), h('span', null, 'With the added and removed dates of the feed'))),
        h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'route-scope', checked: !all, 'data-key': 'scope some', onchange: () => when({ all: false }) }), h('span', null, h('b', null, 'Only some dates'), h('span', null, 'On other dates the departures stay as they are'))),
        !all && h('div', null, h('div', { class: 'pdf-form' }, h('label', null, 'First date', h('input', { type: 'date', value: from, 'data-key': 'from', onchange: (e) => when({ from: e.target.value }) })), h('label', null, 'Last date', h('input', { type: 'date', value: to, 'data-key': 'to', onchange: (e) => when({ to: e.target.value }) }))), h('div', { class: 'pdf-days', role: 'group', 'aria-label': 'Days of the week' }, WEEK.map((d, i) => h('label', null, h('input', { type: 'checkbox', checked: week[i], 'data-key': 'day ' + d, onchange: (e) => when({ week: week.map((x, k) => (k === i ? e.target.checked : x)) }) }), d))))),
      h('h3', null, 'Stops and way'),
      h('div', { class: 'pdf-actions' }, btn('Undo', () => step(-1), { 'data-key': 'undo', disabled: !s.now }), btn('Redo', () => step(1), { 'data-key': 'redo', disabled: s.now === s.list.length - 1 }), btn('Start again', () => { M.chosen = null; change(Core.start(pattern()), 'Back to the pattern of the feed.'); }, { 'data-key': 'reset', disabled: edit().rows === s.list[0].rows && !s.now })),
      h('div', { class: 'route-work' }, mapBox(), h('div', null, adder(), stopList(), M.geo.lost.length > 0 && h('div', { class: 'route-lost' }, h('b', null, 'Taken out of this pattern'), h('ul', null, M.geo.lost.map((k) => h('li', null, name(pattern().stops[k]) + ' ', btn('Put back', () => change(Core.restore(edit(), pattern(), k), name(pattern().stops[k]) + ' is back.', 'row o' + k), { 'data-key': 'back ' + k, 'aria-label': 'Put ' + name(pattern().stops[k]) + ' back' }))))))),
      timesBox(), approval()];
  }

  /* ---------- entry point ---------- */
  const open = h('button', { type: 'button', id: 'route-open', onclick: () => { if (M || reading) return; start(); } }, 'Edit a route in a GTFS feed');
  (document.getElementById('pdf-choose') || document.getElementById('picker')).after(open);
  const close = (old) => function () { if (M) { M = null; client.stop('stopped'); } old(); };
  render = close(render);
  draw = close(draw);
  const oldReplace = canReplace;
  canReplace = function () { return (!edited() || confirm('Discard the changes to this route?')) && oldReplace(); };
  window.addEventListener('beforeunload', (e) => { if (edited()) { e.preventDefault(); e.returnValue = ''; } });
  let width = innerWidth;
  window.addEventListener('resize', () => { if (innerWidth === width) return; width = innerWidth; if (M && M.at >= 0 && !M.busy) { M.view = null; show(); } });

  return { start };
}());
