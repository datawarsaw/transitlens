/* UpdateCore: compares a reviewed timetable with the trips of a GTFS feed, date by date, and plans the approved changes.
   No DOM, no network, no file access. Days are whole numbers (days since 1970), times are seconds, stops are feed positions.

   Rules that keep an update safe:
   - Only dates on which the timetable itself has trips are compared. Other dates can be added only if the feed has exactly
     the same trips of the line on them.
   - Trips with other stops, for example the other direction, are "not compared" and never count as removed.
   - An unclear pair is a conflict for the user. A trip that is only in the feed is reported, and is removed only if approved.
   - Services are never edited, because other lines share them. A trip that changes on some of its dates gets its own service.
   - A stop that the feed does not have is added only after the user has confirmed it, and only to approved departures.
   - Existing shapes are never edited. A trip that leaves its shape for a new stop gets a copy with a detour.
   - A time that neither the timetable nor the feed states is an estimate, and is marked as one everywhere. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.UpdateCore = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MAX_SHIFT = 20 * 60, DAY = 86400;
  const METRE = 111320, NEAR = 50, CLEAR = 100, FASTEST = 150; // metres per degree, metres, metres, km/h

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
    const arr = [], dep = [], est = [];
    let k = 0;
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
      est.push(at[k] !== j && (arr[j] !== trip.arr[j] || dep[j] !== trip.dep[j]));
    }
    return { arr, dep, est, estimated: est.filter(Boolean).length, ok: forward(arr, dep) };
  }
  function forward(arr, dep) {
    let last = 0;
    for (let j = 0; j < arr.length; j++) for (const t of [arr[j], dep[j]]) if (t !== null) { if (t < last) return false; last = t; }
    return true;
  }
  const span = (t) => { const all = [...t.arr, ...t.dep].filter((x) => x !== null); return [Math.min(...all), Math.max(...all)]; };

  /* ---------- positions ---------- */
  const placed = (s) => Boolean(s) && Boolean(s.lat) && Boolean(s.lon);
  const metres = (a, b) => Math.hypot((a.lat - b.lat) * METRE, (a.lon - b.lon) * METRE * Math.cos((+a.lat + +b.lat) * Math.PI / 360));
  const coordinate = (text, max) => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(text) && Math.abs(+text) <= max;
  // Is this a stop that may be added to the feed? stops: all stops of the feed.
  function checkStop(stop, stops) {
    const problems = [], warnings = [], plain = (id) => id.toLowerCase().replace(/^0+(?=.)/, '');
    if (!stop.id || stop.id !== stop.id.trim() || /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/.test(stop.id)) problems.push('The stop ID is empty or contains spaces or signs that cannot be seen.');
    else if (/^TMP\d+$/i.test(stop.id)) problems.push('The ID ' + stop.id + ' is temporary. Give the stop its real ID in the timetable.');
    else {
      const twin = stops.find((s) => s.id === stop.id) || stops.find((s) => plain(s.id) === plain(stop.id));
      if (twin) problems.push(twin.id === stop.id ? 'The ID ' + stop.id + ' is already used in the feed.' : 'The feed has the ID ' + twin.id + ' (' + twin.name + '), which differs only in zeros at the start or in capital letters. Match the stop, or give it another ID.');
    }
    if (!stop.name.trim()) problems.push('The stop has no name.');
    if (!coordinate(stop.lat, 90) || !coordinate(stop.lon, 180) || (+stop.lat === 0 && +stop.lon === 0)) problems.push('The stop has no valid position.');
    else {
      const near = stops.filter((s) => s.type === '0' && placed(s)).map((s) => [metres(s, stop), s]).filter(([d]) => d <= CLEAR).sort((a, b) => a[0] - b[0]).slice(0, 3);
      if (near.length) warnings.push('The feed already has a stop close to this position: ' + near.map(([d, s]) => s.id + ' ' + s.name + ' (' + Math.round(d) + ' m)').join(', ') + '. Check that this is not the same stop.');
    }
    return { problems, warnings };
  }
  const mix = (a, b, t) => (t <= 0 ? [+a.lat, +a.lon] : t >= 1 ? [+b.lat, +b.lon] : [+a.lat + (b.lat - a.lat) * t, +a.lon + (b.lon - a.lon) * t]);
  const foot = (points) => {
    const wide = Math.cos(points[0].lat * Math.PI / 180) * METRE, x = points.map((p) => (p.lon - points[0].lon) * wide), y = points.map((p) => (p.lat - points[0].lat) * METRE);
    // The nearest place on segment k, not before min and not after max: [share of the segment, squared distance].
    return (k, s, min = 0, max = 1) => {
      const sx = (s.lon - points[0].lon) * wide - x[k], sy = (s.lat - points[0].lat) * METRE - y[k], dx = x[k + 1] - x[k], dy = y[k + 1] - y[k], long = dx * dx + dy * dy;
      const t = Math.min(max, Math.max(min, long ? (sx * dx + sy * dy) / long : 0));
      return [t, (dx * t - sx) ** 2 + (dy * t - sy) ** 2];
    };
  };
  // Finds the stops of a trip along its shape, in order, with the smallest total distance: [{k: segment, t: share of it}].
  // A shape may pass a place twice, so the nearest point alone is not enough.
  function along(points, stops) {
    if (!points || points.length < 2 || stops.length * points.length > 4e6 || !stops.every(placed)) return null;
    const near = foot(points), steps = [];
    let last = null;
    for (const s of stops) {
      const now = [];
      let low = last ? Infinity : 0, lowAt = -1;
      for (let k = 0; k < points.length - 1; k++) {
        const [t, d] = near(k, s);
        let best = { cost: low + d, t, prev: lowAt };
        if (last) { const [t2, d2] = near(k, s, last[k].t); if (last[k].cost + d2 < best.cost) best = { cost: last[k].cost + d2, t: t2, prev: k }; if (last[k].cost < low) { low = last[k].cost; lowAt = k; } }
        now.push(best);
      }
      steps.push(now); last = now;
    }
    let k = 0;
    last.forEach((x, i) => { if (x.cost < last[k].cost) k = i; });
    const out = [];
    for (let i = steps.length - 1; i >= 0; i--) { out.unshift({ k, t: steps[i][k].t }); k = steps[i][k].prev; }
    return out;
  }
  // The part of a shape between two places on it.
  function cut(points, a, b) {
    const out = [mix(points[a.k], points[a.k + 1], a.t)];
    for (let k = a.k + 1; k <= b.k; k++) out.push(mix(points[k], points[k], 0));
    out.push(mix(points[b.k], points[b.k + 1], b.t));
    return out.filter((p, i) => !i || p[0] !== out[i - 1][0] || p[1] !== out[i - 1][1]);
  }
  // list: [{place, fresh}] in the new order. New stops up to NEAR metres from the shape do not change it. For others, the shape
  // goes straight to the stop and back to where it left, so every old point stays. There are no roads here to follow.
  function reshape(from, points, list) {
    const at = along(points, list.filter((x) => !x.fresh).map((x) => x.place));
    if (!at) return null;
    const near = foot(points), n = points.length, dist = points.map((p) => (/^\d+(?:\.\d+)?$/.test(p.dist || '') ? +p.dist : NaN)), measured = dist.every((d, i) => d >= (i ? dist[i - 1] : 0)) && dist[n - 1] > dist[0];
    const long = points.reduce((sum, p, i) => sum + (i ? metres(points[i - 1], p) : 0), 0), unit = measured && long ? (dist[n - 1] - dist[0]) / long : 0; // Distance units for one metre.
    const digits = unit ? Math.min(6, Math.max(0, Math.ceil(-Math.log10(unit)), ...points.map((p) => (p.dist.split('.')[1] || '').length))) : 0, text = (d) => (unit ? d.toFixed(digits) : '');
    const edits = [], next = list.map(() => 0);
    let b = 0, low = { k: 0, t: 0 };
    list.forEach(({ place, fresh }, i) => {
      if (!fresh) { low = at[b++]; return; }
      const high = b < at.length ? at[b] : { k: n - 2, t: 1 };
      let best = null;
      for (let k = low.k; k <= high.k; k++) { const [t, d] = near(k, place, k === low.k ? low.t : 0, k === high.k ? Math.max(high.t, k === low.k ? low.t : 0) : 1); if (!best || d < best.d) best = { k, t, d }; }
      const far = Math.sqrt(best.d), before = edits.at(-1);
      const how = far <= NEAR && !(before && before.how === 'last') ? 'near' : b === 0 && edits.every((e) => e.how === 'first') ? 'first' : b === at.length ? 'last' : 'side';
      if (how === 'near' || how === 'side') low = { k: best.k, t: best.t };
      edits.push({ i, place, how, far, k: best.k, t: best.t });
    });
    const straight = [], link = (a, b) => straight.push([a, b].map((p) => ({ lat: +p.lat, lon: +p.lon }))); // Lines to new stops. They are not roads.
    const out = [], put = (lat, lon, d) => out.push({ lat: String(lat), lon: String(lon), dist: text(d) }), ahead = edits.filter((e) => e.how === 'first'), tail = edits.filter((e) => e.how === 'last'), inside = edits.filter((e) => e.how === 'near' || e.how === 'side');
    const point = (p) => ({ lat: p[0], lon: p[1] }), short = (x) => String(+x.toFixed(6));
    let gain = 0, run = dist[0];
    ahead.forEach((e, i) => { put(e.place.lat, e.place.lon, run); next[e.i] = run; const to = i + 1 < ahead.length ? ahead[i + 1].place : points[0], step = metres(e.place, to) * unit; link(e.place, to); e.gain = step; run += step; e.long = step; });
    gain = run - dist[0];
    for (let p = 0; p < n; p++) {
      put(points[p].lat, points[p].lon, dist[p] + gain);
      for (const e of inside) {
        if (e.k !== p) continue;
        const place = point(mix(points[p], points[p + 1], e.t)), base = dist[p] + (dist[p + 1] - dist[p]) * e.t;
        if (e.how === 'near') { next[e.i] = base + gain; continue; }
        const way = metres(place, e.place), start = metres(place, points[p]) < 1, end = !start && metres(place, points[p + 1]) < 1, [lat, lon] = start ? [points[p].lat, points[p].lon] : end ? [points[p + 1].lat, points[p + 1].lon] : [short(place.lat), short(place.lon)];
        const prev = out.at(-1), leave = start ? dist[p] : end ? dist[p + 1] : base;
        if (prev.lat !== lat || prev.lon !== lon) put(lat, lon, leave + gain);
        next[e.i] = leave + gain + way * unit;
        put(e.place.lat, e.place.lon, next[e.i]); link({ lat, lon }, e.place);
        e.gain = 2 * way * unit; gain += e.gain;
        if (!end) put(lat, lon, leave + gain);
      }
    }
    run = dist[n - 1] + gain;
    tail.forEach((e, i) => { const back = i ? tail[i - 1].place : points[n - 1]; link(back, e.place); run += metres(back, e.place) * unit; put(e.place.lat, e.place.lon, run); next[e.i] = run; });
    // For stop_times.txt: the distance at new stops, and what old stops have to add.
    const distance = list.map((x, i) => (x.fresh ? { at: text(next[i]) } : { add: edits.reduce((sum, e) => sum + (e.i < i && e.gain ? e.gain : 0), 0), digits }));
    const away = edits.filter((e) => e.how !== 'near');
    return { distance, shape: away.length ? { key: 'new ' + JSON.stringify([from, edits.map((e) => [e.how, e.k, +e.t.toFixed(6), e.place.lat, e.place.lon])]), from, points: out, straight } : null, far: Math.max(0, ...away.map((e) => e.far)) };
  }

  /* ---------- new stops in a trip ---------- */
  // Puts the new stops between the listed neighbours of the timetable. If the feed has more stops there, the shortest way decides,
  // but only if it is clearly the shortest. Otherwise the user chooses the stop before it.
  function insert(it, base, { stops, shapes, choices }) {
    const n = it.next, u = it.update, stop = (s) => stops[s] || { name: '?', lat: '', lon: '' }, name = (s) => stop(s).name, block = (text) => { it.blocked = it.blocked || text; };
    for (const k of ['stops', 'from', 'arr', 'dep', 'est']) n[k] = [...n[k]];
    let least = 0;
    for (const f of u.fresh) {
      const lo = Math.max(least, f.rank ? n.from.indexOf(it.at[f.rank - 1]) + 1 : 0), hi = f.rank < it.at.length ? n.from.indexOf(it.at[f.rank]) : n.stops.length, last = u.exact ? f.time : Math.floor(f.time / 60) * 60 + 59;
      const before = (s) => { for (let j = s - 1; j >= 0; j--) if (n.dep[j] !== null || n.arr[j] !== null) return n.dep[j] ?? n.arr[j]; return 0; };
      const after = (s) => { for (let j = s; j < n.stops.length; j++) if (n.dep[j] !== null || n.arr[j] !== null) return n.arr[j] ?? n.dep[j]; return Infinity; };
      const options = [];
      for (let s = lo; s <= hi; s++) {
        const a = s > 0 ? stop(n.stops[s - 1]) : null, b = s < n.stops.length ? stop(n.stops[s]) : null, me = stop(f.stop);
        const extra = [a, b].some((x) => x && !placed(x)) ? NaN : (a ? metres(a, me) : 0) + (b ? metres(me, b) : 0) - (a && b ? metres(a, b) : 0);
        options.push({ slot: s, after: s > 0 ? n.stops[s - 1] : -1, before: s < n.stops.length ? n.stops[s] : -1, extra: Number.isNaN(extra) ? null : Math.round(extra), fits: before(s) <= last && after(s) >= f.time });
      }
      const ranked = options.filter((o) => o.extra !== null).sort((a, b) => a.extra - b.extra || a.slot - b.slot), wish = options.find((o) => o.after === choices[f.stop]), best = ranked[0] || options[0], rival = ranked.slice(1).find((o) => o.fits);
      const clear = options.length === 1 || Boolean(wish) || (ranked.length === options.length && best.fits && (!rival || rival.extra - best.extra >= CLEAR)), use = wish || best;
      if (!clear) block('The place of the new stop ' + name(f.stop) + ' is not clear, because the feed has more stops there. Choose the stop before it under New stops.');
      // A timetable in whole minutes allows any second of that minute.
      const time = u.exact ? f.time : Math.min(last, Math.max(f.time, before(use.slot)));
      n.stops.splice(use.slot, 0, f.stop); n.from.splice(use.slot, 0, -1); n.arr.splice(use.slot, 0, time); n.dep.splice(use.slot, 0, time); n.est.splice(use.slot, 0, false);
      n.put.push({ stop: f.stop, after: use.after, before: use.before, options, clear });
      if (!n.added.some((s) => s.stop === f.stop)) n.added.push({ stop: f.stop, id: stop(f.stop).id, name: name(f.stop), lat: stop(f.stop).lat, lon: stop(f.stop).lon });
      least = use.slot + 1;
      it.notes.push(use.after < 0 ? 'The trip now starts at ' + name(f.stop) + ', the new stop, at ' + hours(time) + '. The headsign and the boarding rules are copied, so check them.'
        : use.before < 0 ? 'The trip now ends at ' + name(f.stop) + ', the new stop, at ' + hours(time) + '. The headsign and the boarding rules are copied, so check them.'
          : 'Adds the new stop ' + name(f.stop) + ' between ' + name(use.after) + ' and ' + name(use.before) + ' at ' + hours(time) + '.');
    }
    n.ok = forward(n.arr, n.dep);
    if (!n.ok) block('With the new stop, times would run backwards between stops.');
    n.stops.forEach((s, j) => {
      if (n.from[j] >= 0) return;
      for (const [a, b] of [[j - 1, j], [j, j + 1]]) {
        if (a < 0 || b >= n.stops.length || !placed(stop(n.stops[a])) || !placed(stop(n.stops[b]))) continue;
        const start = n.dep[a] ?? n.arr[a], end = n.arr[b] ?? n.dep[b], way = metres(stop(n.stops[a]), stop(n.stops[b]));
        if (start !== null && end !== null && way / (Math.max(0, end - start) + 60) * 3.6 > FASTEST) block('From ' + name(n.stops[a]) + ' to ' + name(n.stops[b]) + ' it is ' + (way / 1000).toFixed(1) + ' km in ' + Math.round((end - start) / 60) + ' minutes, which is more than ' + FASTEST + ' km/h. Check the position and the times of the new stop.');
      }
    });
    if (base.refs.some((r) => r.startsWith('translations.txt'))) block('translations.txt refers to this trip and may count its stops, so no stop can be added to it.');
    if (!base.shape) { it.notes.push('The feed has no route shape for this trip.'); return; }
    const made = reshape(base.shape, shapes.get(base.shape), n.stops.map((s, j) => ({ place: stop(s), fresh: n.from[j] < 0 })));
    if (!made) { block('The route shape ' + base.shape + ' of this trip cannot be read or compared with its stops, so no stop can be added.'); return; }
    n.along = made.distance; n.shape = made.shape;
    it.notes.push(made.shape ? 'The trip gets a new route shape: a copy of ' + base.shape + ' with a straight line to the new stop, up to ' + Math.round(made.far) + ' m away. It does not follow roads. The old shape stays.' : 'The new stop is at most ' + NEAR + ' m from the route, so the route shape stays as it is.');
  }

  /* ---------- comparison ---------- */
  /* updates: [{key, route, days, rows: [{stop, time, fresh}], exact, unknown: [names of stops that are not in the feed]}]
     fresh marks a confirmed new stop. Its position in options.stops comes after all stops of the feed.
     trips: [{id, route, service, stops, arr, dep, headsign, direction, shape, block, refs: [text], frequency}]
     options: {days: service -> Set, range: [first, last], more: boolean, links: {update key: {to: id} or {like: id}},
     stops: [{id, name, lat, lon}], shapes: id -> [{lat, lon, dist}], choices: {new stop: the stop before it, or -1}} */
  function compare(updates, trips, { days, range, more = false, links = {}, stops = [], shapes = new Map(), choices = {} }) {
    const items = new Map(), outside = new Map(), extra = new Set(), beyond = new Set(), scope = new Set();
    for (const u of updates) {
      u.base = u.rows.filter((r) => !r.fresh); u.fresh = []; u.times = [];
      for (const r of u.rows) if (r.time !== null) { if (r.fresh) u.fresh.push({ stop: r.stop, time: r.time, rank: u.times.length }); else u.times.push(r.time); }
      u.first = (u.rows.find((r) => r.time !== null) || { time: 0 }).time;
    }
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

      const fits = new Map(), fitOf = (u, t) => { const k = u.key + '\n' + t.id; if (!fits.has(k)) fits.set(k, u.fresh.length && u.times.length < 2 ? null : fit(u.base, t.stops)); return fits.get(k); };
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
        const pair = (u, t) => { openU.delete(u); openF.delete(t); const a = fitOf(u, t), s = shiftsOf(u, t, a); add(costOf(s) || u.fresh.length ? 'changed' : 'same', u, t, on, { at: a, shifts: s }); };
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
          if (u.unknown.length) { add('conflict', u, null, on, { reason: 'stops', options: [], blocked: 'These stops are not in the feed: ' + u.unknown.join(', ') + '. Match the stops, or confirm them as new stops first.' }); continue; }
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
        it.next = { ...move(base, it.at, it.shifts), stops: base.stops, from: base.stops.map((_, j) => j), put: [], added: [], shape: null, along: null };
        // Nothing states the time of an unlisted stop in a new departure, even if it equals the copied one.
        if (it.kind === 'added') it.next.est = base.stops.map((_, j) => !it.at.includes(j) && (it.next.arr[j] !== null || it.next.dep[j] !== null));
        if (it.update.fresh.length) insert(it, base, { stops, shapes, choices });
        it.next.estimated = it.next.est.filter(Boolean).length;
        if (it.next.estimated) it.notes.push(it.next.estimated === 1 ? 'The timetable does not list one of the stops. Its new time is an estimate from the neighbouring stops.' : 'The timetable does not list ' + it.next.estimated + ' of the stops. Their new times are estimates from the neighbouring stops.');
        if (!it.next.ok) it.blocked = it.blocked || 'The new times would run backwards between stops.';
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
    const order = { conflict: 0, changed: 1, added: 2, missing: 3, same: 4 }, start = (it) => (it.update ? it.update.first : refTime(it.trip, 0, false));
    list.sort((a, b) => order[a.kind] - order[b.kind] || start(a) - start(b) || (a.id < b.id ? -1 : 1));
    return { items: list, outside: [...outside.values()], scope: sorted(scope), more: sorted(extra), beyond: sorted(beyond) };
  }
  // Changes if anything that the user saw changes. An approval counts only for exactly this content.
  const stamp = (it) => JSON.stringify([it.id, it.days, it.next ? [it.next.arr, it.next.dep, it.next.stops, it.next.est, it.next.added, it.next.shape && it.next.shape.key, it.next.block === undefined ? null : it.next.block] : null, it.trip ? [it.trip.service, it.trip.arr, it.trip.dep, it.trip.block || ''] : null, it.like ? it.like.id : null, it.blocked, it.notes]);

  /* ---------- plan ---------- */
  // Approved items -> what happens to each trip, new trips and new services.
  function plan(approved, { days, weekly, mates = [] }) {
    const touched = new Map(), services = [], made = new Map(), result = { trips: {}, added: [], services, expect: {}, cleared: [], stops: [], shapes: [] };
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
    const version = (it) => {
      const { arr, dep, est, put, stops, from, along, shape, added } = it.next;
      for (const s of added) if (!result.stops.some((x) => x.stop === s.stop)) result.stops.push(s);
      if (shape && !result.shapes.some((x) => x.key === shape.key)) result.shapes.push(shape);
      return { item: it.id, arr, dep, est, ...(it.next.edit ? { edit: true, manual: it.next.manual } : {}), ...(it.next.exact ? { exact: true } : {}), ...(it.next.block !== undefined ? { block: it.next.block } : {}), ...(put.length || it.next.edit ? { stops, from, along, shape: shape ? shape.key : null } : {}) };
    };
    for (const it of approved) {
      if (it.kind === 'added') continue;
      if (!touched.has(it.trip)) touched.set(it.trip, { taken: new Set(), variants: [] });
      const r = touched.get(it.trip);
      for (const d of it.days) { if (r.taken.has(d) || !days.get(it.trip.service).has(d)) throw Error('Two approved changes overlap.'); r.taken.add(d); }
      if (it.kind === 'changed') r.variants.push({ days: new Set(it.days), ...version(it) });
    }
    const running = []; // Every new or moved run, for the vehicle check.
    for (const [t, r] of touched) {
      result.expect[t.id] = proof(t);
      const keep = new Set([...days.get(t.service)].filter((d) => !r.taken.has(d)));
      const variants = r.variants.sort((a, b) => b.days.size - a.days.size);
      if (keep.size) result.trips[t.id] = { service: serviceFor(t.service, keep) };
      else if (variants.length) { const v = variants.shift(); result.trips[t.id] = { ...v, days: undefined, service: serviceFor(t.service, v.days) }; running.push({ at: result.trips[t.id], trip: t, id: t.id, days: v.days, span: span(v) }); } else result.trips[t.id] = { drop: true };
      for (const v of variants) { const n = { ...v, days: undefined, like: t.id, service: serviceFor(t.service, v.days) }; result.added.push(n); running.push({ at: n, trip: t, id: '', days: v.days, span: span(v) }); }
      if (keep.size) running.push({ at: null, trip: t, id: t.id, days: keep, span: span(t) });
    }
    for (const it of approved) {
      if (it.kind !== 'added') continue;
      result.expect[it.like.id] = proof(it.like);
      // A new trip has no vehicle block unless one was explicitly assigned.
      const v = version(it);
      result.added.push({ ...v, like: it.like.id, service: serviceFor(it.like.service, new Set(it.days)), ...(v.block !== undefined ? { noBlock: v.block === '' } : { noBlock: true }), fresh: true });
    }
    // A moved trip must not overlap another trip of the same vehicle block (unless block was explicitly managed in Vehicle Blocks).
    const still = mates.filter((m) => !result.trips[m.id]).map((m) => ({ id: m.id, block: m.block, days: days.get(m.service), span: m.span }));
    for (const a of running) {
      if (!a.at || a.at.block !== undefined || !a.trip.block) continue;
      const others = [...still.filter((m) => m.block === a.trip.block), ...running.filter((b) => b !== a && b.trip.block === a.trip.block && !(b.at && b.at.noBlock))];
      if (others.some((b) => a.span[0] < b.span[1] && b.span[0] < a.span[1] && [...a.days].some((d) => b.days.has(d)))) { a.at.noBlock = true; result.cleared.push(a.trip.id); }
    }
    result.stops.sort((a, b) => a.stop - b.stop);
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
    const signature = (t, times = t) => JSON.stringify([t.route, times.stops || t.stops, times.arr, times.dep, t.headsign, t.direction, times !== t && times.shape ? times.shape.key : t.shape]);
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
    // Check block_id integrity whenever any approved item explicitly specifies a block assignment.
    if (approved.some((it) => it.next && it.next.block !== undefined)) {
      const blockRuns = (feed, blockFor) => {
        const out = new Map();
        for (const t of feed.trips) for (const d of feed.days.get(t.service) || []) { if (!out.has(d)) out.set(d, new Map()); const m = out.get(d), k = JSON.stringify([signature(t), blockFor(t)]); m.set(k, (m.get(k) || 0) + 1); }
        return out;
      };
      const wantB = blockRuns(before, (t) => t.block || ''), haveB = blockRuns(after, (t) => t.block || '');
      const changeB = (d, k, by) => { if (!wantB.has(d)) wantB.set(d, new Map()); const m = wantB.get(d), n = (m.get(k) || 0) + by; if (n) m.set(k, n); else m.delete(k); };
      for (const it of approved) for (const d of it.days) {
        if (it.trip) changeB(d, JSON.stringify([signature(it.trip), it.trip.block || '']), -1);
        if (it.next) { const blk = it.next.block !== undefined ? it.next.block : (it.trip ? (it.trip.block || '') : ''); changeB(d, JSON.stringify([signature(it.trip || it.like, it.next), blk]), 1); }
      }
      for (const d of new Set([...wantB.keys(), ...haveB.keys()])) {
        const a = wantB.get(d) || new Map(), b = haveB.get(d) || new Map();
        if (a.size !== b.size || [...a].some(([k, n]) => b.get(k) !== n)) wrong.push(d);
      }
    }
    return { days: want.size, wrong: sorted(new Set(wrong)) };
  }

  /* ---------- before and after ---------- */
  // use(item) says whether the change of an item counts. Without it, "after" is what the feed has now.
  function versions(items, use) {
    const out = [];
    for (const it of items) {
      if (it.kind === 'conflict') continue;
      const on = it.kind !== 'same' && use(it);
      if (it.kind === 'added' && !on) continue;
      out.push({ item: it, on, before: it.trip, after: it.kind === 'missing' && on ? null : on ? it.next : it.trip });
    }
    return out;
  }
  // The rows of one departure in both versions. New stops have no "before", removed stops and departures have no "after".
  // j is the position in the new version, or -1.
  function lined({ before, after, on, item }) {
    const plain = before && { stops: before.stops, from: before.stops.map((_, j) => j) }, order = after && after.from ? after : plain;
    const rows = order.stops.map((stop, j) => {
      const b = before && order.from[j] >= 0 ? order.from[j] : -1, at = (t, i) => ({ arr: t.arr[i], dep: t.dep[i] }), old = b >= 0 ? at(before, b) : null, now = after ? at(after, j) : null, last = j === order.stops.length - 1;
      const time = (x) => (x ? (last ? x.arr ?? x.dep : x.dep ?? x.arr) : null);
      return { stop, j, k: b, old, now, before: time(old), after: time(now), fresh: order.from[j] < 0, state: !now ? 'removed' : !old ? 'new' : old.arr !== now.arr || old.dep !== now.dep ? 'changed' : 'same', estimated: Boolean(on && now && item.next && item.next.est[j]) };
    });
    // A stop that ../route has taken out stays visible after the stop that was before it.
    if (before && after && after.from) before.stops.forEach((stop, k) => {
      if (after.from.includes(k)) return;
      const old = { arr: before.arr[k], dep: before.dep[k] };
      rows.splice(k ? rows.findIndex((r) => r.k === k - 1) + 1 : 0, 0, { stop, j: -1, k, old, now: null, before: k === before.stops.length - 1 ? old.arr ?? old.dep : old.dep ?? old.arr, after: null, fresh: false, state: 'removed', estimated: false });
    });
    return rows;
  }
  // One column for each departure and one row for each stop. Departures with other stops in between share the rows they can.
  function grid(items, use) {
    const rows = [], columns = versions(items, use).map((v) => {
      const cells = new Map();
      let p = -1;
      for (const c of lined(v)) {
        let at = rows.findIndex((r, i) => i > p && r.stop === c.stop);
        if (at < 0) { at = p + 1; rows.splice(at, 0, { stop: c.stop }); }
        cells.set(rows[at], c); p = at;
      }
      return { item: v.item, on: v.on, cells };
    });
    return { stops: rows.map((r) => r.stop), columns: columns.map((c) => ({ ...c, cells: rows.map((r) => c.cells.get(r) || null) })) };
  }
  // Segments and stops for the map. A segment is dropped only if no shown departure uses it any more.
  function route(items, use, { stops, shapes }) {
    const segments = new Map(), seen = new Map(), known = new Map();
    const legs = (list, shape, points) => {
      const key = shape + '\n' + list.join();
      if (!known.has(key)) { const at = along(points, list.map((s) => stops[s])); known.set(key, list.slice(1).map((s, i) => (at ? cut(points, at[i], at[i + 1]) : /* no shape */ [list[i], s].filter((x) => placed(stops[x])).map((x) => [+stops[x].lat, +stops[x].lon])))); }
      return known.get(key);
    };
    // Which parts of a line are only straight connectors: all of it without a shape, or the way to a new stop.
    const links = (line, points, lines) => line.slice(1).map((p, i) => !points || lines.some((l) => { const near = foot(l); return [line[i], p].every(([lat, lon]) => near(0, { lat, lon })[1] < 1); }));
    const walk = (list, shape, points, side, lines = []) => {
      const routed = points && along(points, list.map((s) => stops[s])) ? points : null;
      legs(list, shape, points).forEach((line, i) => {
        const key = list[i] + '|' + list[i + 1];
        if (!segments.has(key)) segments.set(key, { from: list[i], to: list[i + 1], points: line, straight: links(line, routed, lines), before: false, after: false, retimed: false });
        const s = segments.get(key);
        s[side] = true; if (side === 'after') { s.points = line; s.straight = links(line, routed, lines); }
      });
      for (const s of list) { if (!seen.has(s)) seen.set(s, { stop: s, before: false, after: false, retimed: false }); seen.get(s)[side] = true; }
    };
    for (const v of versions(items, use)) {
      const t = v.item.trip || v.item.like;
      if (v.before) walk(v.before.stops, v.before.shape, shapes.get(v.before.shape), 'before');
      if (v.after) { const made = v.after !== v.before && v.after.shape; walk(v.after.stops, made ? made.key : t.shape, made ? made.points : shapes.get(t.shape), 'after', made ? made.straight : []); }
      const cells = lined(v);
      cells.forEach((c, j) => {
        if (c.state === 'changed') seen.get(c.stop).retimed = true;
        const p = cells[j - 1];
        if (p && p.old && p.now && c.old && c.now && c.before !== null && p.before !== null && c.before - p.before !== c.after - p.after) segments.get(p.stop + '|' + c.stop).retimed = true;
      });
    }
    const state = (x) => (!x.before ? 'new' : !x.after ? 'dropped' : 'kept');
    return { segments: [...segments.values()].map(({ from, to, points, straight, retimed, ...x }) => ({ from, to, points, straight, retimed, state: state(x) })), stops: [...seen.values()].map((x) => ({ stop: x.stop, state: state(x) === 'kept' && x.retimed ? 'retimed' : state(x) })) };
  }

  /* ---------- report ---------- */
  // "after", trips, services, shapes and dates of approved changes come from the finished ZIP (done.applied), not from the plan.
  function report({ feed, timetable, updated, result, items, done, routes, stops, edit, studio, blocks }) {
    const hm = (t) => (t === null || t === undefined ? '–' : hours(t)), full = (t) => (t === null ? '' : hours(t) + ':' + String(t % 60).padStart(2, '0')), id = (s) => stops[s].id;
    const row = (it) => ({ type: it.kind, line: routes[it.route].id, timetable_trip: it.update ? it.update.key : null, feed_trip: it.trip ? it.trip.id : null, based_on: it.like ? it.like.id : null, dates: it.days.map(fromDay), before: it.trip ? it.trip.dep.map(hm) : null, after: it.next ? it.next.dep.map(hm) : null, notes: it.notes });
    const names = new Map(stops.map((s) => [s.id, s.name]));
    let estimated = 0;
    const applied = (it) => {
      const w = done.applied.find((a) => a.item === it.id), gone = it.kind === 'missing';
      const written = { trip_id: w.trip, service_id: w.service, shape_id: w.shape, ...(blocks || (it.next && it.next.block !== undefined) ? { block_id: w.block ?? '' } : {}), other_dates: w.rest.map(fromDay) };
      const times = lined({ item: it, on: true, before: it.trip, after: gone ? null : it.next }).map((c) => {
        const { j } = c, off = gone || j < 0, now = off ? null : { arrival: full(w.arr[j]), departure: full(w.dep[j]) }, stop = off ? id(c.stop) : w.stops[j];
        if (c.estimated) estimated++;
        return { stop_id: stop, stop_name: names.get(stop), before: c.old && { arrival: full(c.old.arr), departure: full(c.old.dep) }, after: now, change: gone ? 'removed' : off ? 'removed stop' : c.fresh ? (it.edit ? 'added stop' : 'new stop') : it.edit && it.next.moved[j] ? 'moved stop' : it.kind === 'added' ? 'new departure' : c.state === 'changed' ? 'new time' : 'unchanged', estimated: c.estimated, ...(it.edit ? { set_by_hand: !off && it.next.manual[j] } : {}), ...(it.studio ? { set_by: it.next.how[j] || (it.like ? 'copied' : 'feed') } : {}) };
      });
      const pairs = (list) => list.slice(1).map((s, i) => [list[i], s]), old = it.trip ? pairs(it.trip.stops.map(id)) : [], now = gone ? [] : pairs(w.stops), without = (a, b) => a.filter((x) => !b.some((y) => y.join('\n') === x.join('\n')));
      return { ...row(it), dates: gone ? it.days.map(fromDay) : w.days.map(fromDay), after: gone ? null : w.dep.map(hm), written, segments: { new: without(now, old), dropped: without(old, now) }, stop_times: times };
    };
    const approved = items.map(applied);
    return {
      feed: feed.name, feed_bytes: feed.bytes, feed_sha256: done.source, timetable, updated_feed: updated, updated_feed_bytes: done.blob.size, updated_feed_sha256: done.sha256, dates: result.scope.map(fromDay),
      estimated_times: estimated, estimate_note: studio ? 'No time is an estimate. "set_by" says how each time was set: typed or dragged (hand), moved with the departure (moved), or calculated from the journey time or dwell that the user set (rule).' : edit ? 'Times with "estimated": true are calculated from the length of the way and the speed. Nobody has confirmed them.' : 'Times with "estimated": true are given by neither the timetable nor the feed. They are calculated from the neighbouring stops.',
      new_stops: done.stops.map((s) => ({ stop_id: s.id, stop_name: s.name, stop_lat: s.lat, stop_lon: s.lon, empty_columns: s.empty })),
      new_shapes: done.shapes.map((s) => ({ shape_id: s.id, copied_from: s.from, note: s.note || 'Straight lines to the new stops. They do not follow roads.' })),
      ...(edit ? { route_edit: edit } : {}), ...(studio ? { timetable_edit: studio } : {}), ...(blocks ? { vehicle_blocks: blocks } : {}),
      approved, not_approved: result.items.filter((i) => i.kind !== 'same' && !items.includes(i)).map((i) => ({ ...row(i), blocked: i.blocked || null })), unchanged: result.items.filter((i) => i.kind === 'same').map((i) => i.trip.id), not_compared: result.outside.map((o) => o.trip.id),
      new_trips: done.added, new_services: done.services, files: done.files, check: done.check,
    };
  }

  return Object.freeze({ checkStop, metres, foot, along, cut, grid, route, report, toDay, fromDay, weekday, serviceDays, fit, move, shiftsOf, compare, stamp, plan, proof, verify, span, sorted, refTime, MAX_SHIFT });
}));
