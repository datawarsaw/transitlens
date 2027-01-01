/* TimesCore: edits the times of all departures of one direction of a line, and adds departures. No DOM, no network, no file access.
   It gives the same kind of items as UpdateCore.compare, so approval, dates, writing and the check of the ZIP stay the same.
   Times are seconds from the start of the service day, so 24:10 stays 24:10. k is a position in a trip, row is a line of the matrix.

   Rules that keep an edit safe:
   - An edit is a plain value and is never changed, so earlier states can be restored.
   - Stops, their order, services, shapes and all other columns of the feed never change. Only times change, and new trips are copies.
   - A stop without a time in the feed stays without one. Arrival and departure stay apart.
   - Rules (journey time, dwell) always start from the times of the feed, so using them twice does not add up. They leave
     departures with times that were typed or dragged alone, unless the user asks for it.
   - A new departure is never put on top of an existing one. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../update/update-core.js'));
  else root.TimesCore = factory(root.UpdateCore);
}(typeof self !== 'undefined' ? self : this, function (Core) {
  'use strict';

  const DAY = 86400, MOST = 200, LATEST = 48 * 3600, PERCENT = [50, 300], DWELL = 3600; // new departures in one step, seconds, percent, seconds
  const isBus = (type) => ['3', '11', '800'].includes(type) || /^7\d\d$/.test(type);
  const hm = (t) => String(Math.floor(t / 3600)).padStart(2, '0') + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0') + (t % 60 ? ':' + String(t % 60).padStart(2, '0') : '');
  const equal = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
  const begin = (v) => { for (let k = 0; k < v.arr.length; k++) if (v.dep[k] !== null || v.arr[k] !== null) return v.dep[k] ?? v.arr[k]; return 0; };
  const at = (v, k) => (k === v.arr.length - 1 ? v.arr[k] ?? v.dep[k] : v.dep[k] ?? v.arr[k]);

  /* ---------- directions ---------- */
  // The longest list of stops that a and b have in the same order: pairs of positions.
  function common(a, b) {
    const n = a.length, m = b.length, best = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1)), out = [];
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) best[i][j] = a[i] === b[j] ? best[i + 1][j + 1] + 1 : Math.max(best[i + 1][j], best[i][j + 1]);
    for (let i = 0, j = 0; i < n && j < m;) if (a[i] === b[j]) out.push([i++, j++]); else if (best[i + 1][j] >= best[i][j + 1]) i++; else j++;
    return out;
  }
  // Trips of one direction share a matrix, also if some of them skip stops. Patterns that have little in common get their own one.
  function groups(trips) {
    const patterns = new Map(), out = [];
    for (const t of trips) {
      if (t.stops.length < 2 || begin(t) === 0 && t.arr.concat(t.dep).every((x) => x === null)) continue;
      const key = JSON.stringify([t.route, t.direction, t.stops]);
      if (!patterns.has(key)) patterns.set(key, { key, route: t.route, direction: t.direction, stops: t.stops, trips: [] });
      patterns.get(key).trips.push(t);
    }
    for (const p of [...patterns.values()].sort((a, b) => b.trips.length - a.trips.length || b.stops.length - a.stops.length || (a.key < b.key ? -1 : 1))) {
      let g = null, pairs = [];
      for (const x of out) if (x.route === p.route && x.direction === p.direction) { const got = common(x.lines.map((l) => l.stop), p.stops); if (got.length > pairs.length) { g = x; pairs = got; } }
      if (!g || pairs.length * 2 < p.stops.length || pairs.length < 2) { g = { key: p.key, route: p.route, direction: p.direction, lines: [], patterns: [] }; out.push(g); pairs = []; }
      const known = new Map(pairs.map(([i, j]) => [j, g.lines[i]])), mine = [];
      p.stops.forEach((stop, j) => {
        if (!known.has(j)) { const line = { stop }; g.lines.splice(j ? g.lines.indexOf(mine[j - 1]) + 1 : pairs.length ? g.lines.indexOf(known.get(pairs[0][1])) : g.lines.length, 0, line); known.set(j, line); }
        mine.push(known.get(j));
      });
      g.patterns.push({ ...p, mine });
    }
    return out.map((g) => {
      const index = new Map(g.lines.map((l, i) => [l, i])), rows = new Map(), all = [];
      for (const p of g.patterns) for (const t of p.trips) { rows.set(t.id, p.mine.map((l) => index.get(l))); all.push(t); }
      all.sort((a, b) => begin(a) - begin(b) || (a.id < b.id ? -1 : 1));
      return { key: g.key, route: g.route, direction: g.direction, stops: g.lines.map((l) => l.stop), patterns: g.patterns.length, trips: all, byId: new Map(all.map((t) => [t.id, t])), rows, headsigns: [...new Set(all.map((t) => t.headsign).filter(Boolean))] };
    }).sort((a, b) => b.trips.length - a.trips.length || (a.key < b.key ? -1 : 1));
  }

  /* ---------- edits ---------- */
  /* trips: {trip of the feed: record}, made: [{id, like: trip of the feed, base: {arr, dep}, ...record}].
     A record is {arr, dep, how, pct, dwell}. how says for each stop who set the time: '' feed or copy, 'moved', 'rule' or 'hand'. */
  const start = () => ({ trips: {}, made: [], count: 0, blocks: {} });
  const plain = (v) => ({ arr: v.arr, dep: v.dep, how: v.arr.map(() => ''), pct: 100, dwell: {} });
  function get(edit, group, id) {
    const m = edit.made.find((x) => x.id === id), trip = group.byId.get(m ? m.like : id);
    if (!trip) return null;
    const rec = m || edit.trips[id] || plain(trip);
    const hasBlock = m ? Boolean(m.block) : Boolean(edit.blocks && Object.prototype.hasOwnProperty.call(edit.blocks, id));
    const block = m ? (m.block || '') : (edit.blocks && Object.prototype.hasOwnProperty.call(edit.blocks, id) ? edit.blocks[id] : (trip.block || ''));
    return { id, made: Boolean(m), trip, base: m ? m.base : { arr: trip.arr, dep: trip.dep }, arr: rec.arr, dep: rec.dep, how: rec.how, pct: rec.pct, dwell: rec.dwell, rows: group.rows.get(trip.id), block, blockChanged: !m && hasBlock && block !== (trip.block || ''), changed: Boolean(m) || Boolean(edit.trips[id]) || hasBlock };
  }
  function put(edit, group, id, change) {
    const now = get(edit, group, id), rec = { arr: now.arr, dep: now.dep, how: now.how, pct: now.pct, dwell: now.dwell, ...change };
    if (now.made) return { ...edit, made: edit.made.map((m) => (m.id === id ? { ...m, ...rec } : m)) };
    const trips = { ...edit.trips };
    // Back at the times of the feed means that nothing is changed.
    if (equal(rec.arr, now.trip.arr) && equal(rec.dep, now.trip.dep)) delete trips[id]; else trips[id] = rec;
    return { ...edit, trips };
  }
  const reset = (edit, ids) => { const trips = { ...edit.trips }; for (const id of ids) delete trips[id]; return { ...edit, trips }; };
  const discard = (edit, ids) => ({ ...edit, made: edit.made.filter((m) => !ids.includes(m.id)) });
  // Only the changes of these departures, for example those that are approved.
  const only = (edit, ids) => ({
    ...edit,
    trips: Object.fromEntries(Object.entries(edit.trips).filter(([id]) => ids.has(id))),
    blocks: Object.fromEntries(Object.entries(edit.blocks || {}).filter(([id]) => ids.has(id))),
    made: edit.made.filter((m) => ids.has(m.id)),
  });
  const sameMap = (a, b) => {
    if (a === b) return true;
    const ka = Object.keys(a), kb = Object.keys(b);
    return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
  };
  const sameRec = (a, b) => equal(a.arr, b.arr) && equal(a.dep, b.dep) && equal(a.how, b.how) && a.pct === b.pct && sameMap(a.dwell, b.dwell);
  // Compares meaningful edit state (times, blocks, metadata and manual protection), ignoring object identity and discarded ID counter.
  function sameEdit(a, b) {
    if (a === b) return true;
    const ka = Object.keys(a.trips), kb = Object.keys(b.trips);
    if (ka.length !== kb.length || !ka.every((k) => Object.prototype.hasOwnProperty.call(b.trips, k) && sameRec(a.trips[k], b.trips[k]))) return false;
    if (!sameMap(a.blocks || {}, b.blocks || {})) return false;
    return a.made.length === b.made.length && a.made.every((m, i) => { const n = b.made[i]; return m.id === n.id && m.like === n.like && (m.block || '') === (n.block || '') && equal(m.base.arr, n.base.arr) && equal(m.base.dep, n.base.dep) && sameRec(m, n); });
  }

  const add = (list, by, from = 0) => list.map((t, k) => (t === null || k < from ? t : t + by));
  const mark = (how, from, except) => how.map((h, k) => (k === except ? 'hand' : k >= from && h === '' ? 'moved' : h));
  function shift(edit, group, ids, by) {
    if (!by) return edit;
    for (const id of ids) { const v = get(edit, group, id); edit = put(edit, group, id, { arr: add(v.arr, by), dep: add(v.dep, by), how: v.made ? v.how : mark(v.how, 0, -1) }); }
    return edit;
  }
  /* part: 'stop' moves arrival and departure together, 'arr' or 'dep' only one of them.
     reach: 'stop' only this stop, 'later' also all later stops, 'trip' the whole departure. */
  function setTime(edit, group, id, k, part, time, reach) {
    const v = get(edit, group, id), old = part === 'arr' ? v.arr[k] ?? v.dep[k] : part === 'dep' ? v.dep[k] ?? v.arr[k] : at(v, k);
    if (old === null) return edit; // The feed has no time here, and it stays so.
    const by = time - old, last = k === v.arr.length - 1;
    if (!by) return edit;
    // The typed time counts as typed, also if the whole departure moves with it.
    if (reach === 'trip') return put(edit, group, id, { arr: add(v.arr, by), dep: add(v.dep, by), how: mark(v.how, v.made ? Infinity : 0, k) });
    const arr = [...v.arr], dep = [...v.dep];
    if (part === 'arr' && reach === 'stop') arr[k] = time; else if (part === 'dep') dep[k] = time; else { if (arr[k] !== null) arr[k] += by; if (dep[k] !== null) dep[k] += by; }
    const later = reach === 'later' && !last;
    return put(edit, group, id, { arr: later ? add(arr, by, k + 1) : arr, dep: later ? add(dep, by, k + 1) : dep, how: mark(v.how, later ? k + 1 : Infinity, k) });
  }

  /* ---------- journey time and dwell ---------- */
  // All times of a departure from its first one. Travel times grow by pct, dwell replaces the time at a stop.
  function build(base, first, pct, dwell) {
    const arr = [...base.arr], dep = [...base.dep], timed = arr.map((a, k) => k).filter((k) => arr[k] !== null || dep[k] !== null);
    const come = (k) => base.arr[k] ?? base.dep[k], leave = (k) => base.dep[k] ?? base.arr[k], a = timed[0], z = timed.at(-1);
    const grid = first % 60 === 0 && [...base.arr, ...base.dep].every((t) => t === null || t % 60 === 0) ? 60 : 1, round = (t) => (pct === 100 ? t : Math.round(t / grid) * grid);
    let exact = first, prev = a, last = first;
    if (arr[a] !== null) arr[a] = first - (leave(a) - come(a));
    if (dep[a] !== null) dep[a] = first;
    for (const k of timed.slice(1)) {
      exact += (come(k) - leave(prev)) * pct / 100;
      const wait = k !== z && dwell[k] !== undefined ? dwell[k] : leave(k) - come(k), t = Math.max(last, round(exact));
      if (base.arr[k] !== null || wait) arr[k] = t;
      if (base.dep[k] !== null || wait) dep[k] = t + wait;
      exact += wait; last = t + wait; prev = k;
    }
    return { arr, dep };
  }
  const typed = (v) => v.how.includes('hand');
  function rule(edit, group, ids, force, change) {
    const skipped = [];
    for (const id of ids) {
      const v = get(edit, group, id), { pct, dwell } = change(v);
      if (pct === v.pct && JSON.stringify(dwell) === JSON.stringify(v.dwell) && !(force && typed(v))) continue;
      if (typed(v) && !force) { skipped.push(id); continue; }
      const { arr, dep } = build(v.base, begin(v), pct, dwell), by = begin(v) - begin(v.base);
      edit = put(edit, group, id, { arr, dep, pct, dwell, how: arr.map((t, k) => (t === null && dep[k] === null ? '' : t !== (v.base.arr[k] === null ? null : v.base.arr[k] + by) || dep[k] !== (v.base.dep[k] === null ? null : v.base.dep[k] + by) ? 'rule' : by && !v.made ? 'moved' : '')) });
    }
    return { edit, skipped };
  }
  // bands: [{from, to, pct}] by the first departure; the first one that fits counts. Other departures get "other".
  const percentAt = (time, { bands, other }) => { const b = bands.find((x) => time >= x.from && time < x.to); return b ? b.pct : other; };
  const profile = (edit, group, ids, plan, force = false) => rule(edit, group, ids, force, (v) => ({ pct: percentAt(begin(v), plan), dwell: v.dwell }));
  // row: a line of the matrix, or null for every stop between the first and the last one.
  function dwell(edit, group, ids, row, seconds, force = false) {
    const none = new Set(), spots = (v) => v.rows.map((r, k) => k).filter((k) => k > 0 && k < v.rows.length - 1 && (row === null || v.rows[k] === row) && at(v, k) !== null);
    const got = rule(edit, group, ids, force, (v) => { const l = spots(v); if (!l.length) none.add(v.id); return { pct: v.pct, dwell: l.length ? { ...v.dwell, ...Object.fromEntries(l.map((k) => [k, seconds])) } : v.dwell }; });
    return { ...got, none: [...none] };
  }
  const journey = (v) => { const all = [...v.arr, ...v.dep].filter((t) => t !== null); return all.length ? Math.max(...all) - begin(v) : 0; };

  /* ---------- new departures ---------- */
  const daysOf = (trip, days, scope) => new Set([...(days.get(trip.service) || [])].filter((d) => !scope || scope.has(d)));
  // Puts copies at the given first times. A minute in which a departure with the same stops already starts on a shared date is left
  // out. A copy has the rules of its original, not their result as a new start, so a journey time is never used on top of another.
  function copies(edit, group, id, times, { days, scope, plan = null }) {
    const from = get(edit, group, id), mine = daysOf(from.trip, days, scope), made = [], skipped = [], key = from.trip.stops.join();
    const own = typed(from), taken = new Map(), minute = (t) => Math.floor(t / 60), take = (t, set) => taken.set(minute(t), [...(taken.get(minute(t)) || []), set]);
    if (!mine.size) return { edit, made, skipped, days: 0 };
    for (const t of group.trips) {
      if (t.stops.join() !== key) continue;
      const all = days.get(t.service) || new Set(), rec = edit.trips[t.id];
      if (!rec) take(begin(t), all); else { take(begin(rec), daysOf(t, days, scope)); if (scope) take(begin(t), new Set([...all].filter((d) => !scope.has(d)))); }
    }
    for (const m of edit.made) { const mb = group.byId.get(m.like); if (mb && mb.stops.join() === key) take(begin(m), daysOf(mb, days, scope)); }
    for (const t of times) {
      if ((taken.get(minute(t)) || []).some((set) => [...mine].some((d) => set.has(d)))) { skipped.push(t); continue; }
      const count = edit.count + 1, at0 = (v) => ({ arr: add(v.arr, t - begin(v)), dep: add(v.dep, t - begin(v)) }), times = at0(from), m = { id: '+' + count, like: from.trip.id, ...(own ? { base: times, ...plain(times) } : { base: at0(from.base), ...times, how: from.how.map((h) => (h === 'rule' ? h : '')), pct: from.pct, dwell: from.dwell }) };
      edit = { ...edit, count, made: [...edit.made, m] };
      if (plan) edit = profile(edit, group, [m.id], plan).edit;
      made.push(m.id); take(t, mine);
    }
    return { edit, made, skipped, days: mine.size };
  }
  function generate(edit, group, id, { from, to, every }, options) {
    if (!(every >= 60) || !(to >= from)) throw Error('The last departure must not be before the first one.');
    const times = [];
    for (let t = from; t <= to; t += every) times.push(t);
    if (times.length > MOST) throw Error('This would be ' + times.length + ' departures. Up to ' + MOST + ' are possible in one step.');
    return copies(edit, group, id, times, options);
  }

  /* ---------- is one departure possible? ---------- */
  // Returns the reasons against it and the positions that are wrong.
  function check(v, stops, type) {
    const problems = [], cells = new Set(), name = (k) => stops[v.trip.stops[k]].name, all = [...v.arr, ...v.dep].filter((t) => t !== null);
    if (all.some((t) => t < 0)) problems.push('The departure would start before the start of the service day.');
    if (all.some((t) => t >= LATEST)) problems.push('The departure would run later than 48:00.');
    let last = null;
    v.arr.forEach((a, k) => {
      const d = v.dep[k];
      if (a === null && d === null) return;
      if (a !== null && d !== null && d < a) { cells.add(k); problems.push('At ' + name(k) + ', the departure ' + hm(d) + ' is before the arrival ' + hm(a) + '.'); }
      if (last !== null) {
        const from = v.dep[last] ?? v.arr[last], to = a ?? d, was = (v.base.arr[k] ?? v.base.dep[k]) - (v.base.dep[last] ?? v.base.arr[last]), [p, q] = [stops[v.trip.stops[last]], stops[v.trip.stops[k]]];
        if (to < from) { cells.add(k); problems.push('Time would run backwards from ' + name(last) + ' ' + hm(from) + ' to ' + name(k) + ' ' + hm(to) + '.'); } else if (to - from < was && p.lat && p.lon && q.lat && q.lon) {
          const way = Core.metres(p, q), most = isBus(type) ? 100 : 300;
          if (way / (to - from + 60) * 3.6 > most) { cells.add(k); problems.push('From ' + name(last) + ' to ' + name(k) + ' it is at least ' + (way / 1000).toFixed(1) + ' km in ' + Math.round((to - from) / 60) + ' min, which is more than ' + most + ' km/h.'); }
        }
      }
      last = k;
    });
    return { problems, cells };
  }

  /* ---------- one date ---------- */
  // All departures of the direction on a day. "old" gives the feed as it is.
  function runs(edit, group, day, { days, scope, old = false }) {
    const inside = !scope || scope.has(day), out = [];
    for (const t of group.trips) if ((days.get(t.service) || new Set()).has(day)) out.push(get(inside && !old ? edit : { trips: {}, made: [] }, group, t.id));
    if (!old && inside) for (const m of edit.made) { const mb = group.byId.get(m.like); if (mb && days.get(mb.service).has(day)) out.push(get(edit, group, m.id)); }
    return out.sort((a, b) => begin(a) - begin(b) || (a.id < b.id ? -1 : 1));
  }
  const timeAt = (v, row) => { const k = v.rows.indexOf(row); return k < 0 ? null : at(v, k); };
  // The stop that most departures serve, and the earliest of these.
  function reference(group) {
    const n = group.stops.map(() => 0);
    for (const r of group.rows.values()) for (const x of r.slice(0, -1)) n[x]++;
    return n.indexOf(Math.max(...n));
  }
  // Time between departures at one stop. With a target, a gap is irregular if it is not close to it. Without one, a gap is
  // irregular if it differs from both gaps beside it, so a change from 15 to 30 minutes is not.
  function headways(list, { row, target = null, tolerance = 120, closest = 120 }) {
    const seq = list.map((v) => ({ v, t: timeAt(v, row) })).filter((x) => x.t !== null).sort((a, b) => a.t - b.t || (a.v.id < b.v.id ? -1 : 1));
    const gaps = seq.slice(1).map((x, i) => ({ a: seq[i].v, b: x.v, time: x.t, gap: x.t - seq[i].t, state: 'ok' }));
    gaps.forEach((g, i) => {
      const beside = target !== null ? [target] : [gaps[i - 1], gaps[i + 1]].filter(Boolean).map((x) => x.gap);
      if (g.gap < closest) g.state = 'close'; else if (beside.length && beside.every((x) => Math.abs(x - g.gap) > tolerance)) g.state = 'irregular';
    });
    return { gaps, seq, left: list.length - seq.length };
  }

  /* ---------- conflicts ---------- */
  /* twin: same stops and times. close: too close at the chosen stop. pass: one departure overtakes another one.
     block: the same vehicle on two trips at once. gap: irregular interval. Departures of the day before that run after midnight
     are compared too; "before" marks them. */
  function conflicts(list, options, night = [], others = []) {
    const out = [], put = (type, a, b, more) => out.push({ type, ids: [a.id, b.id], before: a.before ? a.id : b.before ? b.id : '', key: [type, a.id, b.id, more.tag ?? ''].join('|'), ...more });
    const ghosts = night.map((v) => ({ ...v, before: true, arr: add(v.arr, -DAY), dep: add(v.dep, -DAY) })), lined = (v) => { const out = []; v.rows.forEach((row, k) => { out[row] = at(v, k); }); return out; }, all = [...ghosts, ...list].map((v) => ({ v, span: Core.span(v), times: lined(v) })).sort((a, b) => a.span[0] - b.span[0]);
    all.forEach(({ v: a, span }, i) => {
      for (let j = i + 1; j < all.length && all[j].span[0] <= span[1]; j++) {
        const b = all[j].v;
        if (a.before && b.before) continue;
        const [p, q] = b.before ? [b, a] : [a, b];
        if (equal(a.trip.stops, b.trip.stops) && equal(a.arr, b.arr) && equal(a.dep, b.dep)) { put('twin', p, q, { row: a.rows[0], time: begin(q) }); continue; }
        let sign = 0, from = -1;
        for (const [k, row] of a.rows.entries()) {
          const x = at(a, k), y = all[j].times[row] ?? null;
          if (x === null || y === null || x === y) continue;
          if (sign && Math.sign(y - x) !== sign) { put('pass', p, q, { row, from, time: y }); break; }
          sign = Math.sign(y - x); from = row;
        }
      }
    });
    const same = new Set(out.filter((c) => c.type === 'twin').map((c) => c.ids.join('|')));
    const { gaps } = headways([...ghosts, ...list], { ...options, target: null, tolerance: Infinity }), by = new Map(list.map((v) => [v.id, v]));
    for (const { a, b, ...g } of gaps) if (g.state === 'close' && !(a.before && b.before) && !same.has(a.id + '|' + b.id) && !same.has(b.id + '|' + a.id)) put('close', a, b, { row: options.row, time: g.time, gap: g.gap, tag: g.gap });
    for (const g of headways(list, options).gaps) if (g.state === 'irregular') put('gap', g.a, g.b, { row: options.row, time: g.time, gap: g.gap, tag: g.gap });
    for (const v of list) {
      if (!v.changed || v.made || !v.block) continue;
      const now = Core.span(v), was = Core.span(v.trip), hit = (x, y) => x[0] < y[1] && y[0] < x[1];
      for (const m of others) if (m.block === v.block && m.id !== v.id && !(by.has(m.id) && by.get(m.id).changed && m.id < v.id)) { const span = by.has(m.id) ? Core.span(by.get(m.id)) : m.span; if (hit(now, span) && !hit(was, m.span)) put('block', v, m, { row: v.rows[0], time: now[0], block: m.block }); }
    }
    return out;
  }
  // The conflicts of all dates, each with its dates. "fresh" is false if the feed has the same one on all of these dates.
  function survey(edit, group, { days, scope, options, mates = [] }) {
    const blocks = new Set(group.trips.filter((t) => edit.trips[t.id] && t.block).map((t) => t.block)), near = mates.filter((m) => blocks.has(m.block));
    const services = [...new Set([...group.trips.map((t) => t.service), ...near.map((m) => m.service)])].filter((s) => days.has(s)), own = [...new Set(group.trips.map((t) => t.service))].filter((s) => days.has(s)), plans = new Map(), found = new Map();
    for (const d of new Set(own.flatMap((s) => [...days.get(s)]))) {
      const on = (x) => services.map((s) => (days.get(s).has(x) ? '1' : '0')).join('') + (!scope || scope.has(x) ? '+' : '-'), key = on(d) + on(d - 1);
      if (!plans.has(key)) plans.set(key, []);
      plans.get(key).push(d);
    }
    for (const list of plans.values()) {
      const d = list[0], late = (l) => l.filter((v) => Core.span(v)[1] >= DAY), here = near.filter((m) => days.get(m.service).has(d)), look = (old) => conflicts(runs(edit, group, d, { days, scope, old }), options, late(runs(edit, group, d - 1, { days, scope, old })), old ? [] : here);
      const before = new Set(look(true).map((c) => c.key));
      for (const c of look(false)) {
        const fresh = !before.has(c.key), key = c.key + '|' + c.before + '|' + fresh;
        if (!found.has(key)) found.set(key, { ...c, fresh, days: [] });
        found.get(key).days.push(...list);
      }
    }
    const order = { twin: 0, pass: 1, block: 2, close: 3, gap: 4 };
    return [...found.values()].map((c) => ({ ...c, days: Core.sorted(c.days) })).sort((a, b) => b.fresh - a.fresh || order[a.type] - order[b.type] || a.time - b.time || (a.key < b.key ? -1 : 1));
  }

  /* ---------- items ---------- */
  // One item for each departure that changes (times and/or vehicle block) or is new, on its own dates inside the scope (null: all of them).
  function items(edit, group, { days, scope = null, stops, type, blockErrors = null }) {
    const out = [];
    const blockIds = Object.keys(edit.blocks || {}).filter((id) => group.byId.has(id));
    const madeIds = edit.made.filter((m) => group.byId.has(m.like)).map((m) => m.id);
    const timeIds = Object.keys(edit.trips).filter((id) => group.byId.has(id));
    for (const id of [...new Set([...timeIds, ...blockIds, ...madeIds])]) {
      const v = get(edit, group, id), { trip } = v, all = days.get(trip.service) || new Set(), on = Core.sorted(daysOf(trip, days, scope)), part = on.length < all.size, notes = [];
      if (!on.length) continue;
      const hasBlockEdit = !v.made && Boolean(edit.blocks && Object.prototype.hasOwnProperty.call(edit.blocks, id));
      const it = { id: 'times|' + id, kind: v.made ? 'added' : 'changed', route: trip.route, update: null, trip: v.made ? null : trip, ...(v.made ? { like: trip } : {}), days: on, notes, blocked: '', studio: id }, reject = (text) => { it.blocked = it.blocked || text; };
      if (trip.frequency) reject(v.made ? 'The copied trip repeats by frequency (frequencies.txt), so it cannot be copied here.' : 'This trip repeats by frequency (frequencies.txt), which cannot be changed here.');
      if (!v.made && trip.refs.length && part) reject('Other files refer to this trip (' + trip.refs.join(', ') + '), so it cannot be changed on only some of its dates.');
      for (const p of check(v, stops, type).problems) reject(p);
      if (blockErrors) {
        const wantBlk = v.made ? (v.block || '') : (hasBlockEdit ? v.block : undefined);
        if (wantBlk !== undefined) for (const err of blockErrors(id, wantBlk)) reject(err);
      }
      if (v.made) {
        const first = begin(v), same = (x) => begin(x) === first, twin = [...group.trips.filter((t) => same(edit.trips[t.id] || t)), ...edit.made.filter((m) => m.id !== id && same(m))].map((x) => get(edit, group, x.id)).find((x) => equal(x.trip.stops, trip.stops) && equal(x.arr, v.arr) && equal(x.dep, v.dep) && daysOf(x.trip, days, scope).size && on.some((d) => daysOf(x.trip, days, scope).has(d)));
        if (twin) reject('The same departure is already there (' + (twin.made ? 'new ' : 'trip ') + twin.id + ').');
        notes.push('Copies the stops, route shape and other details of trip ' + trip.id + ', also a trip number if the feed has one.' + (v.block ? ' Assigned to vehicle block ' + v.block + '.' : ' It has no vehicle block.'));
      } else {
        if (v.arr.some((t, k) => trip.tp && trip.tp[k] === '1' && t !== trip.arr[k])) notes.push('A timing point of the feed gets a new time.');
        if (hasBlockEdit) notes.push('Vehicle block: ' + (trip.block || 'unassigned') + ' → ' + (v.block || 'unassigned') + '.');
        if (trip.refs.length) notes.push('Other files refer to this trip (' + trip.refs.join(', ') + '). Check them after the update.');
        if (part) notes.push('On ' + (all.size - on.length) + ' other dates this trip stays as it is.');
      }
      if (v.how.includes('rule')) notes.push('Times were calculated from ' + [v.pct !== 100 && 'a journey time of ' + v.pct + '%', Object.keys(v.dwell).length > 0 && 'a dwell that you set'].filter(Boolean).join(' and ') + '.');
      const n = trip.stops.length, none = Array(n).fill(false);
      // "exact" keeps the text of times that stay the same.
      const next = { arr: v.arr, dep: v.dep, est: none, manual: v.how.map((h) => h === 'hand'), estimated: 0, ok: !it.blocked, stops: trip.stops, from: trip.stops.map((_, k) => k), moved: none, put: [], added: [], shape: null, along: null, exact: true, how: v.how };
      if (hasBlockEdit || (v.made && v.block)) next.block = v.block;
      it.next = next;
      out.push(it);
    }
    return out.sort((a, b) => begin(a.next) - begin(b.next) || (a.id < b.id ? -1 : 1));
  }

  /* ---------- report ---------- */
  const names = { twin: 'same stops and times', pass: 'overtakes', block: 'same vehicle on two trips', close: 'closer than the smallest interval', gap: 'irregular interval' };
  function summary(edit, group, list, options, stops) {
    const id = (x) => stops[group.stops[x]].id;
    return {
      direction_id: group.direction, stop_ids: group.stops.map((s) => stops[s].id), changed: Object.keys(edit.trips).length, new: edit.made.length,
      interval_check: { stop_id: id(options.row), target_seconds: options.target, tolerance_seconds: options.tolerance, smallest_seconds: options.closest },
      conflicts: list.map((c) => ({ type: names[c.type], trips: c.ids, stop_id: id(c.row), time: hm(c.time), ...(c.gap === undefined ? {} : { interval_seconds: c.gap }), ...(c.before ? { from_the_day_before: c.before } : {}), already_in_the_feed: !c.fresh, dates: c.days.map(Core.fromDay) })),
    };
  }

  /* ---------- typing ---------- */
  // Seconds, or null if the text is not a time.
  function read(text) {
    const m = /^\s*(\d{1,2})[:.]([0-5]\d)(?:[:.]([0-5]\d))?\s*$/.exec(text);
    return m && +m[1] < 48 ? m[1] * 3600 + m[2] * 60 + +(m[3] || 0) : null;
  }
  // 00:10 instead of 24:10 would move a night departure by a day. Returns the time that was probably meant, or null.
  const slip = (old, time) => (old >= 20 * 3600 && time < 6 * 3600 ? time + DAY : old < 6 * 3600 && time >= DAY ? time - DAY : null);

  return Object.freeze({ groups, start, get, only, sameEdit, shift, setTime, reset, discard, profile, dwell, percentAt, journey, copies, generate, check, runs, reference, headways, conflicts, survey, items, summary, read, slip, hm, begin, at, timeAt, MOST, PERCENT, DWELL, DAY });
}));
