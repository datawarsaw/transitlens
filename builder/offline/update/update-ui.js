/* Screen for updating an existing GTFS feed with the timetable that is open in the editor.
   Nothing is approved in advance. An approval belongs to exactly what was shown, and is dropped if that changes. */
window.FeedUpdater = (function () {
  'use strict';

  const STEP_MS = 180000, SHOWN = 300;
  let worker = null, waiting = null, asked = 0, M = null;

  /* ---------- worker ---------- */
  function ask(message) {
    if (!worker) {
      const text = (id) => document.getElementById(id).textContent + '\n';
      const url = URL.createObjectURL(new Blob([text('feed-worker'), text('update-core'), text('update-worker')], { type: 'text/javascript' }));
      worker = new Worker(url);
      URL.revokeObjectURL(url);
      worker.onmessage = ({ data: got }) => {
        if (got.progress) { statusText(got.progress); return; }
        if (!waiting || got.id !== waiting.id) return;
        const w = waiting; waiting = null; clearTimeout(w.timer);
        if (got.error) w.reject(Error(got.error)); else w.resolve(got.result);
      };
      worker.onerror = (e) => { e.preventDefault(); stop('The feed could not be processed. It may be too large for this device.'); };
    }
    return new Promise((resolve, reject) => {
      const id = ++asked;
      waiting = { id, resolve, reject, timer: setTimeout(() => stop('This step took more than ' + STEP_MS / 1000 + ' seconds and was stopped.'), STEP_MS) };
      worker.postMessage({ id, ...message });
    });
  }
  function stop(reason) {
    if (worker) worker.terminate();
    worker = null;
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
  const hm = (t) => (t === null || t === undefined ? '–' : pad(Math.floor(t / 3600)) + ':' + pad(Math.floor(t / 60) % 60));
  const dateText = (d) => new Date(d * 86400000).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(',', '');
  const dates = (l) => (l.length < 5 ? l.map(dateText).join(' · ') : many(l.length, 'date') + ' from ' + dateText(l[0]) + ' to ' + dateText(l[l.length - 1]));
  const dateList = (l) => (l.length < 5 ? null : h('details', null, h('summary', null, 'Show all ' + l.length + ' dates'), h('p', null, l.map(dateText).join(' · '))));
  const gone = (mine) => { if (M === mine && document.getElementById('update-review')) return false; if (M === mine) M = null; return true; };
  const lineText = (r) => [r.short || r.id, r.long].filter(Boolean).join(' · ') + ' [' + r.id + ']';

  /* ---------- timetable ---------- */
  function readBook() {
    const b = current, lines = [], at = new Map();
    const rows = (b.Calendar || []).slice(1).map((r) => ({ id: r[0], days: r.slice(1, 8).map(Number), start: UpdateCore.toDay(r[8]), end: UpdateCore.toDay(r[9]) }));
    const single = b['Service dates'].slice(1).map(([id, d, type = '1']) => ({ id, day: UpdateCore.toDay(d), type: +type }));
    const active = UpdateCore.serviceDays(rows, single);
    const line = (id) => { if (!at.has(id)) { at.set(id, lines.length); lines.push({ id, short: (b.Routes.slice(1).find((r) => r[0] === id) || ['', ''])[1] }); } return at.get(id); };
    const trips = b.Times[0].slice(2).map((name, c) => {
      const row = b.Trips ? b.Trips.slice(1).find((r) => r[0] === name) : null;
      const service = row ? row[2] : (b.Calendar || b['Service dates'])[1][0];
      return { key: name, line: line(row ? row[1] : b.Routes[1][0]), days: UpdateCore.sorted(active.get(service) || []), cells: b.Times.slice(1).map((r) => (r[c + 2] === '-' ? null : seconds(r[c + 2]))) };
    });
    return { text: JSON.stringify(b), title: baseName, lines, trips, stops: b.Times.slice(1).map((r) => r[0]), names: new Map(b.Stops.slice(1).map((r) => [r[0], { name: r[1], lat: +r[2], lon: +r[3], text: [r[2].trim(), r[3].trim()] }])) };
  }
  // The same ID is not enough: a feed can use it for another place. An ID that the feed does not have may be a new stop.
  function mapStops() {
    const by = new Map(M.feed.stops.map((s, i) => [s.id, i])), out = new Map(), wrong = [];
    M.fresh = []; M.adds = new Set(); M.choices = {};
    for (const [id, s] of M.book.names) {
      const i = by.get(id), f = M.feed.stops[i];
      if (!f) { M.fresh.push({ id, name: s.name, lat: s.text[0], lon: s.text[1], type: '0', stop: M.feed.stops.length + M.fresh.length }); continue; }
      if (f.type !== '0') { wrong.push(id + ' ' + s.name); continue; }
      const same = StopMatch.baseKey(f.name) === StopMatch.baseKey(s.name) || (f.lat && StopMatch.distance(s, f) <= 150);
      if (same) out.set(id, i); else wrong.push(id + ' ' + s.name + ' (in the feed: ' + f.name + ')');
    }
    M.wrong = wrong;
    M.all = [...M.feed.stops, ...M.fresh];
    for (const s of M.fresh) Object.assign(s, UpdateCore.checkStop(s, M.feed.stops));
    return out;
  }

  /* ---------- flow ---------- */
  function start() {
    if (validate(current).some((p) => !p.w)) { statusText('Correct the blocking errors in the timetable first. Then update the feed.'); return; }
    M = { book: readBook(), feed: null, busy: false, error: '', approved: new Map(), links: {}, more: false, remove: false, date: '', view: 'proposed', zoom: 'whole', opened: new Set(['conflict', 'changed', 'added', 'missing']), done: null };
    show(true);
  }
  function leave() { stop('stopped'); M = null; render(); }
  async function step(work, failed) {
    const mine = M;
    M.busy = true; M.error = ''; show();
    try { await work(mine); if (gone(mine)) return; M.busy = false; show(); } catch (e) {
      if (gone(mine)) return;
      M.busy = false; M.error = e.message; show();
      statusText(failed + ' ' + e.message);
    }
  }
  function load(file) {
    if (!file || !M || M.busy) return;
    Object.assign(M, { feed: null, result: null, done: null, approved: new Map(), links: {}, more: false, remove: false, date: '' });
    statusText('Reading ' + file.name + '…');
    step(async (mine) => {
      stop('stopped');
      const feed = await ask({ action: 'open', file, name: file.name });
      if (M !== mine) return;
      M.feed = { ...feed, name: file.name, size: file.size };
      M.stops = mapStops();
      M.lines = M.book.lines.map((l) => { const f = StopMatch.findLines(l, feed.routes); return f.length === 1 ? f[0] : -1; });
      await loadLines(mine);
    }, 'The feed was not loaded.');
  }
  async function loadLines(mine) {
    const chosen = [...new Set(M.lines.filter((l) => l >= 0))];
    M.result = null; M.data = null;
    if (!chosen.length) { statusText('Choose the line in the feed.'); return; }
    const got = await ask({ action: 'load', routes: chosen });
    if (M !== mine) return;
    M.data = { ...got, days: new Map(got.days.map(([id, l]) => [id, new Set(l)])), weekly: new Set(got.weekly), shapes: new Map(got.shapes) };
    compare();
  }
  function compare() {
    const added = new Map(M.fresh.filter((s) => M.adds.has(s.id)).map((s) => [s.id, s.stop]));
    const updates = M.book.trips.filter((t) => M.lines[t.line] >= 0).map((t) => {
      const rows = M.book.stops.map((id, i) => ({ id, stop: M.stops.get(id) ?? added.get(id) ?? -1, fresh: added.has(id), time: t.cells[i] })), served = rows.filter((r) => r.time !== null);
      return { key: t.key, route: M.lines[t.line], days: t.days, rows, exact: served.some((r) => r.time % 60), unknown: [...new Set(served.filter((r) => r.stop < 0).map((r) => r.id + ' ' + M.book.names.get(r.id).name))] };
    });
    M.result = UpdateCore.compare(updates, M.data.trips, { days: M.data.days, range: M.feed.range, more: M.more, links: M.links, stops: M.all, shapes: M.data.shapes, choices: M.choices });
    // An approval survives only if the user would see exactly the same content again.
    const before = M.approved.size;
    for (const [id, stamp] of M.approved) { const it = M.result.items.find((x) => x.id === id); if (!it || UpdateCore.stamp(it) !== stamp) M.approved.delete(id); }
    M.dropped = before - M.approved.size;
    M.done = null;
    if (M.dropped || !M.approved.size) M.remove = false;
    const n = (k) => M.result.items.filter((i) => i.kind === k).length;
    statusText('Compared with ' + M.feed.name + ' on this device · ' + n('changed') + ' changed, ' + n('added') + ' new, ' + n('missing') + ' only in the feed, ' + n('same') + ' unchanged, ' + n('conflict') + ' unclear.' + (M.dropped ? ' ' + many(M.dropped, 'approval was', 'approvals were') + ' removed because the comparison changed.' : ''));
  }
  const approvedItems = () => M.result.items.filter((i) => M.approved.get(i.id) === UpdateCore.stamp(i));

  function write() {
    if (JSON.stringify(current) !== M.book.text) { M.book = readBook(); M.approved.clear(); M.stops = mapStops(); compare(); M.error = 'The timetable has changed since the comparison. Check and approve again.'; show(); return; }
    const items = approvedItems();
    if (!items.length || (items.some((i) => i.kind === 'missing') && !M.remove)) return;
    statusText('Writing the updated feed…');
    step(async (mine) => {
      const plan = UpdateCore.plan(items, { days: M.data.days, weekly: M.data.weekly, mates: M.data.mates });
      const done = await ask({ action: 'write', plan, approved: items });
      if (M !== mine) return;
      M.done = { ...done, items, name: M.feed.name.replace(/\.zip$/i, '') + '-updated.zip' };
      saveAs(done.blob, M.done.name);
      statusText('Saved ' + M.done.name + '. The original file was not changed.');
    }, 'The feed was not updated.');
  }
  function report() {
    const d = M.done, log = UpdateCore.report({ feed: { name: M.feed.name, bytes: M.feed.size }, timetable: M.book.title, updated: d.name, result: M.result, items: d.items, done: d, routes: M.feed.routes, stops: M.all });
    saveAs(new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }), d.name.replace(/\.zip$/, '-report.json'));
  }

  /* ---------- items ---------- */
  const names = { conflict: 'Needs a decision', changed: 'Changed times', added: 'New departures', missing: 'Only in the feed', same: 'Unchanged' };
  const ends = (t) => { const s = M.all; return s[t.stops[0]].name + ' → ' + s[t.stops[t.stops.length - 1]].name; };
  const tripText = (id) => { const t = M.data.trips.find((x) => x.id === id); return hm(UpdateCore.refTime(t, 0, false)) + ' ' + ends(t) + ' (trip ' + t.id + ')'; };
  function title(it) {
    const base = it.trip || it.like, now = it.trip && hm(UpdateCore.refTime(it.trip, 0, false)), next = it.next && hm(it.next.dep[0] ?? it.next.arr[0]);
    if (it.kind === 'conflict') return hm(it.update.first) + ' · ' + it.update.key + ' in the timetable';
    return (it.kind === 'changed' ? (now !== next ? now + ' → ' + next : it.next.put.length ? now + ' · new stop ' + it.next.added.map((s) => s.name).join(', ') : now + ' · later stops change') : it.kind === 'added' ? next + ' · new' : now) + ' · ' + ends(it.next || base);
  }
  function timesTable(it) {
    const [{ cells }] = UpdateCore.grid([it], () => true).columns, from = it.next ? it.next.from : null, listed = new Set(it.at || []);
    const about = (c, j) => (c.fresh ? ' · new stop' : it.next && !listed.has(from[j]) ? ' · not in the timetable' : '');
    return h('details', null, h('summary', null, 'Stops and times'), h('div', { class: 'pdf-scroll', tabindex: '0', role: 'group', 'aria-label': 'Stops and times' }, h('table', null,
      h('thead', null, h('tr', null, ['Stop', it.trip && 'Now', it.next && 'New'].filter(Boolean).map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, cells.map((c, j) => h('tr', { class: c.state === 'changed' || c.fresh ? 'update-differs' : null }, h('td', null, M.all[c.stop].name + ' [' + M.all[c.stop].id + ']' + about(c, j)), it.trip && h('td', null, hm(c.before)), it.next && h('td', null, hm(c.after), c.estimated && h('small', null, ' estimate'))))))));
  }
  function card(it) {
    const ok = M.approved.has(it.id), free = !it.blocked && it.kind !== 'conflict' && it.kind !== 'same', u = it.update;
    const verb = { changed: 'Approve the new times', added: 'Approve the new departure', missing: 'Approve removing this departure' }[it.kind];
    const link = (value, ...text) => h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'link ' + it.id, 'data-key': 'link ' + it.id + JSON.stringify(value), onchange: () => { M.links[u.key] = value; compare(); show(); } }), h('span', null, h('b', null, text)));
    return h('li', { class: 'match-card', 'data-kind': it.kind, 'data-trip': (it.trip || {}).id || null, 'data-update': u ? u.key : null },
      h('div', { class: 'match-head' }, h('b', null, title(it)), free && h('span', { class: 'match-tag ' + (ok ? 'yes' : 'open') }, ok ? 'Approved' : 'Not approved')),
      h('p', null, dates(it.days)), dateList(it.days),
      it.trip && h('p', null, 'Line ' + (M.feed.routes[it.route].short || M.feed.routes[it.route].id) + ' · trip ' + it.trip.id + (it.trip.headsign ? ' · towards ' + it.trip.headsign : '') + ' · service ' + it.trip.service),
      it.kind === 'missing' && !it.midnight && h('p', { class: 'match-note' }, 'The timetable does not contain this departure. It stays in the feed unless you approve removing it.'),
      it.notes.length > 0 && h('p', { class: 'match-note' }, it.notes.join(' ')),
      it.blocked && h('p', { class: 'match-note' }, h('b', null, 'Cannot be applied. '), it.blocked),
      it.kind === 'conflict' && !it.blocked && h('fieldset', null, h('legend', null, 'Decision for ' + it.update.key),
        h('p', null, it.likes ? 'The feed has several variants of the line with these stops. Which one should the new departure follow?' : 'It is not clear whether this is an existing departure with new times or a new one.'),
        it.options.map((id) => link({ to: id }, 'New times for ' + tripText(id))),
        !it.likes && link({ like: '' }, 'A new departure'),
        (it.likes || []).map((id) => link({ like: id }, 'New departure like ' + tripText(id)))),
      u && M.links[u.key] && h('p', null, 'You decided how to treat this departure. ', btn('Change the decision', () => { delete M.links[u.key]; compare(); show(); }, { 'data-key': 'unlink ' + it.id })),
      it.kind !== 'conflict' && timesTable(it),
      free && h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: ok, 'data-key': 'approve ' + it.id, onchange: (e) => { if (e.target.checked) M.approved.set(it.id, UpdateCore.stamp(it)); else M.approved.delete(it.id); M.done = null; if (it.kind === 'missing') M.remove = false; show(); } }), verb + ' on ' + many(it.days.length, 'date')));
  }

  /* ---------- new stops ---------- */
  function newStops() {
    if (!M.fresh.length) return null;
    return [h('h3', { id: 'update-new' }, 'New stops'), h('p', null, 'The feed does not have these stops of the timetable. Confirm a stop only if it is really new; otherwise go back and match it. A confirmed stop is written only together with an approved departure that uses it.'),
      h('ul', { class: 'match-list' }, M.fresh.map((s) => {
        const on = M.adds.has(s.id), put = on && M.result ? M.result.items.flatMap((i) => (i.next ? i.next.put.filter((p) => p.stop === s.stop) : [])) : [], places = new Map(put.flatMap((p) => p.options.map((o) => [o.after, o]))), clear = put.every((p) => p.clear), used = new Set(put.map((p) => p.after));
        const extra = (o) => (o.extra === null ? '' : ' (' + (o.extra >= 0 ? '+' : '') + o.extra.toLocaleString('en-GB') + ' m)');
        return h('li', { class: 'match-card', 'data-new': s.id }, h('div', { class: 'match-head' }, h('b', null, s.name + ' [' + s.id + ']'), h('span', { class: 'match-tag ' + (on ? 'yes' : 'open') }, on ? 'Confirmed' : s.problems.length ? 'Cannot be added' : 'Not confirmed')),
          h('p', null, 'Position: ' + (s.lat || '–') + ', ' + (s.lon || '–')), s.warnings.map((w) => h('p', { class: 'match-note' }, w)),
          s.problems.length > 0 && h('p', { class: 'match-note' }, h('b', null, 'Cannot be added. '), s.problems.join(' ')),
          put.length > 0 && places.size > 1 && h('div', { class: 'pdf-form' }, h('label', null, 'Place on the line for ' + s.name, h('select', { 'data-key': 'place ' + s.id, onchange: (e) => { if (e.target.value === '') delete M.choices[s.stop]; else M.choices[s.stop] = +e.target.value; compare(); show(); } },
            h('option', { value: '', selected: M.choices[s.stop] === undefined }, clear || M.choices[s.stop] !== undefined ? 'Shortest way' + (M.choices[s.stop] === undefined && used.size === 1 && !used.has(-1) ? ': after ' + M.all[[...used][0]].name : '') : 'Not clear – please choose'),
            [...places].map(([after, o]) => h('option', { value: String(after), selected: M.choices[s.stop] === after }, (after < 0 ? 'Before the first stop' : 'After ' + M.all[after].name) + extra(o)))))),
          !s.problems.length && h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: on, 'data-key': 'new ' + s.id, onchange: (e) => { if (e.target.checked) M.adds.add(s.id); else { M.adds.delete(s.id); delete M.choices[s.stop]; } if (M.data) compare(); show(); } }), 'Yes, ' + s.name + ' is a new stop at this position'));
      }))];
  }

  /* ---------- before and after ---------- */
  function comparison(items) {
    const saved = M.view === 'approved', use = (it) => (saved ? M.approved.get(it.id) === UpdateCore.stamp(it) : it.kind !== 'conflict' && !it.blocked), list = items.filter((i) => i.kind !== 'conflict').sort((a, b) => begin(a) - begin(b)), conflicts = items.length - list.length;
    const radio = (value, text) => h('label', { class: 'pdf-check' }, h('input', { type: 'radio', name: 'view', checked: M.view === value, 'data-key': 'view ' + value, onchange: () => { M.view = value; show(); } }), text);
    const head = (it, on) => [hm(it.next && on ? it.next.dep[0] ?? it.next.arr[0] : begin(it)), it.kind === 'same' ? 'Unchanged' : (it.kind === 'changed' ? 'Changed' : it.kind === 'added' ? 'New' : on ? 'Removed' : 'Only in the feed') + (it.blocked ? ' · cannot be applied' : M.approved.has(it.id) ? ' · approved' : ' · not approved'), (it.trip ? it.trip.id : it.update.key) + ' · ' + many(it.days.length, 'date')];
    const route = UpdateCore.route(list, use, { stops: M.all, shapes: M.data.shapes });
    if (!list.length) return h('section', { id: 'update-compare', 'aria-labelledby': 'update-compare-title' }, h('h3', { id: 'update-compare-title' }, 'Before and after'), h('p', { class: 'update-empty' }, 'There is nothing to compare yet. ' + (conflicts ? 'All departures need a decision first.' : 'No departures run on this date.')));
    return h('section', { id: 'update-compare', 'aria-labelledby': 'update-compare-title' }, h('h3', { id: 'update-compare-title' }, 'Before and after' + (M.date === '' ? '' : ' on ' + dateText(+M.date))),
      h('fieldset', { class: 'update-view' }, h('legend', null, 'What to compare with the feed'), radio('proposed', 'All proposed changes'), radio('approved', 'Only what is approved, as it will be saved')),
      h('h4', null, 'Timetable'), UpdateView.timetable({ h, hm, grid: UpdateCore.grid(list, use), stops: M.all, isNew: (i) => i >= M.feed.stops.length, head, label: 'Timetable before and after' }),
      h('p', { class: 'update-hint' }, 'Struck times are in the feed now. “estimate” marks a time that neither the timetable nor the feed gives; it is calculated from the neighbouring stops.' + (saved ? '' : ' Departures that are only in the feed are shown as removed here, but they stay unless you approve removing them.')),
      conflicts > 0 && h('p', null, many(conflicts, 'departure') + ' that ' + (conflicts > 1 ? 'need' : 'needs') + ' a decision ' + (conflicts > 1 ? 'are' : 'is') + ' not shown here.'),
      h('h4', null, 'Route'), UpdateView.map({ h, route, stops: M.all, zoom: M.zoom, setZoom: (zoom) => { M.zoom = zoom; show(); }, width: app.clientWidth - (innerWidth > 820 ? 46 : 30), many, btn }));
  }
  const begin = (it) => (it.trip ? UpdateCore.refTime(it.trip, 0, false) : it.next.dep[0] ?? it.next.arr[0]);

  /* ---------- one date ---------- */
  function dayTable() {
    const d = +M.date, rows = M.result.items.filter((i) => i.days.includes(d)).map((it) => {
      const ok = M.approved.has(it.id), now = it.trip ? UpdateCore.refTime(it.trip, 0, false) : null, next = it.next ? it.next.dep[0] ?? it.next.arr[0] : null;
      const after = it.kind === 'missing' ? (ok ? null : now) : it.kind === 'changed' ? (ok ? next : now) : it.kind === 'added' ? (ok ? next : null) : it.kind === 'same' ? now : null;
      return { it, ok, now, after, key: now ?? next ?? it.update.first };
    }).sort((a, b) => a.key - b.key), left = M.result.outside.filter((o) => o.days.includes(d)).length;
    return h('div', null, h('div', { class: 'pdf-scroll', tabindex: '0', role: 'group', 'aria-label': 'Departures on ' + dateText(d) }, h('table', null,
      h('thead', null, h('tr', null, ['In the feed now', 'After the update', 'Line', 'Trip', 'State'].map((t) => h('th', { scope: 'col' }, t)))),
      h('tbody', null, rows.map(({ it, ok, now, after }) => h('tr', null, h('td', null, hm(now)), h('td', null, hm(after)), h('td', null, M.feed.routes[it.route].short || M.feed.routes[it.route].id), h('td', null, it.trip ? it.trip.id : it.update.key), h('td', null, names[it.kind] + (it.kind === 'same' ? '' : it.blocked || it.kind === 'conflict' ? ' · not applied' : ok ? ' · approved' : ' · not approved'))))))),
      left > 0 && h('p', null, many(left, 'other departure') + ' of these lines on this date ' + (left > 1 ? 'have' : 'has') + ' other stops, such as the other direction, and ' + (left > 1 ? 'stay' : 'stays') + ' as ' + (left > 1 ? 'they are.' : 'it is.')));
  }

  /* ---------- screen ---------- */
  function show(top) {
    if (!M) return;
    const a = document.activeElement, key = a && a.dataset ? a.dataset.key : null, dock = document.getElementById('p6-dock');
    if (dock) dock.hidden = true;
    const file = h('input', { type: 'file', id: 'update-file', accept: '.zip', hidden: true, onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; load(f); } });
    app.replaceChildren(h('section', { id: 'update-review', 'aria-labelledby': 'update-title', 'aria-busy': String(M.busy) },
      h('div', { class: 'pdf-head' }, h('h2', { id: 'update-title', tabindex: '-1' }, 'Update a GTFS feed – ' + M.book.title), btn('Back to the timetable', leave)),
      h('p', null, 'Compare this timetable with a GTFS feed that you already have, approve the changes one by one, and save an updated copy. Both files stay on this device. The original file is not changed.'),
      h('div', { class: 'pdf-actions' }, btn(M.feed ? 'Choose another GTFS ZIP' : 'Choose GTFS ZIP ↑', () => file.click(), { 'data-key': 'choose', class: M.feed ? '' : 'primary', disabled: M.busy }), file),
      M.busy && h('p', { role: 'status' }, 'Working. A large feed can take up to a minute.'),
      M.error && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, M.error)),
      M.feed && !M.busy && body()));
    if (top) { document.getElementById('update-title').focus({ preventScroll: true }); app.scrollIntoView({ block: 'start' }); } else if (key) {
      const n = app.querySelector('[data-key="' + CSS.escape(key) + '"]');
      (n && !n.disabled ? n : document.getElementById('update-title')).focus({ preventScroll: true });
    }
  }
  function body() {
    const { feed, book, result: r } = M, order = feed.routes.map((_, i) => i).sort((a, b) => lineText(feed.routes[a]).localeCompare(lineText(feed.routes[b]), 'fi', { numeric: true })).slice(0, 5000);
    const lines = h('div', { class: 'pdf-form' }, book.lines.map((l, n) => h('label', null, 'Line in the feed for line ' + (l.short || l.id),
      h('select', { 'data-key': 'line ' + n, onchange: (e) => { M.lines[n] = +e.target.value; M.links = {}; step(loadLines, 'The line was not loaded.'); } }, h('option', { value: '-1', selected: M.lines[n] < 0 }, 'Not chosen'), order.map((i) => h('option', { value: String(i), selected: M.lines[n] === i }, lineText(feed.routes[i])))))));
    const head = [h('div', { class: 'pdf-box' }, h('p', null, feed.name + ' · ' + many(feed.routes.length, 'line') + ' · service from ' + dateText(feed.range[0]) + ' to ' + dateText(feed.range[1]))), lines,
      M.wrong.length > 0 && h('div', { class: 'pdf-box must' }, h('p', null, 'These stops of the timetable are not the same in the feed: ' + M.wrong.slice(0, 8).join('; ') + (M.wrong.length > 8 ? '…' : '') + '. Go back and match the stops to this feed first.')), newStops()];
    if (!r) return [...head, h('div', { class: 'pdf-box must' }, h('p', null, 'Choose the line in the feed. The number alone was not found or not clear.'))];
    const items = r.items, ok = approvedItems(), removed = ok.filter((i) => i.kind === 'missing'), easy = items.filter((i) => (i.kind === 'changed' || i.kind === 'added') && !i.blocked), count = (k) => items.filter((i) => i.kind === k);
    const worst = Math.max(0, ...r.scope.map((d) => { const all = items.filter((i) => i.trip && i.days.includes(d)).length, off = removed.filter((i) => i.days.includes(d)).length; return all ? off / all : 0; }));
    const shown = M.date === '' ? items : items.filter((i) => i.days.includes(+M.date));
    return [...head,
      h('h3', null, 'Dates'),
      h('fieldset', { class: 'update-scope' }, h('legend', null, 'Where the changes apply'),
        h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'scope', checked: !M.more, 'data-key': 'scope own', onchange: () => { M.more = false; compare(); show(); } }), h('span', null, h('b', null, 'Only the dates in the timetable'), h('span', null, dates(M.more ? r.scope.filter((d) => !r.more.includes(d)) : r.scope) || 'None'))),
        r.more.length > 0 && h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'scope', checked: M.more, 'data-key': 'scope more', onchange: () => { M.more = true; compare(); show(); } }), h('span', null, h('b', null, 'Also ' + many(r.more.length, 'more date') + ' on which the feed has exactly the same trips of the line'), h('span', null, dates(r.more)))),
        dateList(r.scope)),
      r.beyond.length > 0 && h('div', { class: 'pdf-box must' }, h('p', null, many(r.beyond.length, 'date') + ' of the timetable ' + (r.beyond.length > 1 ? 'are' : 'is') + ' outside the period of this feed and cannot be updated: ' + dates(r.beyond) + '.')),
      h('div', { class: 'update-counts' }, Object.keys(names).map((k) => h('div', null, h('b', null, String(count(k).length)), h('span', null, names[k]))), h('div', null, h('b', null, String(r.outside.length)), h('span', null, 'Not compared'))),
      r.scope.length > 0 && h('div', { class: 'pdf-form' }, h('label', null, 'Look at one date', h('select', { 'data-key': 'date', onchange: (e) => { M.date = e.target.value; show(); } }, h('option', { value: '', selected: M.date === '' }, 'All dates'), r.scope.map((d) => h('option', { value: String(d), selected: M.date === String(d) }, dateText(d)))))),
      M.date !== '' && r.scope.includes(+M.date) && dayTable(),
      items.length > 0 && comparison(shown),
      easy.length > 1 && h('div', { class: 'pdf-actions' }, btn('Approve all ' + easy.length + ' changed and new departures', () => { for (const i of easy) M.approved.set(i.id, UpdateCore.stamp(i)); M.done = null; show(); }, { 'data-key': 'approve all' }), ok.length > 0 && btn('Clear all approvals', () => { M.approved.clear(); M.remove = false; M.done = null; show(); }, { 'data-key': 'clear' })),
      Object.keys(names).map((k) => { const l = shown.filter((i) => i.kind === k); return l.length > 0 && h('details', { 'data-group': k, open: M.opened.has(k), ontoggle: (e) => { if (!M) return; if (e.target.open) M.opened.add(k); else M.opened.delete(k); } }, h('summary', null, names[k] + ': ' + l.length), h('ul', { class: 'match-list' }, l.slice(0, SHOWN).map(card)), l.length > SHOWN && h('p', null, 'Only the first ' + SHOWN + ' are shown. Choose one date to see fewer.')); }),
      r.outside.length > 0 && h('details', { 'data-group': 'outside' }, h('summary', null, 'Not compared: ' + r.outside.length), h('p', null, 'These trips of the line do not have the stops of this timetable, for example the other direction or another variant. They stay as they are.'), h('ul', null, r.outside.slice(0, 100).map((o) => h('li', null, hm(UpdateCore.refTime(o.trip, 0, false)) + ' ' + ends(o.trip) + ' (trip ' + o.trip.id + ')' + (o.why === 'loop' ? ' – its stops fit the timetable in more than one way' : o.why === 'untimed' ? ' – the feed has no times at these stops' : ''))))),
      removed.length > 0 && h('div', { class: 'pdf-box wrong' }, worst >= 0.5 && h('p', null, 'On at least one date you are removing ' + Math.round(worst * 100) + '% of the compared departures. Check that the timetable is complete.'), h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: M.remove, 'data-key': 'remove', onchange: (e) => { M.remove = e.target.checked; show(); } }), 'Yes, remove ' + many(removed.length, 'departure') + ' on the listed dates')),
      M.done && doneBox(),
      h('div', { class: 'pdf-foot' }, h('p', null, ok.length ? 'Approved: ' + ['changed', 'added', 'missing'].map((k) => [ok.filter((i) => i.kind === k).length, { changed: 'changed', added: 'new', missing: 'removed' }[k]]).filter(([n]) => n).map(([n, w]) => n + ' ' + w).join(', ') + '. Everything else stays as it is.' : 'Nothing is approved yet. Only approved changes are written.'),
        h('div', { class: 'pdf-actions' }, btn('Save updated GTFS ↓', write, { 'data-key': 'write', class: 'primary', disabled: !ok.length || (removed.length > 0 && !M.remove) }))),
    ];
  }
  function doneBox() {
    const d = M.done, f = (n) => d.files.find((x) => x.name === n);
    return h('div', { class: 'pdf-box done', role: 'status', id: 'update-done' }, h('p', null, h('b', null, 'Saved ' + d.name + '.')),
      h('ul', null, h('li', null, 'The new file was read again: on all ' + d.check.days + ' service days, the lines contain exactly the approved changes.'), h('li', null, many(d.check.untouched, 'file') + ' copied without any change. In trips.txt, ' + f('trips.txt').kept.toLocaleString('en-GB') + ' other rows kept their exact text.'),
        d.stops.length > 0 && h('li', null, 'Added to stops.txt: ' + d.stops.map((s) => s.name + ' [' + s.id + ']').join(', ') + '. Existing stops were not changed.' + (d.stops[0].empty.length ? ' These columns are empty for new stops: ' + d.stops[0].empty.join(', ') + '.' : '')),
        d.shapes.length > 0 && h('li', null, many(d.shapes.length, 'new route shape') + ' with straight lines to new stops: ' + d.shapes.map((s) => s.id).join(', ') + '. Old shapes were not changed.'),
        d.services.length > 0 ? h('li', null, many(d.services.length, 'new service') + ' for trips that change only on some dates: ' + d.services.map((s) => s.id).join(', ') + '. Existing services were not changed.') : h('li', null, 'The calendar files were not changed.'),
        d.cleared.length > 0 && h('li', null, 'The vehicle block was removed from ' + d.cleared.join(', ') + ', because the new times overlap another trip of the same vehicle.')),
      h('p', null, 'Run a full GTFS validator before you publish the feed.'), h('div', { class: 'pdf-actions' }, btn('Save again', () => saveAs(d.blob, d.name)), btn('Save change report', report)));
  }

  /* ---------- entry point ---------- */
  const oldRender = render;
  render = function () {
    if (M) { M = null; stop('stopped'); }
    oldRender();
    const aside = document.querySelector('#app aside');
    if (!current || !aside || !current.Stops || !current.Times || aside.querySelector('#update-open')) return;
    aside.insertBefore(h('button', { type: 'button', id: 'update-open', class: 'wide p6-aside-btn', onclick: start }, 'Update an existing GTFS feed'), aside.querySelector('.hint'));
  };
  const oldDraw = draw;
  draw = function () { if (M) { M = null; stop('stopped'); } oldDraw(); };

  return { start };
}());
