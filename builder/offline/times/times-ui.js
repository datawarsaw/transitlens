/* Timetable Studio: edits the times of all departures of one direction, in a table and in a time–distance diagram.
   Both show the same edit, so there is one list of steps to undo. Nothing is approved in advance. An approval belongs to
   exactly what was shown, and is dropped if that changes. */
window.TimetableStudio = (function () {
  'use strict';

  const SHOWN = 300, COLUMNS = 150, WEEK = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const Core = window.TimesCore, View = window.TimesView, client = FeedClient((text) => statusText(text));
  let M = null, drag = null;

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
  const hm = Core.hm, len = (t) => Math.floor(t / 60) + (t % 60 ? ':' + pad(t % 60) : '');
  const dateText = (d) => new Date(d * 86400000).toLocaleDateString('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }).replace(',', '');
  const dates = (l) => (l.length < 5 ? l.map(dateText).join(' · ') : many(l.length, 'date') + ' from ' + dateText(l[0]) + ' to ' + dateText(l[l.length - 1]));
  const iso = (d) => new Date(d * 86400000).toISOString().slice(0, 10);
  const gone = (mine) => { if (M === mine && document.getElementById('studio-review')) return false; if (M === mine) M = null; return true; };
  const name = (i) => M.feed.stops[i].name, lineText = (r) => [r.short || r.id, r.long].filter(Boolean).join(' · ') + ' [' + r.id + ']';
  const find = (key) => app.querySelector('[data-key="' + CSS.escape(key) + '"]');
  // Minutes or minutes:seconds. Returns seconds, or null.
  const length = (text) => { const m = /^\s*(\d{1,4})(?::([0-5]\d))?\s*$/.exec(text); return m ? m[1] * 60 + +(m[2] || 0) : null; };
  function refuse(input, text) { statusText(text); if (input) { input.setAttribute('aria-invalid', 'true'); input.focus(); } }

  /* ---------- state ---------- */
  const group = () => M.groups[M.at];
  const history = () => {
    if (!M.hist) M.hist = { list: [Core.start()], now: 0, saved: Core.start(), mark: null };
    return M.hist;
  };
  const edit = () => { const s = history(); return s.list[s.now]; };
  const sliceOf = (e, g) => ({
    trips: Object.fromEntries(Object.entries(e.trips || {}).filter(([id]) => g.byId.has(id))),
    blocks: Object.fromEntries(Object.entries(e.blocks || {}).filter(([id]) => g.byId.has(id))),
    made: (e.made || []).filter((m) => g.byId.has(m.like)),
    count: 0,
  });
  const dirtyGroup = (g) => { const s = history(); return !Core.sameEdit(sliceOf(s.list[s.now], g), sliceOf(s.saved, g)); };
  const edited = () => Boolean(M && M.hist && !Core.sameEdit(M.hist.list[M.hist.now], M.hist.saved));
  // Steps with the same mark, such as several presses of an arrow key, are undone together.
  function change(next, text, focus, mark) {
    if (M.scn && window.ScenariosUI && ScenariosUI.isBaselineActive(M)) {
      statusText('Baseline is frozen and immutable. Clone it into a variant under Scenarios to edit.');
      show(focus);
      return;
    }
    const s = history();
    if (next === s.list[s.now]) { statusText(text + ' Nothing is different.'); return; }
    if (mark && s.mark === mark && s.now === s.list.length - 1 && s.now) s.list[s.now] = next; else { s.list = [...s.list.slice(0, s.now + 1), next].slice(-200); s.now = s.list.length - 1; }
    s.mark = mark || null;
    if (M.scn && window.ScenariosUI) ScenariosUI.syncActiveEdit(M, s.list[s.now]);
    update(text, focus);
  }
  function step(by) {
    if (M && M.tab === 'duties' && window.DutiesUI) { DutiesUI.stepHistory(M, by, show); return; }
    if (M && M.tab === 'transfers' && window.TransfersUI) { TransfersUI.stepHistory(M, by, (f) => update('Transfer review history updated.', f)); return; }
    const s = history(), to = Math.max(0, Math.min(s.list.length - 1, s.now + by)); if (to === s.now) return; s.now = to; s.mark = null; if (M.scn && window.ScenariosUI) ScenariosUI.syncActiveEdit(M, s.list[s.now]); update(by < 0 ? 'Undone.' : 'Done again.', by < 0 ? 'undo' : 'redo');
  }
  function scope() {
    const { from, to, week, kind, day } = M.scope, out = new Set();
    if (kind === 'all') return null;
    if (kind === 'day') return new Set([day]);
    const a = UpdateCore.toDay(from.replaceAll('-', '')), b = UpdateCore.toDay(to.replaceAll('-', ''));
    if (a !== null && b !== null) for (let d = Math.max(a, M.feed.range[0]); d <= Math.min(b, M.feed.range[1]); d++) if (week[UpdateCore.weekday(d)]) out.add(d);
    return out;
  }
  const world = () => ({ days: M.data.days, scope: scope(), stops: M.feed.stops, type: M.feed.routes[M.line].type });
  const now = (id) => Core.get(edit(), group(), id);
  const survey = (e) => Core.survey(e, group(), { days: M.data.days, scope: scope(), options: M.check, mates: M.data.mates });
  const resetCurrentGroup = () => {
    const e = edit(), g = group();
    return {
      ...e,
      trips: Object.fromEntries(Object.entries(e.trips).filter(([id]) => !g.byId.has(id))),
      made: e.made.filter((m) => !g.byId.has(m.like)),
    };
  };
  // Works out everything again. An approval survives only if the user would see exactly the same content.
  function update(text, focus) {
    const w = world(), g = group(), before = M.approved.size;
    const isBlocks = M.tab === 'blocks' || M.tab === 'duties' || M.tab === 'transfers';
    const daySource = isBlocks ? M.data.trips : g.trips;
    const all = UpdateCore.sorted(new Set([...new Set(daySource.map((t) => t.service))].flatMap((s) => [...(M.data.days.get(s) || [])])));
    // Only dates on which the changes apply can be shown, so nothing is edited on a date that stays as it is.
    M.dayList = w.scope ? all.filter((d) => w.scope.has(d)) : all;
    if (!M.dayList.includes(M.day) && M.dayList.length) M.day = M.dayList[0];
    // Always compute vehicle block state so both views stay in sync and edited block_ids are strictly validated.
    M.blkData = BlocksUI.compute(M, edit(), w.scope);
    const blockErrors = (id, blk) => BlocksCore.validateTripBlock(id, blk, M.blkData.survey);
    const wWithBlock = { ...w, blockErrors };
    M.items = isBlocks
      ? M.groups.flatMap((gr) => Core.items(edit(), gr, wWithBlock)).sort((a, b) => Core.begin(a.next) - Core.begin(b.next) || (a.id < b.id ? -1 : 1))
      : Core.items(edit(), g, wWithBlock);
    for (const [id, stamp] of M.approved) { const it = M.items.find((x) => x.id === id); if (!it || it.blocked || UpdateCore.stamp(it) !== stamp) M.approved.delete(id); }
    const day = M.dayList.length ? Core.runs(edit(), g, M.day, w) : [], { from, to } = M.window;
    M.runs = day.filter((v) => { const [a, z] = UpdateCore.span(v); return (from === null || z >= from) && (to === null || a <= to); });
    M.hidden = Math.max(0, M.runs.length - COLUMNS); M.runs = M.runs.slice(0, COLUMNS);
    // Departures that cannot be seen are never changed by a step for the selected ones.
    const seen = new Set(M.runs.map((v) => v.id));
    for (const id of M.picked) if (!seen.has(id)) M.picked.delete(id);
    if (!seen.has(M.sel.id)) M.sel = M.runs.length ? { id: M.runs[0].id, row: M.runs[0].rows[0] } : { id: '', row: 0 };
    M.conflicts = survey(edit());
    M.bad = new Map(M.runs.filter((v) => v.changed).map((v) => [v.id, Core.check(v, w.stops, w.type).cells]).filter(([, c]) => c.size));
    M.clash = new Set(M.conflicts.filter((c) => c.fresh && c.type !== 'gap' && c.days.includes(M.day)).flatMap((c) => c.ids.map((id) => id + '|' + c.row)));
    M.ways = Core.headways(day, M.check);
    M.gaps = new Map(M.ways.gaps.map((x) => [x.b.id, x]));
    const dropped = before - M.approved.size, bad = M.items.filter((i) => i.blocked).length;
    const fresh = isBlocks ? M.blkData.survey.conflicts.filter((c) => c.fresh && c.type !== 'unknown_transfer').length : M.conflicts.filter((c) => c.fresh && c.type !== 'gap').length;
    const eNow = edit();
    const off = isBlocks
      ? new Set([...Object.keys(eNow.trips), ...Object.keys(eNow.blocks || {}), ...eNow.made.map((m) => m.id)]).size - M.items.length
      : new Set([...Object.keys(sliceOf(eNow, g).trips), ...Object.keys(sliceOf(eNow, g).blocks), ...sliceOf(eNow, g).made.map((m) => m.id)]).size - M.items.length;
    M.done = null; judge();
    statusText((text ? text + ' ' : '') + (M.items.length ? many(M.items.length, 'departure') + (M.items.length === 1 ? ' is' : ' are') + ' new or changed' + (bad ? ', ' + bad + ' of them cannot be applied yet' : '') + (fresh ? ', ' + many(fresh, 'new conflict') : '') + '.' : 'No departure changes.') + (off > 0 ? ' ' + many(off, 'edited departure does', 'edited departures do') + ' not run on the chosen dates.' : '') + (dropped ? ' ' + many(dropped, 'approval was', 'approvals were') + ' removed because the changes are different now.' : ''));
    show(focus);
  }
  const approvedItems = () => M.items.filter((i) => !i.blocked && M.approved.get(i.id) === UpdateCore.stamp(i));
  // The conflicts of the file as it would be saved: only with the approved departures.
  function judge() {
    const ids = new Set(approvedItems().map((i) => i.studio));
    M.final = ids.size ? survey(Core.only(edit(), ids)).filter((c) => c.fresh) : [];
    M.risk = M.tab === 'blocks' ? [] : M.final.filter((c) => c.type !== 'gap');
    const key = JSON.stringify(M.risk.map((c) => [c.key, c.time, c.days]));
    if (M.ackKey !== key) { M.ackKey = key; M.ack = false; }
  }

  /* ---------- flow ---------- */
  const clear = () => ({ groups: [], at: -1, hist: null, blkData: null, blkDraw: null, approved: new Map(), items: [], done: null, picked: new Set(), day: null, sel: { id: '', row: 0 }, scale: null, window: { from: null, to: null } });
  const plainScope = (range) => ({ kind: 'all', day: null, from: range ? iso(range[0]) : '', to: range ? iso(range[1]) : '', week: Array(7).fill(true) });
  function start(tab = 'timetable') {
    M = { feed: null, busy: false, error: '', line: -1, tab, ...clear(), scope: plainScope(), reach: 'stop', overlay: true, compare: 'proposed', opened: new Set(['conflicts']), ack: false,
      check: { row: 0, target: null, tolerance: 120, closest: 120 }, form: { by: '5', first: '', last: '', every: '15', other: '20', profile: false, like: '', row: '', dwell: '1', force: false, bands: [{ from: '07:00', to: '09:00', pct: '100' }, { from: '15:00', to: '18:00', pct: '100' }], rest: '100', since: '', until: '' } };
    show('top');
  }
  const leaveText = 'Discard the changes to this timetable?';
  function leave() { if (edited() && !confirm(leaveText)) return; client.stop('stopped'); M = null; if (current) render(); else draw(); }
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
    if (!file || !M || M.busy || (edited() && !confirm(leaveText))) return;
    Object.assign(M, { feed: null, line: -1, ...clear(), scope: plainScope() });
    statusText('Reading ' + file.name + '…');
    work(async (mine) => {
      client.stop('stopped');
      const feed = await client.ask({ action: 'open', file, name: file.name });
      if (M !== mine) return;
      M.feed = { ...feed, name: file.name, size: file.size };
      M.scope = plainScope(feed.range);
      statusText('Choose a line of ' + file.name + '.');
    }, 'The feed was not loaded.');
  }
  function chooseLine(i) {
    if (edited() && !confirm(leaveText)) { show(); return; }
    Object.assign(M, { line: i, ...clear(), scope: plainScope(M.feed.range) });
    if (i < 0) { show(); return; }
    work(async (mine) => {
      const got = await client.ask({ action: 'load', routes: [i] });
      if (M !== mine) return;
      M.data = { ...got, days: new Map(got.days.map(([id, l]) => [id, new Set(l)])), weekly: new Set(got.weekly) };
      M.groups = Core.groups(got.trips).filter((g) => g.trips.some((t) => (M.data.days.get(t.service) || []).size));
      if (!M.groups.length) throw Error('This line has no trips that run on a date and have times at two or more stops.');
      choose(0);
    }, 'The line was not loaded.');
  }
  function choose(i) {
    Object.assign(M, { at: i, approved: new Map(), picked: new Set(), scale: null, sel: { id: '', row: 0 } });
    const g = group(), count = new Map();
    for (const t of g.trips) for (const d of M.data.days.get(t.service) || []) count.set(d, (count.get(d) || 0) + 1);
    // The first of the days with the most departures.
    if (!count.has(M.day)) M.day = [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    M.check = { ...M.check, row: Core.reference(g) }; M.form.like = ''; M.form.row = '';
    update();
  }
  function write() {
    const items = approvedItems();
    if (!items.length || (M.risk.length && !M.ack)) return;
    statusText('Writing the updated feed…');
    work(async (mine) => {
      const plan = UpdateCore.plan(items, { days: M.data.days, weekly: M.data.weekly, mates: M.data.mates }), result = await client.ask({ action: 'write', plan, approved: items });
      if (M !== mine) return;
      const isBlocks = M.tab === 'blocks' || M.tab === 'duties' || M.tab === 'transfers';
      const blkSum = M.blkData ? BlocksCore.summary(M.blkData.dayInfo, M.blkData.survey, M.blkData.bCfg, M.blkData.bCfg.deadheads, M.feed.stops) : null;
      M.done = {
        ...result,
        items,
        name: M.feed.name.replace(/\.zip$/i, '') + (isBlocks ? '-blocks.zip' : '-timetable.zip'),
        summary: Core.summary(Core.only(edit(), new Set(items.map((i) => i.studio))), group(), M.final, M.check, M.feed.stops),
        blocksSummary: isBlocks || Object.keys(edit().blocks || {}).length ? blkSum : null,
      };
      saveAs(result.blob, M.done.name);
      if (isBlocks) history().saved = edit();
      else {
        // Only the current direction was written; preserve dirtiness of edits in other directions.
        const s = history(), g = group(), cur = s.list[s.now], prev = s.saved;
        s.saved = {
          trips: { ...Object.fromEntries(Object.entries(prev.trips).filter(([id]) => !g.byId.has(id))), ...Object.fromEntries(Object.entries(cur.trips).filter(([id]) => g.byId.has(id))) },
          blocks: { ...Object.fromEntries(Object.entries(prev.blocks || {}).filter(([id]) => !g.byId.has(id))), ...Object.fromEntries(Object.entries(cur.blocks || {}).filter(([id]) => g.byId.has(id))) },
          made: [...prev.made.filter((m) => !g.byId.has(m.like)), ...cur.made.filter((m) => g.byId.has(m.like))],
          count: cur.count,
        };
      }
      statusText('Saved ' + M.done.name + '. The original file was not changed.');
    }, 'The feed was not updated.');
  }
  function report() {
    const d = M.done, days = UpdateCore.sorted(new Set(M.items.flatMap((i) => i.days))), log = UpdateCore.report({ feed: { name: M.feed.name, bytes: M.feed.size }, timetable: null, updated: d.name, result: { items: M.items, outside: [], scope: days }, items: d.items, done: d, routes: M.feed.routes, stops: M.feed.stops, studio: d.summary, ...(d.blocksSummary ? { blocks: d.blocksSummary } : {}) });
    saveAs(new Blob([JSON.stringify(log, null, 2)], { type: 'application/json' }), d.name.replace(/\.zip$/, '-report.json'));
  }

  /* ---------- one time ---------- */
  const reaches = { stop: 'Only this stop', later: 'This stop and all later stops', trip: 'The whole departure' };
  const place = () => { const v = M.runs.find((x) => x.id === M.sel.id), k = v ? v.rows.indexOf(M.sel.row) : -1; return { v, k, served: k >= 0 && Core.at(v, k) !== null }; };
  const label = (v) => (v.made ? 'new departure ' : 'trip ' + v.id + ' ') + hm(Core.begin(v));
  function setTime(part, time, focus, mark) {
    const { v, k, served } = place();
    if (!served) return;
    change(Core.setTime(edit(), group(), v.id, k, part, time, M.reach), name(v.trip.stops[k]) + ', ' + label(v) + ': ' + (part === 'arr' ? 'arrival ' : '') + hm(Math.max(0, time)) + (M.reach === 'stop' ? '.' : M.reach === 'later' ? ', with all later stops.' : ', with the whole departure.'), focus, mark);
  }
  function type(input, part, focus) {
    const { v, k } = place(), old = part === 'arr' ? v.arr[k] ?? v.dep[k] : part === 'dep' ? v.dep[k] ?? v.arr[k] : Core.at(v, k), time = Core.read(input.value);
    if (time === null) { refuse(input, 'Write the time as HH:MM or HH:MM:SS, for example 07:05, or 24:10 after midnight.'); return false; }
    const meant = Core.slip(old, time);
    if (meant !== null) { refuse(input, 'Times after midnight belong to the day on which the service started. Write ' + hm(meant) + ' instead of ' + input.value.trim() + '.'); return false; }
    setTime(part, time, focus);
    return true;
  }
  const nudge = (by, focus) => { const { v, k, served } = place(); if (served) setTime('stop', Core.at(v, k) + by, focus, 'nudge ' + v.id + ' ' + k + ' ' + M.reach); };
  // Shows another cell in all three places without building the whole page again.
  function select(id, row, focus) {
    M.sel = { id, row };
    const old = document.getElementById('studio-matrix');
    for (const n of old.querySelectorAll('[tabindex="0"]')) n.tabIndex = -1;
    for (const n of old.querySelectorAll('.on')) n.classList.remove('on');
    for (const n of old.querySelectorAll('[data-id="' + CSS.escape(id) + '"]')) n.classList.add('on');
    const cell = find('cell ' + id + ' ' + row);
    if (cell) { cell.tabIndex = 0; reveal(cell); }
    document.getElementById('studio-one').replaceWith(one());
    drawDiagram(); follow();
    const n = focus && find(focus);
    if (n) n.focus({ preventScroll: true });
  }
  // Scrolls only the box of the table, below its fixed head and beside its fixed first column.
  function reveal(cell) {
    const box = document.getElementById('studio-table'), a = box.getBoundingClientRect(), b = cell.getBoundingClientRect(), corner = box.querySelector('tbody th').getBoundingClientRect(), top = box.querySelector('thead').getBoundingClientRect().height;
    if (b.left < a.left + corner.width) box.scrollLeft -= a.left + corner.width - b.left + 4; else if (b.right > a.right) box.scrollLeft += b.right - a.right + 14;
    if (cell.dataset.r === '-1') return;
    if (b.top < a.top + top) box.scrollTop -= a.top + top - b.top + 4; else if (b.bottom > a.bottom) box.scrollTop += b.bottom - a.bottom + 14;
  }
  function follow() {
    const box = document.getElementById('studio-plot'), p = M.draw && M.draw.points.find((x) => x.id === M.sel.id && x.row === M.sel.row);
    if (box && p && (p.x < box.scrollLeft + 24 || p.x > box.scrollLeft + box.clientWidth - 24)) box.scrollLeft = p.x - box.clientWidth / 2;
  }
  function one() {
    const { v, k, served } = place();
    if (!v) return h('section', { id: 'studio-one' });
    const head = M.sel.row < 0, stop = M.feed.stops[group().stops[head ? 0 : M.sel.row]], a = served ? v.arr[k] : null, d = served ? v.dep[k] : null, at = served ? Core.at(v, k) : null, last = k === v.arr.length - 1, was = !v.made && served ? [v.trip.arr[k], v.trip.dep[k]].filter((x) => x !== null).map(hm) : [];
    const field = (part, text, value) => h('label', null, text, h('input', { type: 'text', inputmode: 'numeric', value: value === null ? '' : hm(value), 'data-key': 'one ' + part, autocomplete: 'off', onchange: (e) => type(e.target, part, 'one ' + part) }));
    const move = (by, text) => btn(text, () => nudge(by, 'nudge ' + by), { 'data-key': 'nudge ' + by, 'aria-label': Math.abs(by / 60) + ' min ' + (by < 0 ? 'earlier' : 'later') });
    return h('section', { id: 'studio-one', class: 'studio-one', 'aria-labelledby': 'studio-one-title' },
      h('h4', { id: 'studio-one-title' }, (head ? 'Selected: ' : stop.name + ' [' + stop.id + '] · ') + label(v)),
      h('p', null, (v.made ? 'Copy of trip ' + v.trip.id : 'Service ' + v.trip.service) + (v.trip.headsign ? ' · towards ' + v.trip.headsign : '') + ' · journey ' + len(Core.journey(v)) + ' min' + (v.pct !== 100 ? ' (' + v.pct + '% of the travel time)' : '')),
      head ? h('p', { class: 'update-hint' }, 'Select a time in the table or in the diagram to change it.') : k < 0 ? h('p', null, 'This departure does not stop here.') : !served ? h('p', null, 'The feed has no time here, so nothing is changed.') : [
        h('div', { class: 'studio-times' }, k > 0 && field('arr', 'Arrival', a), !last && field('dep', 'Departure', d), h('div', { class: 'pdf-actions', role: 'group', 'aria-label': 'Move this time' }, move(-300, '−5'), move(-60, '−1'), move(60, '+1'), move(300, '+5'))),
        h('p', { class: 'update-hint' }, [v.made ? 'Not in the feed yet' : 'In the feed: ' + [...new Set(was)].join(' / '), a !== null && d !== null && a !== d ? 'stays ' + len(Math.abs(d - a)) + ' min' : '', at >= Core.DAY ? hm(at) + ' is ' + hm(at - Core.DAY) + ' on the next calendar day' : '', !v.made && v.trip.tp[k] === '1' ? 'timing point' : ''].filter(Boolean).join(' · ') + '.')],
      h('div', { class: 'pdf-actions' }, v.made ? btn('Take this new departure out', () => { M.picked.delete(v.id); change(Core.discard(edit(), [v.id]), 'New departure ' + hm(Core.begin(v)) + ' taken out.', 'undo'); }, { 'data-key': 'discard' }) : v.changed && btn('Back to the times of the feed', () => change(Core.reset(edit(), [v.id]), 'Trip ' + v.id + ' has the times of the feed again.', 'cell ' + v.id + ' ' + M.sel.row), { 'data-key': 'reset one' })));
  }

  /* ---------- table ---------- */
  function openCell(cell, text) {
    const { v, k, served } = place(), key = cell.dataset.key;
    if (!served) { statusText(k < 0 ? 'This departure does not stop here.' : 'The feed has no time here, so nothing is changed.'); return; }
    const old = Core.at(v, k), input = h('input', { type: 'text', inputmode: 'numeric', class: 'studio-type', value: text ?? hm(old), 'aria-label': 'New time at ' + name(v.trip.stops[k]), autocomplete: 'off' });
    let done = false;
    input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') { e.preventDefault(); done = true; show(key); return; }
      if (e.key !== 'Enter' && e.key !== 'Tab') return;
      e.preventDefault();
      // Enter goes on to the next stop of this departure, so a column can be typed from top to bottom.
      const rows = v.rows.filter((r, i) => Core.at(v, i) !== null), next = e.key === 'Enter' ? rows[rows.indexOf(M.sel.row) + (e.shiftKey ? -1 : 1)] ?? M.sel.row : M.sel.row;
      done = true;
      if (Core.read(input.value) === old) show(); else if (!type(input, 'stop')) { done = false; return; }
      if (M.runs.some((x) => x.id === v.id)) select(v.id, next, 'cell ' + v.id + ' ' + next);
    });
    input.addEventListener('blur', () => {
      if (done) return;
      done = true;
      const time = Core.read(input.value);
      if (time !== null && time !== old && Core.slip(old, time) === null) { type(input, 'stop'); return; }
      if (time !== old) statusText('“' + input.value + '” was not used, because it is not a time that fits here. Nothing changed.');
      show();
    });
    cell.replaceChildren(input); input.focus();
    if (text === undefined) input.select();
  }
  function tableKeys(e) {
    const cell = e.target.closest('[data-id]');
    if (!cell || e.target.matches('.studio-type') || e.altKey) return;
    const ids = M.runs.map((v) => v.id), rows = group().stops.length, { id, row } = M.sel, i = ids.indexOf(id), go = (n, r) => { e.preventDefault(); const to = ids[Math.max(0, Math.min(ids.length - 1, n))], line = Math.max(-1, Math.min(rows - 1, r)); select(to, line, 'cell ' + to + ' ' + line); };
    if (e.ctrlKey || e.metaKey) { if (e.key === 'Home') go(0, -1); else if (e.key === 'End') go(ids.length, rows); return; }
    if (e.key === 'ArrowLeft') go(i - 1, row); else if (e.key === 'ArrowRight') go(i + 1, row); else if (e.key === 'ArrowUp') go(i, row - 1); else if (e.key === 'ArrowDown') go(i, row + 1); else if (e.key === 'Home') go(0, row); else if (e.key === 'End') go(ids.length, row);
    else if (e.key === ' ') { e.preventDefault(); pick(id, !M.picked.has(id)); } else if (row < 0) return;
    else if (e.key === 'Enter' || e.key === 'F2') { e.preventDefault(); openCell(cell); } else if (/^\d$/.test(e.key)) { e.preventDefault(); openCell(cell, e.key); } else if (e.key === '+' || e.key === '-') { e.preventDefault(); nudge(e.key === '+' ? 60 : -60, 'cell ' + id + ' ' + row); }
  }
  function tableClick(e) {
    const cell = e.target.closest('[data-id]');
    if (!cell || e.target.matches('input')) return;
    const id = cell.dataset.id, row = +cell.dataset.r, again = M.sel.id === id && M.sel.row === row;
    if (again && row >= 0) { openCell(cell); return; }
    select(id, row, 'cell ' + id + ' ' + row);
  }
  function pick(id, on) { if (on) M.picked.add(id); else M.picked.delete(id); statusText(many(M.picked.size, 'departure') + ' selected.'); show('cell ' + id + ' ' + M.sel.row); }
  function matrix() {
    return h('div', { id: 'studio-table', class: 'pdf-scroll studio-table', onkeydown: tableKeys, onclick: tableClick }, View.table({ h, runs: M.runs, group: group(), stops: M.feed.stops, sel: M.sel, picked: M.picked, bad: M.bad, clash: M.clash, gaps: M.gaps, row: M.check.row, pick: (id, on) => { M.sel = { id, row: -1 }; pick(id, on); } }));
  }

  /* ---------- diagram ---------- */
  const wide = () => Math.max(260, app.clientWidth - (innerWidth > 820 ? 48 : 32));
  function drawDiagram() {
    const box = document.getElementById('studio-diagram'), old = document.getElementById('studio-plot'), left = old ? old.scrollLeft : 0;
    M.draw = null;
    if (!box) return;
    const m = { runs: M.runs, group: group(), stops: M.feed.stops, sel: M.sel, bad: M.bad, clash: M.clash, overlay: M.overlay, width: wide(), scale: M.scale, narrow: innerWidth <= 820 }, { names, plot } = View.diagram(m);
    M.draw = m;
    box.replaceChildren(names, h('div', { id: 'studio-plot', class: 'studio-scroll' }, plot));
    document.getElementById('studio-plot').scrollLeft = left;
    plot.addEventListener('pointerdown', down);
    plot.addEventListener('touchstart', (e) => { if (e.target.closest('.grip')) e.preventDefault(); }, { passive: false }); // Moves the point, not the page.
    plot.addEventListener('pointermove', (e) => { if (drag) return; const p = near(e), v = p && M.runs.find((x) => x.id === p.id); plot.classList.toggle('near', Boolean(p)); View.readout(m, plot, p, p ? name(group().stops[p.row]) + ' ' + hm(Core.at(v, p.k)) + ' · ' + label(v) : ''); });
    plot.addEventListener('pointerleave', () => { if (!drag) View.readout(m, plot, null); });
    plot.addEventListener('keydown', gripKeys);
  }
  const near = (e) => { const r = document.querySelector('.studio-plot').getBoundingClientRect(); return View.nearest(M.draw, e.clientX - r.left, e.clientY - r.top, e.pointerType === 'touch' ? 22 : undefined); };
  // A finger scrolls the diagram, unless it starts on a point of the selected departure. A tap selects.
  function down(e) {
    if (e.button || drag) return;
    const grip = e.target.closest('.grip'), touch = e.pointerType === 'touch', p = grip ? M.draw.points.find((x) => x.id === M.sel.id && x.k === +grip.dataset.k) : near(e);
    if (!p) return;
    const x = e.clientX, y = e.clientY;
    if (touch && !grip) {
      const off = () => { window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', off); }, up = (u) => { off(); if (Math.hypot(u.clientX - x, u.clientY - y) < 10) select(p.id, p.row, 'grip ' + p.k); };
      window.addEventListener('pointerup', up); window.addEventListener('pointercancel', off);
      return;
    }
    e.preventDefault();
    if (M.sel.id !== p.id || M.sel.row !== p.row) select(p.id, p.row, 'grip ' + p.k); else { const n = find('grip ' + p.k); if (n) n.focus({ preventScroll: true }); }
    drag = { pointer: e.pointerId, x, p, old: Core.at(now(p.id), p.k), time: null, moved: false, left: document.getElementById('studio-plot').scrollLeft };
    // The points are drawn again while they move. Without this, a finger would lose its point after the first step.
    document.getElementById('studio-plot').setPointerCapture(e.pointerId);
    for (const [type, use] of listeners) window.addEventListener(type, use, type === 'keydown');
  }
  function preview(e) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const by = e.clientX - drag.x + document.getElementById('studio-plot').scrollLeft - drag.left;
    if (!drag.moved && Math.abs(by) < 3) return;
    drag.moved = true;
    // Whole minutes; with Shift, steps of five minutes.
    const unit = e.shiftKey ? 300 : 60, time = Math.max(0, drag.old + Math.round(by / M.draw.scale * 60 / unit) * unit);
    if (time === drag.time) return;
    drag.time = time;
    paint(Core.setTime(edit(), group(), drag.p.id, drag.p.k, 'stop', time, M.reach), drag.p, time);
  }
  // The table and the diagram show the same time while a point is dragged. Nothing is stored before the point is let go.
  function paint(e, p, time) {
    const v = Core.get(e, group(), p.id), bad = Core.check(v, M.feed.stops, M.feed.routes[M.line].type).cells, m = { ...M.draw, bad: new Map([[p.id, bad]]) }, plot = document.querySelector('.studio-plot');
    plot.querySelector('.run.on').replaceWith(View.trip(m, v, true));
    View.readout(m, plot, { x: m.x(time), y: m.y[p.row] }, hm(time) + ' (' + View.minutes(time - drag.old) + ')');
    for (const n of document.querySelectorAll('#studio-matrix tbody [data-id="' + CSS.escape(p.id) + '"]')) {
      const row = +n.dataset.r, k = v.rows.indexOf(row), wrong = bad.has(k), clash = M.clash.has(p.id + '|' + row);
      n.replaceChildren(...[View.cell(h, v, k, wrong, clash)].flat(9).filter(Boolean)); n.className = [View.state(v, k), 'on', (wrong || clash) && 'odd'].filter(Boolean).join(' ');
    }
  }
  function stopDrag() { drag = null; for (const [type, use] of listeners) window.removeEventListener(type, use, type === 'keydown'); }
  function drop(e) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const { p, time, old, moved } = drag;
    stopDrag();
    if (moved && time !== null && time !== old) setTime('stop', time, 'grip ' + p.k); else if (moved) show('grip ' + p.k);
  }
  function cancel(e) {
    if (!drag || (e.type === 'keydown' ? e.key !== 'Escape' : e.pointerId !== drag.pointer)) return;
    const { p } = drag;
    if (e.type === 'keydown') { e.preventDefault(); e.stopPropagation(); }
    stopDrag(); show('grip ' + p.k); statusText('Moving was cancelled. Nothing changed.');
  }
  const listeners = [['pointermove', preview], ['pointerup', drop], ['pointercancel', cancel], ['keydown', cancel]];
  function gripKeys(e) {
    if (!e.target.closest('.grip') || drag || e.ctrlKey || e.metaKey || e.altKey) return;
    const { v, k } = place(), served = (x) => x.rows.map((_, i) => i).filter((i) => Core.at(x, i) !== null), mine = served(v), i = mine.indexOf(k), stop = (n) => { const to = mine[Math.max(0, Math.min(mine.length - 1, n))]; select(v.id, v.rows[to], 'grip ' + to); };
    const other = (by) => { const x = M.runs[M.runs.findIndex((r) => r.id === v.id) + by]; if (!x) return; const best = served(x).reduce((a, b) => (Math.abs(x.rows[b] - M.sel.row) < Math.abs(x.rows[a] - M.sel.row) ? b : a)); select(x.id, x.rows[best], 'grip ' + best); };
    const act = { ArrowLeft: () => nudge(e.shiftKey ? -300 : -60, 'grip ' + k), ArrowRight: () => nudge(e.shiftKey ? 300 : 60, 'grip ' + k), ArrowUp: () => stop(i - 1), ArrowDown: () => stop(i + 1), Home: () => stop(0), End: () => stop(mine.length - 1), PageUp: () => other(-1), PageDown: () => other(1), Enter: () => { const n = find('one dep') || find('one arr'); n.focus(); n.select(); } }[e.key];
    if (act) { e.preventDefault(); act(); }
  }
  function zoom(by) {
    const box = document.getElementById('studio-plot'), middle = M.draw.time(box.scrollLeft + box.clientWidth / 2);
    M.scale = by && Math.max(M.draw.fit, M.draw.scale * by);
    drawDiagram();
    const next = document.getElementById('studio-plot');
    next.scrollLeft = M.draw.x(middle) - next.clientWidth / 2;
    M.scale = by && M.draw.scale;
  }
  function diagram() {
    const tool = (sign, text, onclick) => btn(sign, onclick, { 'data-key': 'zoom ' + text, 'aria-label': text, title: text }), move = (by) => { const box = document.getElementById('studio-plot'); box.scrollLeft += by * box.clientWidth * 0.7; };
    const key = [[M.runs.some((v) => !v.changed), 'same', 'In the feed, unchanged'], [M.runs.some((v) => v.changed && !v.made), 'changed', 'Changed departure'], [M.overlay && M.runs.some((v) => v.changed && !v.made), 'was', 'Its times in the feed; the area between shows the difference'], [M.runs.some((v) => v.made), 'new', 'New departure'], [M.clash.size || M.bad.size, 'clash', 'Conflict or time that is not possible']];
    return h('section', { 'aria-labelledby': 'studio-diagram-title' }, h('h3', { id: 'studio-diagram-title' }, 'Time–distance diagram'),
      h('div', { class: 'pdf-actions route-tools' }, tool('+', 'Zoom in', () => zoom(1.7)), tool('−', 'Zoom out', () => zoom(1 / 1.7)), btn('Whole period', () => zoom(0), { 'data-key': 'zoom whole' }), tool('←', 'Earlier', () => move(-1)), tool('→', 'Later', () => move(1)),
        h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: M.overlay, 'data-key': 'overlay', onchange: (e) => { M.overlay = e.target.checked; show(); } }), 'Show the times of the feed below changed ones')),
      h('div', { id: 'studio-diagram', class: 'studio-diagram' }), h('ul', { class: 'update-key', id: 'studio-legend', 'aria-label': 'Legend' }, key.filter(([on]) => on).map(([, k, text]) => h('li', null, View.swatch(k), text))),
      h('p', { class: 'update-hint', id: 'studio-diagram-help' }, 'Drag a point to the left or right, or select it and use the arrow keys: ← → one minute, with Shift five, ↑ ↓ another stop, Page Up and Page Down another departure. Escape cancels a drag. On a touch screen, tap a departure first. A line without a point at a stop does not stop there. A level part shows the time at a stop.'));
  }

  /* ---------- steps for several departures ---------- */
  const fold = (id, text, ...kids) => h('details', { 'data-group': id, open: M.opened.has(id), ontoggle: (e) => { if (!M || e.target.open === M.opened.has(id)) return; if (e.target.open) M.opened.add(id); else M.opened.delete(id); show(); } }, h('summary', { 'data-key': 'fold ' + id }, text), M.opened.has(id) && kids.map((k) => k()));
  const field = (key, props, then) => h('input', { type: 'text', 'data-key': 'form ' + key, value: M.form[key], autocomplete: 'off', inputmode: 'numeric', oninput: (e) => { M.form[key] = e.target.value; e.target.removeAttribute('aria-invalid'); if (then) then(); }, ...props });
  const picked = () => M.runs.filter((v) => M.picked.has(v.id)).map((v) => v.id);
  const kept = (l) => (l.length ? ' ' + many(l.length, 'departure') + ' with typed or dragged times ' + (l.length === 1 ? 'was' : 'were') + ' left alone.' : '');
  function bulk() {
    const ids = picked(), none = !ids.length, by = () => { const t = length(M.form.by); if (!t) refuse(find('form by'), 'Write how far to move as minutes or minutes:seconds, for example 5 or 2:30.'); return t; };
    const shift = (sign) => { const t = by(); if (t) change(Core.shift(edit(), group(), ids, sign * t), many(ids.length, 'departure') + ' moved ' + len(t) + ' min ' + (sign < 0 ? 'earlier.' : 'later.'), 'shift ' + sign); };
    const copy = () => {
      const t = by(), made = [];
      if (!t) return;
      let e = edit(), skipped = 0;
      for (const id of ids) { const got = Core.copies(e, group(), id, [Core.begin(now(id)) + t], world()); e = got.edit; made.push(...got.made); skipped += got.skipped.length; }
      if (made.length) M.picked = new Set(made);
      change(e, many(made.length, 'copy', 'copies') + ' added, ' + len(t) + ' min later' + (made.length ? ', and selected.' : '.') + (skipped ? ' ' + skipped + ' left out, because a departure is already there.' : ''), 'copy');
    };
    const between = () => { const a = Core.read(M.form.since), b = Core.read(M.form.until); if (a === null || b === null || b < a) { refuse(find(a === null ? 'form since' : 'form until'), 'Write both times as HH:MM, the first one before the last one.'); return; } M.picked = new Set(M.runs.filter((v) => Core.begin(v) >= a && Core.begin(v) <= b).map((v) => v.id)); statusText(many(M.picked.size, 'departure') + ' selected.'); show('between'); };
    return [h('div', { class: 'pdf-actions' }, btn('Select all shown', () => { M.picked = new Set(M.runs.map((v) => v.id)); statusText(many(M.picked.size, 'departure') + ' selected.'); show(); }, { 'data-key': 'pick all' }), btn('Select none', () => { M.picked.clear(); show('pick all'); }, { 'data-key': 'pick none', disabled: none })),
      h('div', { class: 'studio-row' }, h('label', null, 'First stop from', field('since', { placeholder: '06:00' })), h('label', null, 'to', field('until', { placeholder: '09:00' })), btn('Select these', between, { 'data-key': 'between' })),
      none && h('p', { class: 'update-hint' }, 'No departure is selected yet. You can also use the boxes in the first row of the table.'),
      h('div', { class: 'studio-row' }, h('label', null, 'Minutes', field('by')), btn('Move earlier', () => shift(-1), { 'data-key': 'shift -1', disabled: none }), btn('Move later', () => shift(1), { 'data-key': 'shift 1', disabled: none }), btn('Copy this much later', copy, { 'data-key': 'copy', disabled: none })),
      h('div', { class: 'pdf-actions' }, btn('Back to the times of the feed', () => change(Core.reset(edit(), ids), 'The selected departures have the times of the feed again.', 'pick all'), { 'data-key': 'reset picked', disabled: !ids.some((id) => edit().trips[id]) }), btn('Take new departures out', () => change(Core.discard(edit(), ids), 'The selected new departures were taken out.', 'pick all'), { 'data-key': 'discard picked', disabled: !ids.some((id) => edit().made.some((m) => m.id === id)) }))];
  }
  // Reads the journey time periods. Returns the plan, or says what is wrong and returns null.
  function bands(quietly) {
    const out = [], stop = (key, text) => { if (!quietly) { if (!find(key)) { M.opened.add('rules'); show(); } refuse(find(key), text); } return null; }, percent = (x) => { const n = Number(x.replace(',', '.')); return x.trim() && n >= Core.PERCENT[0] && n <= Core.PERCENT[1] ? n : null; }, wrong = 'Write a journey time from ' + Core.PERCENT.join(' to ') + ' percent.';
    for (const [i, b] of M.form.bands.entries()) {
      const from = Core.read(b.from), to = Core.read(b.to), pct = percent(b.pct);
      if (from === null || to === null || to <= from) return stop('band ' + i + ' from', 'Write a period as HH:MM to HH:MM. After midnight, go on with 24:00, 25:00.');
      if (pct === null) return stop('band ' + i + ' pct', wrong);
      if (out.some((x) => from < x.to && x.from < to)) return stop('band ' + i + ' from', 'Two periods overlap. A departure can only have one journey time.');
      out.push({ from, to, pct });
    }
    const other = percent(M.form.rest);
    return other === null ? stop('form rest', wrong) : { bands: out, other };
  }
  function rules() {
    const ids = picked(), f = M.form, v = M.runs.find((x) => x.id === M.sel.id), long = v ? Core.journey(v.made ? v.base : v.trip) : 0;
    const box = (i, key, text) => h('td', null, h('input', { type: 'text', inputmode: 'numeric', value: f.bands[i][key], 'aria-label': text + ', period ' + (i + 1), 'data-key': 'band ' + i + ' ' + key, autocomplete: 'off', oninput: (e) => { f.bands[i][key] = e.target.value; e.target.removeAttribute('aria-invalid'); } }));
    const use = () => { const plan = bands(); if (!plan) return; const got = Core.profile(edit(), group(), ids, plan, f.force); change(got.edit, 'Journey times set for ' + many(ids.length - got.skipped.length, 'departure') + '.' + kept(got.skipped), 'use profile'); };
    const stay = () => {
      const s = length(f.dwell);
      if (s === null || s > Core.DWELL) { refuse(find('form dwell'), 'Write the time at the stop as minutes or minutes:seconds, up to 60, for example 1 or 0:30.'); return; }
      const got = Core.dwell(edit(), group(), ids, f.row === '' ? null : +f.row, s, f.force), none = got.none.filter((id) => !got.skipped.includes(id));
      change(got.edit, 'Time at the stop set for ' + many(ids.length - got.skipped.length - none.length, 'departure') + '.' + (none.length ? ' ' + many(none.length, 'departure does', 'departures do') + ' not stop there on the way.' : '') + kept(got.skipped), 'use dwell');
    };
    return [h('p', null, many(ids.length, 'departure') + ' selected. Both rules start from the times of the feed, so using them again does not add up. The first time stays, and later stops move.'),
      h('h4', null, 'Journey time by time of day'), h('div', { class: 'pdf-scroll' }, h('table', { id: 'studio-bands' }, h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Starts from'), h('th', { scope: 'col' }, 'before'), h('th', { scope: 'col' }, 'Travel time %'), h('th', { scope: 'col' }, h('span', { class: 'update-quiet' }, 'Remove')))),
        h('tbody', null, f.bands.map((_, i) => h('tr', null, box(i, 'from', 'From'), box(i, 'to', 'Before'), box(i, 'pct', 'Percent'), h('td', null, btn('✕', () => { f.bands.splice(i, 1); show('add band'); }, { 'data-key': 'drop band ' + i, 'aria-label': 'Remove period ' + (i + 1) })))), h('tr', null, h('th', { scope: 'row', colspan: '2' }, 'All other times'), h('td', null, field('rest', { 'aria-label': 'Percent at all other times' })), h('td'))))),
      h('p', { class: 'update-hint' }, '100% is the travel time of the feed.' + (long ? ' For the selected cell, 100% is ' + len(long) + ' min.' : '') + ' Time at stops is not stretched.'),
      h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: f.force, 'data-key': 'form force', onchange: (e) => { f.force = e.target.checked; } }), 'Also replace times that were typed or dragged'),
      h('div', { class: 'pdf-actions' }, btn('Add a period', () => { f.bands.push({ from: '', to: '', pct: '100' }); show('band ' + (f.bands.length - 1) + ' from'); }, { 'data-key': 'add band', disabled: f.bands.length > 7 }), btn('Use for the selected departures', use, { 'data-key': 'use profile', disabled: !ids.length })),
      h('h4', null, 'Time at a stop (dwell)'), h('div', { class: 'studio-row' }, h('label', null, 'Stop', h('select', { 'data-key': 'form row', onchange: (e) => { f.row = e.target.value; } }, h('option', { value: '', selected: f.row === '' }, 'All stops between the first and the last'), group().stops.map((s, i) => h('option', { value: String(i), selected: f.row === String(i) }, name(s) + ' [' + M.feed.stops[s].id + ']')))), h('label', null, 'Minutes', field('dwell')), btn('Set for the selected departures', stay, { 'data-key': 'use dwell', disabled: !ids.length }))];
  }
  function adder() {
    const f = M.form, usable = M.runs.filter((v) => !v.trip.frequency), like = usable.some((v) => v.id === f.like) ? f.like : usable.some((v) => v.id === M.sel.id) ? M.sel.id : (usable[0] || {}).id, say = h('p', { id: 'studio-plan', role: 'status' });
    // The same calculation shows what would be added and adds it.
    const plan = (quietly) => {
      const from = Core.read(f.first), to = Core.read(f.last), every = length(f.every === 'other' ? f.other : f.every), stop = (key, text) => { if (!quietly) refuse(find(key), text); return null; };
      if (from === null) return stop('form first', 'Write the first departure as HH:MM, for example 06:00.');
      if (to === null || to < from) return stop('form last', 'Write the last departure as HH:MM, not before the first one. After midnight, go on with 24:00, 25:00.');
      if (!every || every < 60) return stop('form other', 'Write the interval as minutes or minutes:seconds, at least one minute.');
      const use = f.profile ? bands(quietly) : null;
      if (f.profile && !use) return null;
      try { return Core.generate(edit(), group(), like, { from, to, every }, { ...world(), plan: use }); } catch (e) { return stop('form last', e.message); }
    };
    const list = (l) => (l.length > 8 ? l.slice(0, 7).join(', ') + ' … ' + l.at(-1) : l.join(', '));
    const tell = () => { const got = like && plan(true), made = got && got.made.map((id) => hm(Core.begin(got.edit.made.find((m) => m.id === id)))); say.textContent = got ? 'Adds ' + many(made.length, 'departure') + (made.length ? ': ' + list(made) : '') + ', each on ' + many(got.days, 'date') + '.' + (got.skipped.length ? ' Leaves out ' + list(got.skipped.map(hm)) + ', because a departure with the same stops is already there.' : '') : 'Fill in the first and the last departure to see what would be added.'; };
    const add = () => { const got = plan(); if (!got) return; if (got.made.length) M.picked = new Set(got.made); change(got.edit, many(got.made.length, 'new departure') + ' added' + (got.made.length ? ' and selected.' : '.') + (got.skipped.length ? ' ' + got.skipped.length + ' left out, because a departure is already there.' : ''), 'generate'); };
    const every = (value, text) => h('label', { class: 'pdf-check' }, h('input', { type: 'radio', name: 'studio-every', checked: f.every === value, 'data-key': 'every ' + value, onchange: () => { f.every = value; tell(); } }), text);
    tell();
    return [h('p', null, 'New departures copy the times that are shown for one departure, with its stops, route shape and headsign, but without its vehicle block. They run on its dates.'),
      h('div', { class: 'studio-row' }, h('label', null, 'Copy the departure', h('select', { 'data-key': 'form like', onchange: (e) => { f.like = e.target.value; show(); } }, usable.map((v) => h('option', { value: v.id, selected: v.id === like }, hm(Core.begin(v)) + ' · ' + (v.made ? 'new' : v.id) + ' · ' + len(Core.journey(v)) + ' min · ' + many(v.rows.length, 'stop'))))), h('label', null, 'First departure', field('first', { placeholder: '06:00' }, tell)), h('label', null, 'Last departure', field('last', { placeholder: '09:00' }, tell))),
      h('fieldset', { class: 'studio-every' }, h('legend', null, 'One departure every'), every('15', '15 min'), every('30', '30 min'), every('60', '60 min'), every('other', 'Other:'), h('label', null, h('span', { class: 'update-quiet' }, 'Other interval in minutes'), field('other', { class: 'studio-short' }, () => { f.every = 'other'; find('every other').checked = true; tell(); })), 'min'),
      h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: f.profile, 'data-key': 'form profile', onchange: (e) => { f.profile = e.target.checked; tell(); } }), 'Use the journey times by time of day (see “Journey time and dwell”)'),
      say, h('div', { class: 'pdf-actions' }, btn('Add these departures', add, { 'data-key': 'generate', disabled: !like }))];
  }

  /* ---------- intervals and conflicts ---------- */
  function intervals() {
    const c = M.check, g = group(), { gaps, left } = M.ways, sizes = gaps.map((x) => x.gap).sort((a, b) => a - b), count = new Map();
    for (const s of sizes) count.set(s, (count.get(s) || 0) + 1);
    const often = [...count].sort((a, b) => b[1] - a[1] || a[0] - b[0]), set = (change, focus) => { M.check = { ...M.check, ...change }; update('', focus); };
    const box = (key, text, empty) => h('label', null, text, h('input', { type: 'text', inputmode: 'numeric', value: c[key] === null ? '' : len(c[key]), placeholder: empty || '', 'data-key': 'check ' + key, autocomplete: 'off', onchange: (e) => { const t = length(e.target.value); if (t === null && !(empty && !e.target.value.trim())) { refuse(e.target, 'Write minutes or minutes:seconds, for example 15 or 7:30.'); return; } set({ [key]: t || (empty ? null : 0) }, 'check ' + key); } }));
    return [h('div', { class: 'studio-row' }, h('label', null, 'Measured at', h('select', { 'data-key': 'check row', onchange: (e) => set({ row: +e.target.value }, 'check row') }, g.stops.map((s, i) => h('option', { value: String(i), selected: c.row === i }, name(s) + ' [' + M.feed.stops[s].id + ']')))), box('target', 'Planned interval (min)', 'none'), box('tolerance', 'Allowed difference (min)'), box('closest', 'Smallest interval (min)')),
      h('p', { id: 'studio-intervals' }, sizes.length ? many(sizes.length, 'interval') + ' on ' + dateText(M.day) + ', from ' + len(sizes[0]) + ' to ' + len(sizes.at(-1)) + ' min. Most often: ' + often.slice(0, 5).map(([s, n]) => len(s) + ' min × ' + n).join(', ') + (often.length > 5 ? ' and ' + many(often.length - 5, 'other length') : '') + '. ' + gaps.filter((x) => x.state !== 'ok').length + ' irregular or too close.' : 'Fewer than two departures stop here on ' + dateText(M.day) + '.', left ? ' ' + many(left, 'departure does', 'departures do') + ' not stop here.' : ''),
      h('p', { class: 'update-hint' }, 'Without a planned interval, an interval is irregular if it differs from both intervals beside it. A change from 15 to 30 minutes is not irregular.')];
  }
  const clashText = (c) => {
    const who = c.ids.map((id) => { const v = now(id); return (v ? label(v) : 'trip ' + id) + (c.before === id ? ' of the day before' : ''); }).join(' and '), at = name(group().stops[c.row]) + ', ' + hm(Math.max(0, c.time));
    return { twin: 'Same stops and times: ' + who + '.', pass: 'One overtakes the other before ' + at + ': ' + who + '.', block: 'The same vehicle (block ' + c.block + ') would be on two trips at once: ' + who + '. The block is removed from the changed trip.', close: 'Only ' + len(c.gap || 0) + ' min apart at ' + at + ': ' + who + '.', gap: 'Irregular interval of ' + len(c.gap || 0) + ' min at ' + at + ': ' + who + '.' }[c.type];
  };
  function clashes(list, id) {
    const day = (c) => (c.days.includes(M.day) ? M.day : c.days.find((d) => M.dayList.includes(d)));
    const go = (c) => { const to = day(c), mine = c.ids.find((x) => c.before !== x && now(x)); if (to !== M.day || !M.runs.some((v) => v.id === mine)) { M.window = { from: null, to: null }; M.scale = null; } M.day = to; M.sel = { id: mine, row: c.row }; update('', 'cell ' + mine + ' ' + c.row); };
    return [h('ul', { class: 'studio-clashes', id }, list.slice(0, 60).map((c, i) => h('li', { 'data-type': c.type }, h('span', { class: 'match-tag ' + (c.fresh ? 'open' : 'yes') }, c.fresh ? 'New' : 'Already in the feed'), ' ', clashText(c), h('small', null, ' ' + dates(c.days) + ' '), day(c) !== undefined && btn('Show', () => go(c), { 'data-key': 'clash ' + id + i, 'aria-label': 'Show conflict ' + (i + 1) })))), list.length > 60 && h('p', null, 'Only the first 60 of ' + list.length + ' are shown.')];
  }
  function conflicts() {
    const hard = M.conflicts.filter((c) => c.type !== 'gap'), gaps = M.conflicts.filter((c) => c.type === 'gap'), fresh = hard.filter((c) => c.fresh), old = hard.filter((c) => !c.fresh), odd = gaps.filter((c) => c.fresh);
    return [fold('conflicts', 'Conflicts on all dates: ' + fresh.length + ' new, ' + old.length + ' already in the feed', () => (fresh.length ? clashes(fresh, 'studio-fresh') : h('p', null, 'The changes cause no new conflict.')), () => old.length > 0 && fold('old', 'Already in the feed: ' + old.length, () => clashes(old, 'studio-old')), () => h('p', { class: 'update-hint' }, 'Checked for each service day of this line and direction: the same departure twice, overtaking, departures that are too close at the measured stop, and the same vehicle on two trips. Trips of the day before that run after midnight are included.')),
      fold('odd', 'Irregular intervals: ' + odd.length + ' new or different, ' + (gaps.length - odd.length) + ' already in the feed', () => (odd.length ? clashes(odd, 'studio-odd') : h('p', null, 'No new irregular interval.')))];
  }

  /* ---------- approval ---------- */
  function difference(it) {
    const from = it.trip ? hm(Core.begin(it.trip)) : null, to = hm(Core.begin(it.next)), a = it.trip && Core.journey(it.trip), b = Core.journey(it.next), n = it.trip ? it.next.arr.filter((t, k) => t !== it.trip.arr[k] || it.next.dep[k] !== it.trip.dep[k]).length : 0;
    return { title: (from === null ? to + ' · new' : from === to ? from : from + ' → ' + to) + ' · ' + (it.trip ? 'trip ' + it.trip.id : 'copy of trip ' + it.like.id), text: (it.trip ? many(n, 'stop') + ' with new times · journey ' + (a === b ? len(b) : len(a) + ' → ' + len(b)) : 'journey ' + len(b)) + ' min' };
  }
  function card(it) {
    const ok = M.approved.has(it.id), d = difference(it);
    return h('li', { class: 'match-card', 'data-trip': it.studio, 'data-kind': it.kind }, h('div', { class: 'match-head' }, h('b', null, d.title), h('span', { class: 'match-tag ' + (ok ? 'yes' : 'open') }, it.blocked ? 'Cannot be applied' : ok ? 'Approved' : 'Not approved')),
      h('p', null, d.text), h('p', null, dates(it.days) + ' · service ' + (it.trip || it.like).service), it.notes.length > 0 && h('p', { class: 'match-note' }, it.notes.join(' ')), it.blocked && h('p', { class: 'match-note' }, h('b', null, 'Cannot be applied. '), it.blocked),
      !it.blocked && h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: ok, 'data-key': 'approve ' + it.id, onchange: (x) => { if (x.target.checked) M.approved.set(it.id, UpdateCore.stamp(it)); else M.approved.delete(it.id); M.done = null; judge(); show(); } }), 'Approve this ' + (it.trip ? 'change' : 'new departure') + ' on ' + many(it.days.length, 'date')));
  }
  function approval() {
    const free = M.items.filter((i) => !i.blocked), bad = M.items.filter((i) => i.blocked), ok = approvedItems(), reasons = [...new Set(bad.map((i) => i.blocked))], use = (it) => (M.compare === 'approved' ? M.approved.has(it.id) : !it.blocked);
    if (!M.items.length) return h('div', { class: 'pdf-box' }, h('p', null, 'Nothing is changed yet. Change a time in the table or in the diagram, or add departures.'));
    const view = (value, text) => h('label', { class: 'pdf-check' }, h('input', { type: 'radio', name: 'studio-compare', checked: M.compare === value, 'data-key': 'compare ' + value, onchange: () => { M.compare = value; show(); } }), text), head = (it, on) => [hm(on ? Core.begin(it.next) : Core.begin(it.trip)), (it.trip ? 'Changed' : 'New') + (it.blocked ? ' · cannot be applied' : M.approved.has(it.id) ? ' · approved' : ' · not approved'), (it.trip ? it.trip.id : 'copy of ' + it.like.id) + ' · ' + many(it.days.length, 'date')];
    const count = (l) => [['changed', 'changed'], ['added', 'new']].map(([k, w]) => [l.filter((i) => i.kind === k).length, w]).filter(([n]) => n).map(([n, w]) => n + ' ' + w).join(', ');
    return h('section', { 'aria-labelledby': 'studio-approve-title' }, h('h3', { id: 'studio-approve-title' }, 'Check and approve'),
      reasons.length > 0 && h('div', { class: 'pdf-box wrong', id: 'studio-blocked' }, h('p', null, h('b', null, many(bad.length, 'departure') + ' cannot be applied.')), h('ul', null, reasons.slice(0, 6).map((r) => h('li', null, r))), reasons.length > 6 && h('p', null, 'More reasons are listed with the departures.')),
      fold('grid', 'All changes before and after, on all dates', () => h('fieldset', { class: 'update-view' }, h('legend', null, 'What to compare with the feed'), view('proposed', 'All proposed changes'), view('approved', 'Only what is approved, as it will be saved')), () => UpdateView.timetable({ h, hm: (t) => (t === null || t === undefined ? '–' : hm(t)), grid: UpdateCore.grid(M.items, use), stops: M.feed.stops, isNew: () => false, head, label: 'Timetable before and after' })),
      fold('items', 'Departures that are new or changed: ' + M.items.length, () => h('ul', { class: 'match-list' }, M.items.slice(0, SHOWN).map(card)), () => (M.items.length > SHOWN ? h('p', null, 'Only the first ' + SHOWN + ' are shown.') : null)),
      free.length > 0 && h('div', { class: 'pdf-actions' }, btn('Approve all ' + free.length + ' departures', () => { for (const i of free) M.approved.set(i.id, UpdateCore.stamp(i)); M.done = null; judge(); show(); }, { 'data-key': 'approve all', disabled: ok.length === free.length }), ok.length > 0 && btn('Clear all approvals', () => { M.approved.clear(); M.done = null; judge(); show('approve all'); }, { 'data-key': 'clear' })),
      M.risk.length > 0 && h('div', { class: 'pdf-box must', id: 'studio-risk' }, h('p', null, h('b', null, 'The approved departures cause ' + many(M.risk.length, 'conflict') + ' in the saved file.')), clashes(M.risk, 'studio-final'), h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: M.ack, 'data-key': 'ack', onchange: (e) => { M.ack = e.target.checked; show(); } }), 'I have checked ' + (M.risk.length === 1 ? 'this conflict' : 'these conflicts') + ' and want to save')),
      M.done && doneBox(),
      h('div', { class: 'pdf-foot' }, h('p', null, ok.length ? 'Approved: ' + count(ok) + ' on ' + many(new Set(ok.flatMap((i) => i.days)).size, 'date') + '. Everything else stays as it is.' : 'Nothing is approved yet. Only approved departures are written.'), h('div', { class: 'pdf-actions' }, btn('Save new timetable as GTFS ↓', write, { 'data-key': 'write', class: 'primary', disabled: !ok.length || (M.risk.length > 0 && !M.ack) }))));
  }
  function doneBox() {
    const d = M.done, f = (n) => d.files.find((x) => x.name === n), fresh = d.applied.filter((a) => d.items.some((i) => i.id === a.item && i.kind === 'added')).map((a) => a.trip);
    return h('div', { class: 'pdf-box done', role: 'status', id: 'studio-done' }, h('p', null, h('b', null, 'Saved ' + d.name + '.')),
      h('ul', null, h('li', null, 'The new file was read again: on all ' + d.check.days + ' service days, the line contains exactly the approved changes.'), h('li', null, many(d.check.untouched, 'file') + ' copied without any change, also stops.txt. In stop_times.txt, ' + f('stop_times.txt').kept.toLocaleString('en-GB') + ' other rows kept their exact text.'),
        fresh.length > 0 && h('li', null, many(fresh.length, 'new trip') + ': ' + fresh.slice(0, 12).join(', ') + (fresh.length > 12 ? '…' : '') + '.'),
        d.services.length ? h('li', null, many(d.services.length, 'new service') + ' for trips that change only on some dates: ' + d.services.map((s) => s.id).join(', ') + '. Existing services were not changed.') : h('li', null, 'The calendar files were not changed.'),
        d.cleared.length > 0 && h('li', null, 'The vehicle block was removed from ' + d.cleared.join(', ') + ', because the new times overlap another trip of the same vehicle.')),
      h('p', null, 'Run a full GTFS validator before you publish the feed.'), h('div', { class: 'pdf-actions' }, btn('Save again', () => saveAs(d.blob, d.name)), btn('Save change report', report), btn('Edit the saved feed further', () => load(new File([d.blob], d.name)))));
  }

  /* ---------- screen ---------- */
  const ctx = () => ({ M, h, btn, edit, change, step, scope, update, statusText, dateText, dates, lineText, show, find, approval, jumpToTimetable, canUndoBlock: () => history().now > 0, undoBlock: () => { const s = history(); if (s.now > 0) { s.now--; update('Block edit undone.'); } } });
  function jumpToTimetable(run) {
    const gi = M.groups.findIndex((g) => g.byId.has(run.made ? run.feedTripId : run.id));
    if (gi >= 0) M.at = gi;
    M.tab = 'timetable';
    M.sel = { id: run.id, row: 0 };
    update('Switched to Timetable.', 'cell ' + run.id + ' 0');
  }
  function switchTab(nextTab) {
    if (M.tab === nextTab) return;
    BlocksUI.stopDrag();
    if (window.DutiesUI) DutiesUI.stopDrag();
    M.tab = nextTab;
    if (nextTab === 'scenarios' && window.ScenariosUI) ScenariosUI.ensure(M);
    if (nextTab === 'duties' && window.DutiesUI) DutiesUI.ensureState(M);
    if (nextTab === 'transfers' && window.TransfersUI) TransfersUI.ensureState(M);
    const msg = nextTab === 'blocks' ? 'Vehicle Blocks & Fleet Timeline.' : nextTab === 'duties' ? 'Driver Duties & Crew Gantt (read-only over GTFS & vehicle blocks).' : nextTab === 'transfers' ? 'Transfer Review Center (stop clusters, directed pairs & scoped rules).' : nextTab === 'scenarios' ? 'Scenario Planning (A/B).' : 'Timetable view.';
    update(msg, 'tab ' + nextTab);
  }
  function show(focus) {
    if (!M) return;
    if (drag) stopDrag();
    BlocksUI.stopDrag();
    if (window.DutiesUI) DutiesUI.stopDrag();
    const a = document.activeElement, key = focus || (a && a.dataset ? a.dataset.key : null), dock = document.getElementById('p6-dock'), spots = ['studio-table', 'studio-plot', 'blocks-scroll', 'duties-scroll'].map((id) => document.getElementById(id)).filter(Boolean).map((n) => [n.id, n.scrollLeft, n.scrollTop]);
    if (dock) dock.hidden = true;
    const file = h('input', { type: 'file', id: 'studio-file', accept: '.zip', hidden: true, onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; load(f); } });
    app.replaceChildren(h('section', { id: 'studio-review', 'aria-labelledby': 'studio-title', 'aria-busy': String(M.busy), onkeydown: undoKeys },
      h('div', { class: 'pdf-head' }, h('h2', { id: 'studio-title', tabindex: '-1' }, M.tab === 'blocks' ? 'Timetable Studio · Vehicle Blocks' : M.tab === 'duties' ? 'Timetable Studio · Driver Duties' : M.tab === 'transfers' ? 'Timetable Studio · Transfer Review' : M.tab === 'scenarios' ? 'Timetable Studio · Scenarios' : 'Timetable Studio'), btn('Close', leave)),
      h('p', null, 'Change the times of a line in a GTFS feed, in a table or in a time–distance diagram, manage vehicle blocks on a fleet timeline, build driver duties, compare A/B scenarios, and add departures. You approve each departure and save a copy. The file stays on this device, and the original is not changed.'),
      h('div', { class: 'pdf-actions' }, btn(M.feed ? 'Choose another GTFS ZIP' : 'Choose GTFS ZIP ↑', () => file.click(), { 'data-key': 'choose', class: M.feed ? '' : 'primary', disabled: M.busy }), file),
      M.busy && h('p', { role: 'status' }, 'Working. A large feed can take up to a minute.'), M.error && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, M.error)),
      M.feed && !M.busy && body()));
    if (M.tab === 'blocks') BlocksUI.drawGantt(ctx());
    else if (M.tab === 'duties' && window.DutiesUI) DutiesUI.drawGantt(ctx());
    else if (M.tab === 'timetable') drawDiagram();
    for (const [id, x, y] of spots) { const n = document.getElementById(id); if (n) { n.scrollLeft = x; n.scrollTop = y; } }
    if (focus === 'top') { document.getElementById('studio-title').focus({ preventScroll: true }); app.scrollIntoView({ block: 'start' }); } else if (key) {
      const n = find(key);
      (n && !n.disabled ? n : document.getElementById('studio-title')).focus({ preventScroll: true });
      if (n && n.dataset.id) reveal(n);
      if (n && (n.dataset.id || n.dataset.k)) follow();
      if (focus && n) { const r = n.getBoundingClientRect(); if (r.top < 0 || r.bottom > innerHeight) n.scrollIntoView({ block: 'center', inline: 'nearest' }); }
    }
  }
  function undoKeys(e) {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.target.matches('input[type=text],input[type=date]') || drag || !M || M.at < 0 || M.busy) return;
    const k = e.key.toLowerCase();
    if (k === 'z' || k === 'y') { e.preventDefault(); step(k === 'y' || e.shiftKey ? 1 : -1); }
  }
  function body() {
    const { feed } = M, order = feed.routes.map((_, i) => i).sort((a, b) => lineText(feed.routes[a]).localeCompare(lineText(feed.routes[b]), 'fi', { numeric: true })).slice(0, 5000), when = (change) => { Object.assign(M.scope, change); update(); };
    const groupText = (g) => name(g.stops[0]) + ' → ' + name(g.stops.at(-1)) + ' · ' + many(g.trips.length, 'departure') + (g.patterns > 1 ? ' · ' + g.patterns + ' stop patterns' : '') + (g.headsigns.length ? ' · towards ' + g.headsigns.slice(0, 2).join(', ') : '');
    const top = [h('div', { class: 'pdf-box' }, h('p', null, feed.name + ' · ' + many(feed.routes.length, 'line') + ' · service from ' + dateText(feed.range[0]) + ' to ' + dateText(feed.range[1]))),
      h('div', { class: 'pdf-form' }, h('label', null, 'Line', h('select', { 'data-key': 'line', onchange: (e) => chooseLine(+e.target.value) }, h('option', { value: '-1', selected: M.line < 0 }, 'Not chosen'), order.map((i) => h('option', { value: String(i), selected: M.line === i }, lineText(feed.routes[i]))))),
        M.tab !== 'blocks' && M.groups.length > 0 && h('label', null, 'Direction', h('select', { 'data-key': 'direction', onchange: (e) => choose(+e.target.value) }, M.groups.map((g, i) => h('option', { value: String(i), selected: M.at === i }, groupText(g))))))];
    if (M.at < 0) return top;
    const s = history(), { kind, from, to, week } = M.scope, option = (value, text, more) => h('label', { class: 'match-option' }, h('input', { type: 'radio', name: 'studio-scope', checked: kind === value, 'data-key': 'scope ' + value, onchange: () => when({ kind: value, day: M.day }) }), h('span', null, h('b', null, text), h('span', null, more)));
    const period = (key, text, empty) => h('label', null, text, h('input', { type: 'text', inputmode: 'numeric', value: M.window[key] === null ? '' : hm(M.window[key]), placeholder: empty, 'data-key': 'window ' + key, autocomplete: 'off', onchange: (e) => { const t = Core.read(e.target.value), none = !e.target.value.trim(); if (t === null && !none) { refuse(e.target, 'Write the time as HH:MM, for example 06:00, or 24:30 after midnight.'); return; } M.window = { ...M.window, [key]: none ? null : t }; M.scale = null; update('', 'window ' + key); } }));
    const tabs = h('div', { class: 'studio-tabs', role: 'tablist', 'aria-label': 'Studio view' },
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(M.tab === 'timetable'), 'data-key': 'tab timetable', onclick: () => switchTab('timetable') }, 'Timetable'),
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(M.tab === 'blocks'), 'data-key': 'tab blocks', onclick: () => switchTab('blocks') }, 'Vehicle Blocks & Timeline'),
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(M.tab === 'duties'), 'data-key': 'tab duties', onclick: () => switchTab('duties') }, 'Driver Duties'),
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(M.tab === 'transfers'), 'data-key': 'tab transfers', onclick: () => switchTab('transfers') }, 'Transfer Review'),
      h('button', { type: 'button', role: 'tab', 'aria-selected': String(M.tab === 'scenarios'), 'data-key': 'tab scenarios', onclick: () => switchTab('scenarios') }, 'Scenarios (A/B)'));
    const frozenNote = M.scn && window.ScenariosUI ? ScenariosUI.frozenBanner(M, h, btn, update, statusText) : null;
    const datesBlock = [
      h('h3', null, 'Dates'), h('div', { class: 'studio-row' }, h('label', null, 'Date that is shown', h('select', { 'data-key': 'date', onchange: (e) => { M.day = +e.target.value; M.scale = null; update(); } }, M.dayList.map((d) => h('option', { value: String(d), selected: d === M.day }, dateText(d))))), M.tab === 'timetable' && period('from', 'Show from', 'start'), M.tab === 'timetable' && period('to', 'to', 'end')),
      h('fieldset', { class: 'update-scope' }, h('legend', null, 'Where the changes apply'), option('all', 'Changes apply on all dates of each departure', 'With the added and removed dates of the feed'), option('day', 'Only on ' + dateText(M.day), 'For example for a holiday. Other dates stay as they are'), option('some', 'Only on some dates', 'On other dates the departures stay as they are'),
        kind === 'some' && h('div', null, h('div', { class: 'pdf-form' }, h('label', null, 'First date', h('input', { type: 'date', value: from, 'data-key': 'from', onchange: (e) => when({ from: e.target.value }) })), h('label', null, 'Last date', h('input', { type: 'date', value: to, 'data-key': 'to', onchange: (e) => when({ to: e.target.value }) }))), h('div', { class: 'pdf-days', role: 'group', 'aria-label': 'Days of the week' }, WEEK.map((d, i) => h('label', null, h('input', { type: 'checkbox', checked: week[i], 'data-key': 'day ' + d, onchange: (e) => when({ week: week.map((x, k) => (k === i ? e.target.checked : x)) }) }), d))))),
    ];
    const undoBar = h('div', { class: 'pdf-actions' }, btn('Undo', () => step(-1), { 'data-key': 'undo', disabled: !s.now, 'aria-keyshortcuts': 'Control+Z' }), btn('Redo', () => step(1), { 'data-key': 'redo', disabled: s.now === s.list.length - 1, 'aria-keyshortcuts': 'Control+Y' }), M.tab === 'timetable' && btn('Start again', () => change(resetCurrentGroup(), 'Back to the timetable of the feed.', 'undo'), { 'data-key': 'reset', disabled: !Object.keys(sliceOf(edit(), group()).trips).length && !sliceOf(edit(), group()).made.length }));
    if (M.tab === 'scenarios') {
      return [...top, tabs, ...datesBlock, ...(window.ScenariosUI ? ScenariosUI.panel(ctx()) : [])];
    }
    if (M.tab === 'transfers') {
      return [...top, tabs, ...datesBlock, ...(window.TransfersUI ? TransfersUI.panel(ctx()) : [])];
    }
    if (M.tab === 'duties') {
      return [...top, tabs, ...datesBlock, ...(window.DutiesUI ? DutiesUI.panel(ctx()) : [])];
    }
    if (M.tab === 'blocks') {
      return [...top, tabs, ...datesBlock, frozenNote, undoBar, ...BlocksUI.panel(ctx())];
    }
    return [...top, tabs, ...datesBlock,
      h('h3', null, 'Timetable'), frozenNote, undoBar,
      h('div', { class: 'studio-steps' }, fold('add', 'Add departures', adder), fold('change', 'Move or copy selected departures (' + M.picked.size + ')', bulk), fold('rules', 'Journey time and dwell', rules), fold('check', 'Intervals', intervals)),
      h('fieldset', { class: 'studio-reach' }, h('legend', null, 'A changed time moves'), Object.entries(reaches).map(([k, t]) => h('label', { class: 'pdf-check' }, h('input', { type: 'radio', name: 'studio-reach', checked: M.reach === k, 'data-key': 'reach ' + k, onchange: () => { M.reach = k; } }), t))),
      M.runs.length ? [matrix(), h('p', { class: 'update-hint', id: 'studio-matrix-help' }, many(M.runs.length, 'departure') + ' on ' + dateText(M.day) + '. Arrow keys move, Enter or a digit types a time, + and − move it by one minute, Space selects a departure.' + (M.hidden ? ' ' + M.hidden + ' more are not shown. Choose a shorter period.' : '')), one(), diagram()] : h('p', { class: 'update-empty' }, 'No departure runs on the chosen dates in this period.'),
      h('h3', null, 'Conflicts'), conflicts(), approval(), elsewhere()];
  }
  // Only the direction that is shown is saved. Changes in another one must not get lost unnoticed.
  function elsewhere() {
    const left = M.groups.filter((g) => g !== group() && dirtyGroup(g));
    return left.length > 0 && h('div', { class: 'pdf-box must', id: 'studio-elsewhere' }, h('p', null, 'There are also unsaved changes in another direction: ' + left.map((g) => name(g.stops[0]) + ' → ' + name(g.stops.at(-1))).join('; ') + '. They are not part of this file. To have both in one file, save this direction, select “Edit the saved feed further”, and make the other changes there.'));
  }

  /* ---------- entry point ---------- */
  document.getElementById('route-open').after(
    h('button', { type: 'button', id: 'studio-open', onclick: () => { if (M || reading) return; start('timetable'); } }, 'Open Timetable Studio'),
    h('button', { type: 'button', id: 'blocks-open', onclick: () => { if (M || reading) return; start('blocks'); } }, 'Open Vehicle Blocks'),
    h('button', { type: 'button', id: 'duties-open', onclick: () => { if (M || reading) return; start('duties'); } }, 'Open Driver Duties'),
    h('button', { type: 'button', id: 'transfers-open', onclick: () => { if (M || reading) return; start('transfers'); } }, 'Open Transfer Review'),
    h('button', { type: 'button', id: 'scenarios-open', onclick: () => { if (M || reading) return; start('scenarios'); } }, 'Open Scenario Planning')
  );
  const close = (old) => function () { if (M) { M = null; client.stop('stopped'); } old(); };
  render = close(render);
  draw = close(draw);
  const oldReplace = canReplace;
  canReplace = function () { return (!edited() || confirm(leaveText)) && oldReplace(); };
  window.addEventListener('beforeunload', (e) => { if (edited()) { e.preventDefault(); e.returnValue = ''; } });
  let width = innerWidth;
  window.addEventListener('resize', () => { if (innerWidth === width) return; width = innerWidth; if (M && M.at >= 0 && !M.busy && !drag) show(); });

  return { start };
}());
