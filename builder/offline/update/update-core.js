/* UpdateCore: compares a reviewed timetable with the trips of a GTFS feed, date by date, and plans the approved changes.
   No DOM, no network, no file access. Days are whole numbers (days since 1970), times are seconds, stops are feed positions.

   Rules that keep an update safe:
   - Only dates on which the timetable itself has trips are compared. Other dates can be added only if the feed has exactly
     the same trips of the line on them.
   - Trips with other stops, for example the other direction, are "not compared" and never count as removed.
   - An unclear pair is a conflict for the user. A trip that is only in the feed is reported, and is removed only if approved.
   - Services are never edited, because other lines share them. A trip that changes on some of its dates gets its own service. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UpdateCore = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_SHIFT = 20 * 60, DAY = 86400;

  /* ---------- dates ---------- */
  function toDay(text) {
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(text);
    if (!m) return null;
    const t = Date.UTC(+m[1], m[2] - 1, +m[3]), d = new Date(t);
    return d.getUTCMonth() === m[2] - 1 && d.getUTCDate() === +m[3] ? t / 86400000 : null;
  }
  const fromDay = (day) => new Date(day * 86400000).toISOString().slice(0, 10).replaceAll('-', '');
  const weekday = (day) => (day + 3) % 7; // 0 is Monday
  // rows: {id, days: [7 x 0/1], start, end}; exceptions: {id, day, type}. Returns service -> Set of days.
  function serviceDays(rows, exceptions) {
    const out = new Map();
    for (const r of rows) {
      const set = new Set();
      for (let d = r.start; d <= r.end; d++) if (r.days[weekday(d)]) set.add(d);
      out.set(r.id, set);
    }
    for (const e of exceptions) {
      if (!out.has(e.id)) out.set(e.id, new Set());
      if (e.type === 1) out.get(e.id).add(e.day); else out.get(e.id).delete(e.day);
    }
    return out;
  }
  const sorted = (days) => [...days].sort((a, b) => a - b);
  const sameSet = (a, b) => a.size === b.size && [...a].every((x) => b.has(x));

  /* ---------- does a feed trip have the stops of a timetable trip? ---------- */
  // rows: [{stop, time or null}] for all timetable rows. The trip must serve the rows with a time, in order, and must not
  // stop where the timetable says that this trip does not stop. Returns the positions, 'many' if unclear, or null.
  function fit(rows, stops) {
    const served = rows.map((r, i) => i).filter((i) => rows[i].time !== null), n = served.length, m = stops.length;
    if (!n || n > m) return null;
    let ways = Array.from({ length: m + 1 }, () => 1);
    for (let i = n - 1; i >= 0; i--) {
      const next = new Array(m + 1).fill(0);
      for (let j = m - 1; j >= 0; j--) next[j] = Math.min(2, next[j + 1] + (stops[j] === rows[served[i]].stop ? ways[j + 1] : 0));
      ways = next;
    }
    if (!ways[0]) return null;
    if (ways[0] > 1) return 'many';
    const at = [];
    for (let j = 0; at.length < n; j++) if (stops[j] === rows[served[at.length]].stop) at.push(j);
    // With exactly one way, the first possible positions are the only ones.
    for (let i = 0; i < rows.length; i++) {
      if (rows[i].time !== null) continue;
      const before = served.filter((s) => s < i).length, from = before ? at[before - 1] + 1 : 0, to = before < n ? at[before] : m;
      if (stops.slice(from, to).includes(rows[i].stop)) return null;
    }
    return at;
  }

  /* ---------- times ---------- */
  // A timetable in whole minutes agrees with any second of that minute.
  const agrees = (want, have, exact) => have !== null && (exact ? want === have : Math.floor(want / 60) === Math.floor(have / 60));
  const refTime = (trip, j, last) => (last ? trip.arr[j] ?? trip.dep[j] : trip.dep[j] ?? trip.arr[j]);
  function shiftsOf(update, trip, at) {
    return update.times.map((want, i) => {
      if (agrees(want, trip.dep[at[i]], update.exact) || agrees(want, trip.arr[at[i]], update.exact)) return 0;
      const have = refTime(trip, at[i], i === at.length - 1);
      return update.exact ? want - have : (Math.floor(want / 60) - Math.floor(have / 60)) * 60;
    });
  }
  const hours = (t) => String(Math.floor(t / 3600)).padStart(2, '0') + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0');
  const timed = (trip, at) => at.every((j) => trip.dep[j] !== null || trip.arr[j] !== null);
  const costOf = (shifts) => Math.max(...shifts.map(Math.abs));
  // Moves a whole trip. Stops that the timetable does not list move with their neighbours.
  function move(trip, at, shifts) {
    const arr = [], dep = [];
    let k = 0, estimated = 0;
    for (let j = 0; j < trip.stops.length; j++) {
      while (k < at.length && at[k] < j) k++;
      const put = (t) => {
        if (t === null) return null;
        if (k < at.length && at[k] === j) return t + shifts[k];
        if (k === 0) return t + shifts[0];
        if (k === at.length) return t + shifts[k - 1];
        const a = refTime(trip, at[k - 1], false), b = refTime(trip, at[k], true), part = b > a ? Math.min(1, Math.max(0, (t - a) / (b - a))) : 0;
        return t + Math.round(shifts[k - 1] + (shifts[k] - shifts[k - 1]) * part);
      };
      arr.push(put(trip.arr[j])); dep.push(put(trip.dep[j]));
      if (k > 0 && k < at.length && at[k] !== j && shifts[k - 1] !== shifts[k]) estimated++;
    }
    let last = 0, ok = true;
    for (let j = 0; j < arr.length; j++) for (const t of [arr[j], dep[j]]) if (t !== null) { if (t < last) ok = false; last = t; }
    return { arr, dep, estimated, ok };
  }
  const span = (t) => { const all = [...t.arr, ...t.dep].filter((x) => x !== null); return [Math.min(...all), Math.max(...all)]; };

  /* ---------- comparison ---------- */
  /* updates: [{key, route, days, rows: [{stop, time}], exact, unknown: [names of stops that are not in the feed]}]
     trips: [{id, route, service, stops, arr, dep, headsign, direction, shape, block, refs: [text], frequency}]
     options: {days: service -> Set, range: [first, last], more: boolean, links: {update key: {to: id} or {like: id}}} */
  function compare(updates, trips, { days, range, more = false, links = {} }) {
    const items = new Map(), outside = new Map(), extra = new Set(), beyond = new Set(), scope = new Set();
    for (const u of updates) u.times = u.rows.filter((r) => r.time !== null).map((r) => r.time);
    const byRoute = new Map();
    for (const u of updates) byRoute.set(u.route, [...(byRoute.get(u.route) || []), u]);

    for (const [route, mine] of byRoute) {
      const own = trips.filter((t) => t.route === route), active = new Map(), wanted = new Map();
      for (const t of own) for (const d of days.get(t.service) || []) { if (!active.has(d)) active.set(d, []); active.get(d).push(t); }
      for (const u of mine) for (const d of u.days) { if (d < range[0] || d > range[1]) { beyond.add(d); continue; } if (!wanted.has(d)) wanted.set(d, []); wanted.get(d).push(u); }
      const feedKey = (d) => (active.get(d) || []).map((t) => t.id).sort().join('\n'), wantKey = (d) => wanted.get(d).map((u) => u.key).join('\n');
      const plans = new Map();
      for (const d of wanted.keys()) { const k = feedKey(d); if (!plans.has(k)) plans.set(k, new Map()); plans.get(k).set(wantKey(d), wanted.get(d)); }
      for (const d of active.keys()) {
        const p = wanted.has(d) ? null : plans.get(feedKey(d));
        if (p && p.size === 1) { extra.add(d); if (more) wanted.set(d, [...p.values()][0]); }
      }
      const groups = new Map();
      for (const d of sorted(wanted.keys())) { scope.add(d); const k = wantKey(d) + '\r' + feedKey(d); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(d); }

      const fits = new Map(), fitOf = (u, t) => { const k = u.key + '\n' + t.id; if (!fits.has(k)) fits.set(k, fit(u.rows, t.stops)); return fits.get(k); };
      const add = (kind, u, t, on, rest) => {
        const id = [kind, u ? u.key : '', t ? t.id : '', rest && rest.reason || ''].join('|');
        if (!items.has(id)) items.set(id, { id, kind, route, update: u, trip: t, days: [], notes: [], blocked: '', ...rest });
        items.get(id).days.push(...on);
      };
      for (const on of groups.values()) {
        const U = wanted.get(on[0]), F = active.get(on[0]) || [], openU = new Set(U), openF = new Set(), near = new Map(), twins = new Set();
        for (const t of F) {
          const f = U.map((u) => fitOf(u, t));
          if (f.some((a) => Array.isArray(a) && timed(t, a))) openF.add(t);
          else { if (!outside.has(t)) outside.set(t, { trip: t, days: [], why: f.includes('many') ? 'loop' : f.some(Array.isArray) ? 'untimed' : 'stops' }); outside.get(t).days.push(...on); }
        }
        const cost = (u, t) => { const a = fitOf(u, t); return Array.isArray(a) && timed(t, a) ? costOf(shiftsOf(u, t, a)) : Infinity; };
        const pair = (u, t) => { openU.delete(u); openF.delete(t); const a = fitOf(u, t), s = shiftsOf(u, t, a); add(costOf(s) ? 'changed' : 'same', u, t, on, { at: a, shifts: s }); };
        // 1. The user's own decisions, 2. equal times, 3. clear pairs.
        for (const u of U) { const l = links[u.key]; if (l && l.to) { const t = [...openF].find((x) => x.id === l.to); if (t && cost(u, t) < Infinity) pair(u, t); } }
        for (const u of U) { if (!openU.has(u) || links[u.key]) continue; const t = [...openF].find((x) => cost(u, x) === 0); if (t) pair(u, t); }
        for (const u of openU) near.set(u, links[u.key] ? [] : [...openF].map((t) => [cost(u, t), t]).filter(([c]) => c <= MAX_SHIFT).sort((a, b) => a[0] - b[0]));
        const clear = [];
        for (const [u, l] of near) {
          if (!l.length) continue;
          const [c, t] = l[0], rivals = [...near].filter(([v]) => v !== u).map(([v]) => cost(v, t));
          if ((l.length === 1 || l[1][0] >= 2 * c + 60) && rivals.every((r) => r >= 2 * c + 60)) clear.push([u, t]);
        }
        for (const [u, t] of clear) pair(u, t);
        for (const u of openU) {
          const l = links[u.key], options = near.get(u).filter(([, t]) => openF.has(t)).map(([, t]) => t.id);
          if (u.unknown.length) { add('conflict', u, null, on, { reason: 'stops', options: [], blocked: 'These stops are not in the feed: ' + u.unknown.join(', ') + '. Match the stops first.' }); continue; }
          const other = own.find((t) => { const a = fitOf(u, t); return Array.isArray(a) && timed(t, a) && [DAY, -DAY].some((by) => costOf(shiftsOf({ ...u, times: u.times.map((x) => x + by) }, t, a)) <= 300 && on.some((d) => days.get(t.service).has(d) || days.get(t.service).has(d - by / DAY))); });
          if (other) { add('conflict', u, null, on, { reason: 'midnight', options: [], blocked: 'This looks like trip ' + other.id + ', which the feed counts as ' + hours(refTime(other, 0, false)) + '. Times after midnight belong to the day on which the service started. If it is the same departure, write its times in the same way in the timetable, then compare again.' }); twins.add(other); continue; }
          if (options.length && !l) { add('conflict', u, null, on, { reason: 'pair ' + options.join(), options }); continue; }
          // A new trip copies an existing trip with the same stops.
          const like = own.filter((t) => { const a = fitOf(u, t); return Array.isArray(a) && timed(t, a) && !t.frequency; });
          if (!like.length) { add('conflict', u, null, on, { reason: 'variant', options: [], blocked: own.some((t) => fitOf(u, t) === 'many') ? 'These stops fit the line in more than one way.' : 'No trip of this line in the feed has exactly these stops in this order. New stop orders are not supported.' }); continue; }
          const here = like.filter((t) => F.includes(t)), pool = here.length ? here : like, shapes = new Map();
          for (const t of pool) { const k = t.stops.join() + '|' + t.shape + '|' + t.direction + '|' + t.headsign; shapes.set(k, [...(shapes.get(k) || []), t]); }
          const chosen = l && l.like ? pool.filter((t) => t.id === l.like) : shapes.size === 1 ? pool : [];
          const closest = (list) => [...list].sort((a, b) => cost(u, a) - cost(u, b) || (a.id < b.id ? -1 : 1))[0];
          if (!chosen.length) { add('conflict', u, null, on, { reason: 'like ' + [...shapes.keys()].length, options: [], likes: [...shapes.values()].map((g) => closest(g).id) }); continue; }
          const t = closest(chosen), a = fitOf(u, t);
          add('added', u, null, on, { like: t, at: a, shifts: shiftsOf(u, t, a) });
        }
        for (const t of openF) {
          const twin = F.some((x) => x !== t && x.stops.join() === t.stops.join() && x.dep.join() === t.dep.join());
          add('missing', null, t, on, twin ? { twin } : twins.has(t) ? { midnight: true } : {});
        }
      }
    }

    const list = [...items.values()];
    for (const it of list) {
      it.days = sorted(new Set(it.days));
      const t = it.trip;
      if (it.kind === 'changed' || it.kind === 'added') {
        const base = t || it.like;
        it.next = move(base, it.at, it.shifts);
        if (it.next.estimated) it.notes.push(it.next.estimated === 1 ? 'One stop that the timetable does not list is moved in proportion to its neighbours.' : it.next.estimated + ' stops that the timetable does not list are moved in proportion to their neighbours.');
        if (!it.next.ok) it.blocked = 'The new times would run backwards between stops.';
        if (it.kind === 'added') it.notes.push('Copies the stops, route shape and other details of trip ' + base.id + '.');
      }
      if ((it.kind === 'changed' || it.kind === 'missing') && !it.blocked) {
        const all = days.get(t.service), part = it.days.length < all.size;
        if (part) it.notes.push('On ' + (all.size - it.days.length) + ' other dates this trip stays as it is.');
        if (it.kind === 'missing' && it.twin) it.notes.push('The feed has another trip with the same stops and times.');
        if (it.midnight) it.blocked = 'The timetable seems to contain this departure with times written for another day. Correct the timetable first.';
        else if (t.frequency) it.blocked = 'This trip repeats by frequency (frequencies.txt), which cannot be changed here.';
        else if (t.refs.length && (part || it.kind === 'missing')) it.blocked = 'Other files refer to this trip (' + t.refs.join(', ') + '), so it cannot be removed or changed on only some of its dates.';
        else if (t.refs.length) it.notes.push('Other files refer to this trip (' + t.refs.join(', ') + '). Check them after the update.');
      }
    }
    const order = { conflict: 0, changed: 1, added: 2, missing: 3, same: 4 }, start = (it) => (it.update ? it.update.times[0] : refTime(it.trip, 0, false));
    list.sort((a, b) => order[a.kind] - order[b.kind] || start(a) - start(b) || (a.id < b.id ? -1 : 1));
    return { items: list, outside: [...outside.values()], scope: sorted(scope), more: sorted(extra), beyond: sorted(beyond) };
  }
  // Changes if anything that the user saw changes. An approval counts only for exactly this content.
  const stamp = (it) => JSON.stringify([it.id, it.days, it.next ? [it.next.arr, it.next.dep] : null, it.trip ? [it.trip.service, it.trip.arr, it.trip.dep] : null, it.like ? it.like.id : null, it.blocked, it.notes]);

  /* ---------- plan ---------- */
  // Approved items -> what happens to each trip, new trips and new services.
  function plan(approved, { days, weekly, mates = [] }) {
    const touched = new Map(), services = [], made = new Map(), result = { trips: {}, added: [], services, expect: {}, cleared: [] };
    const problem = approved.find((it) => it.blocked || !['changed', 'added', 'missing'].includes(it.kind));
    if (problem) throw Error('An item that cannot be applied was approved.');
    // The same set of days always gives the same service. Existing rows are never changed.
    function serviceFor(from, set) {
      const all = days.get(from);
      if (sameSet(all, set)) return from;
      const key = from + '|' + sorted(set).join();
      if (!made.has(key)) {
        const without = sorted(all).filter((d) => !set.has(d)), inside = [...set].every((d) => all.has(d));
        const minus = inside && weekly.has(from) && without.length < set.size;
        made.set(key, '*' + made.size);
        services.push({ key: made.get(key), from, minus, days: minus ? without : sorted(set) });
      }
      return made.get(key);
    }
    for (const it of approved) {
      if (it.kind === 'added') continue;
      if (!touched.has(it.trip)) touched.set(it.trip, { taken: new Set(), variants: [] });
      const r = touched.get(it.trip);
      for (const d of it.days) { if (r.taken.has(d) || !days.get(it.trip.service).has(d)) throw Error('Two approved changes overlap.'); r.taken.add(d); }
      if (it.kind === 'changed') r.variants.push({ days: new Set(it.days), arr: it.next.arr, dep: it.next.dep });
    }
    const running = []; // Every new or moved run, for the vehicle check.
    for (const [t, r] of touched) {
      result.expect[t.id] = proof(t);
      const keep = new Set([...days.get(t.service)].filter((d) => !r.taken.has(d)));
      const variants = r.variants.sort((a, b) => b.days.size - a.days.size);
      if (keep.size) result.trips[t.id] = { service: serviceFor(t.service, keep) };
      else if (variants.length) { const v = variants.shift(); result.trips[t.id] = { service: serviceFor(t.service, v.days), arr: v.arr, dep: v.dep }; running.push({ at: result.trips[t.id], trip: t, id: t.id, days: v.days, span: span(v) }); } else result.trips[t.id] = { drop: true };
      for (const v of variants) { const n = { like: t.id, service: serviceFor(t.service, v.days), arr: v.arr, dep: v.dep }; result.added.push(n); running.push({ at: n, trip: t, id: '', days: v.days, span: span(v) }); }
      if (keep.size) running.push({ at: null, trip: t, id: t.id, days: keep, span: span(t) });
    }
    for (const it of approved) {
      if (it.kind !== 'added') continue;
      result.expect[it.like.id] = proof(it.like);
      // A new trip has no vehicle block, because nobody has planned a vehicle for it.
      result.added.push({ like: it.like.id, service: serviceFor(it.like.service, new Set(it.days)), arr: it.next.arr, dep: it.next.dep, noBlock: true, fresh: true });
    }
    // A moved trip must not overlap another trip of the same vehicle block.
    const still = mates.filter((m) => !result.trips[m.id]).map((m) => ({ id: m.id, block: m.block, days: days.get(m.service), span: m.span }));
    for (const a of running) {
      if (!a.at || !a.trip.block) continue;
      const others = [...still.filter((m) => m.block === a.trip.block), ...running.filter((b) => b !== a && b.trip.block === a.trip.block && !(b.at && b.at.noBlock))];
      if (others.some((b) => a.span[0] < b.span[1] && b.span[0] < a.span[1] && [...a.days].some((d) => b.days.has(d)))) { a.at.noBlock = true; result.cleared.push(a.trip.id); }
    }
    return result;
  }
  const proof = (t) => JSON.stringify([t.route, t.service, t.stops, t.arr, t.dep]);

  /* ---------- check of the finished feed ---------- */
  // Compares every service day of the lines: the new feed must equal the old feed plus exactly the approved changes.
  function verify(approved, before, after) {
    const runs = (feed) => {
      const out = new Map();
      for (const t of feed.trips) for (const d of feed.days.get(t.service) || []) { if (!out.has(d)) out.set(d, new Map()); const m = out.get(d), k = signature(t); m.set(k, (m.get(k) || 0) + 1); }
      return out;
    };
    const signature = (t, times = t) => JSON.stringify([t.route, t.stops, times.arr, times.dep, t.headsign, t.direction, t.shape]);
    const want = runs(before), have = runs(after);
    const change = (d, k, by) => { if (!want.has(d)) want.set(d, new Map()); const m = want.get(d), n = (m.get(k) || 0) + by; if (n) m.set(k, n); else m.delete(k); };
    for (const it of approved) for (const d of it.days) {
      if (it.trip) change(d, signature(it.trip), -1);
      if (it.next) change(d, signature(it.trip || it.like, it.next), 1);
    }
    const wrong = [];
    for (const d of new Set([...want.keys(), ...have.keys()])) {
      const a = want.get(d) || new Map(), b = have.get(d) || new Map();
      if (a.size !== b.size || [...a].some(([k, n]) => b.get(k) !== n)) wrong.push(d);
    }
    return { days: want.size, wrong: sorted(wrong) };
  }

  return Object.freeze({ toDay, fromDay, weekday, serviceDays, fit, move, shiftsOf, compare, stamp, plan, proof, verify, span, sorted, refTime, MAX_SHIFT });
}));
