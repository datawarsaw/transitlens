/* RouteCore: edits the stops, the way and the times of one trip pattern of a GTFS feed. No DOM, no network, no file access.
   It gives the same kind of items as UpdateCore.compare, so approval, dates, writing and the check of the ZIP stay the same.

   Rules that keep an edit safe:
   - An edit is a plain value and is never changed, so earlier states can be restored.
   - A stop is only taken out of the pattern. stops.txt and other patterns never change.
   - The way between two stops is a part of the feed's route shape, roads from a local file, or a straight line that the user
     has accepted. If there is none of these, the edit is blocked. Straight lines are always named as such.
   - Existing shapes are never edited. If the way changes, the trips get a new shape.
   - Times that nobody has stated are estimates. Timing points of the feed (timepoint = 1) keep their times unless the user
     lets them move, and are never kept by making the bus unrealistically fast. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../update/update-core.js'), require('./roads.js'));
  else root.RouteCore = factory(root.UpdateCore, root.Roads);
}(typeof self !== 'undefined' ? self : this, function (Core, Roads) {
  'use strict';

  const NEAR = 50, BEND = 1.3, FASTEST = 100, HURRY = 0.85, SPEED = [10, 90]; // metres, road metres for one metre, km/h, share of the travel time, km/h
  const placed = (s) => Boolean(s && s.lat && s.lon);
  const hours = (t) => String(Math.floor(t / 3600)).padStart(2, '0') + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0');
  const isBus = (type) => ['3', '11', '800'].includes(type) || /^7\d\d$/.test(type);
  const number = (text) => (/^\d+(?:\.\d+)?$/.test(text || '') ? +text : NaN);

  /* ---------- patterns ---------- */
  function patterns(trips) {
    const out = new Map();
    for (const t of trips) {
      if (t.stops.length < 2) continue;
      const key = JSON.stringify([t.route, t.direction, t.shape, t.stops]);
      if (!out.has(key)) out.set(key, { key, route: t.route, direction: t.direction, shape: t.shape, stops: t.stops, headsigns: [], trips: [] });
      const p = out.get(key);
      p.trips.push(t);
      if (t.headsign && !p.headsigns.includes(t.headsign)) p.headsigns.push(t.headsign);
    }
    for (const p of out.values()) p.trips.sort((a, b) => begin(a) - begin(b) || (a.id < b.id ? -1 : 1));
    return [...out.values()].sort((a, b) => b.trips.length - a.trips.length || (a.key < b.key ? -1 : 1));
  }
  const begin = (t) => t.dep[0] ?? t.arr[0] ?? 0;

  /* ---------- edits ---------- */
  // rows: {key, k: position in the old trip or -1, stop}. ways and runs belong to two neighbouring rows, times to a trip and a row.
  const start = (pattern) => ({ rows: pattern.stops.map((stop, k) => ({ key: 'o' + k, k, stop })), ways: {}, runs: {}, times: {}, later: 'timing', speed: null, made: 0 });
  const set = (edit, change) => ({ ...edit, ...change });
  const pair = (a, b) => a + '>' + b;
  const insert = (edit, at, stop) => { const rows = [...edit.rows], made = edit.made + 1; rows.splice(at, 0, { key: 'n' + made, k: -1, stop }); return { ...edit, rows, made }; };
  const remove = (edit, key) => ({ ...edit, rows: edit.rows.filter((r) => r.key !== key) });
  function move(edit, key, by) {
    const from = edit.rows.findIndex((r) => r.key === key), to = from + by;
    if (from < 0 || !by || to < 0 || to >= edit.rows.length) return edit;
    const rows = [...edit.rows];
    rows.splice(to, 0, ...rows.splice(from, 1));
    return { ...edit, rows };
  }
  // Puts an old stop back between the old stops around it.
  function restore(edit, pattern, k) {
    if (edit.rows.some((r) => r.k === k)) return edit;
    const rows = [...edit.rows], before = rows.findLastIndex((r) => r.k >= 0 && r.k < k), next = rows.findIndex((r) => r.k > k);
    rows.splice(before >= 0 ? before + 1 : next < 0 ? rows.length : next, 0, { key: 'o' + k, k, stop: pattern.stops[k] });
    return { ...edit, rows };
  }
  const put = (map, key, value) => { const out = { ...map }; if (value === null || value === undefined) delete out[key]; else out[key] = value; return out; };
  const way = (edit, a, b, value) => ({ ...edit, ways: put(edit.ways, pair(a, b), value) });
  const run = (edit, a, b, seconds) => ({ ...edit, runs: put(edit.runs, pair(a, b), seconds) });
  const time = (edit, trip, key, seconds) => { const mine = put(edit.times[trip], key, seconds); return { ...edit, times: put(edit.times, trip, Object.keys(mine).length ? mine : null) }; };
  // Where a new stop adds the least way.
  function place(edit, stop, stops) {
    const s = stops[stop], rows = edit.rows, at = (i) => stops[rows[i].stop];
    if (!placed(s)) return rows.length;
    let best = [Infinity, rows.length];
    for (let i = 0; i <= rows.length; i++) {
      const a = i ? at(i - 1) : null, b = i < rows.length ? at(i) : null;
      if ((a && !placed(a)) || (b && !placed(b))) continue;
      const more = (a ? Core.metres(a, s) : 0) + (b ? Core.metres(s, b) : 0) - (a && b ? Core.metres(a, b) : 0);
      if (more < best[0]) best = [more, i];
    }
    return best[1];
  }

  /* ---------- which old stops keep their place ---------- */
  // The longest group of old stops that are still in the old order. The others were moved.
  function anchored(rows) {
    const best = [];
    rows.forEach((r, j) => {
      if (r.k < 0) return;
      let prev = null;
      for (const b of best) if (b.k < r.k && (!prev || b.n > prev.n)) prev = b;
      best.push({ j, k: r.k, n: prev ? prev.n + 1 : 1, prev });
    });
    const out = new Set();
    let last = null;
    for (const b of best) if (!last || b.n > last.n) last = b;
    for (; last; last = last.prev) out.add(last.j);
    return out;
  }

  /* ---------- the way ---------- */
  // Kinds of a piece: 'feed' part of the old shape, 'road' from the road file, 'straight' accepted by the user, 'none' if the
  // feed has no shape for these trips, 'open' if the way is not known. An open piece has no points.
  function geometry(edit, pattern, { stops, shapes, roads, type }) {
    const rows = edit.rows, n = rows.length, stop = (j) => stops[rows[j].stop], name = (j) => stop(j).name, keep = anchored(rows), notes = [], problems = [];
    const structural = n !== pattern.stops.length || rows.some((r, i) => r.k !== i), points = pattern.shape ? shapes.get(pattern.shape) : null;
    const old = points ? Core.along(points, pattern.stops.map((s) => stops[s])) : null, shaped = Boolean(old), changedWay = rows.some((r, i) => i && edit.ways[pair(rows[i - 1].key, r.key)]);
    if (pattern.shape && !old && (structural || changedWay)) problems.push('The route shape ' + pattern.shape + ' cannot be read or compared with the stops, so only times can be changed here.');
    // Metres along the old shape.
    const total = [0];
    if (shaped) for (let i = 1; i < points.length; i++) total.push(total[i - 1] + Core.metres(points[i - 1], points[i]));
    const run0 = (p) => total[p.k] + (total[p.k + 1] - total[p.k]) * p.t, after = (a, b) => a.k > b.k || (a.k === b.k && a.t >= b.t);
    // Metres between old stops, also without a shape.
    const reach = [0];
    for (let k = 1; k < pattern.stops.length; k++) { const a = stops[pattern.stops[k - 1]], b = stops[pattern.stops[k]]; reach.push(reach[k - 1] + (shaped ? Math.max(0, run0(old[k]) - run0(old[k - 1])) : placed(a) && placed(b) ? Core.metres(a, b) * BEND : 0)); }

    // Places on the old shape. A new or moved stop has one if it lies beside the part between its neighbours.
    const pos = rows.map((r, j) => (shaped && keep.has(j) ? old[r.k] : null));
    if (shaped) {
      const near = Core.foot(points);
      let low = { k: 0, t: 0 };
      rows.forEach((r, j) => {
        if (pos[j]) { low = pos[j]; return; }
        if (!placed(stop(j))) return;
        const next = pos.slice(j).find(Boolean) || { k: points.length - 2, t: 1 };
        let best = null;
        for (let k = low.k; k <= next.k; k++) { const [t, d] = near(k, stop(j), k === low.k ? low.t : 0, k === next.k ? Math.max(next.t, k === low.k ? low.t : 0) : 1); if (!best || d < best.d) best = { k, t, d }; }
        if (best && Math.sqrt(best.d) <= NEAR) { pos[j] = { k: best.k, t: best.t }; low = pos[j]; }
      });
    }

    const pieces = [];
    for (let j = 0; j < n - 1; j++) {
      const a = stop(j), b = stop(j + 1), wish = edit.ways[pair(rows[j].key, rows[j + 1].key)] || {}, canFeed = Boolean(pos[j] && pos[j + 1]), beside = keep.has(j) && keep.has(j + 1) && rows[j + 1].k === rows[j].k + 1;
      const p = { from: rows[j].key, to: rows[j + 1].key, a: rows[j].stop, b: rows[j + 1].stop, canFeed, mode: wish.mode || '', via: wish.via || [], kind: 'open', points: [], edges: [], metres: 0, why: '', turns: 0 };
      pieces.push(p);
      if (rows[j].stop === rows[j + 1].stop) problems.push(name(j) + ' would be served twice in a row.');
      if (!placed(a) || !placed(b)) {
        if (beside) { p.kind = 'none'; p.changed = false; continue; }
        p.why = (placed(a) ? b : a).name + ' has no position in the feed.'; p.changed = true; continue;
      }
      const direct = (kind) => Object.assign(p, { kind, points: [[+a.lat, +a.lon], [+b.lat, +b.lon]], edges: ['straight'], metres: Core.metres(a, b) });
      const feed = () => { const l = Core.cut(points, pos[j], pos[j + 1]); Object.assign(p, { kind: 'feed', points: l, edges: l.slice(1).map(() => 'feed'), metres: Math.max(0, run0(pos[j + 1]) - run0(pos[j])), range: [run0(pos[j]), run0(pos[j + 1])] }); };
      if (wish.mode === 'straight') direct('straight');
      else if (canFeed && wish.mode !== 'road') feed();
      else if (!shaped && beside && wish.mode !== 'road') direct('none');
      else if (!isBus(type)) p.why = 'This line is not a bus, so it cannot follow roads.';
      else if (!roads) p.why = 'No road file is loaded.';
      else {
        const w = Roads.way(roads, a, b, p.via);
        if (w.ok) Object.assign(p, { kind: 'road', points: w.points, edges: w.points.slice(1).map(() => 'road'), metres: w.metres, turns: w.turns });
        else p.why = w.why.replace('the first stop', a.name).replace('the second stop', b.name);
      }
      if (p.kind === 'open' && !shaped && !pattern.shape && wish.mode !== 'road') direct('none'); // Nothing is drawn or written for these trips.
      p.changed = !(beside && (p.kind === 'feed' || p.kind === 'none'));
    }
    for (const p of pieces) if (p.kind === 'open') problems.push('The way from ' + stops[p.a].name + ' to ' + stops[p.b].name + ' is not known. ' + p.why + ' Load roads that connect these stops, choose other stops, or accept a straight line there.');
    if (keep.size < 2) problems.push('At least two of the stops that the trip has now must stay, in their order. Otherwise nothing says when it runs.');

    // Turning round at a stop, for example after going back along the same road.
    const roundAt = [];
    for (let j = 1; j < pieces.length; j++) { const [p, q] = [pieces[j - 1], pieces[j]]; if ((p.kind === 'road' || q.kind === 'road') && p.points.length && q.points.length && Roads.turns(p.points, q.points)) roundAt.push(stops[q.a].name); }
    if (roundAt.length) notes.push('The bus would have to turn round at ' + roundAt.join(', ') + '. Check that this is possible.');
    if (pieces.some((p) => p.turns)) notes.push('The bus would have to turn round at a chosen point.');

    // The new shape, only if the way is not the old one.
    const first = pos[0], last = pos[n - 1], cutStart = shaped && rows[0].k !== 0 && first && run0(first) - run0(old[0]) > 1, cutEnd = shaped && rows[n - 1].k !== pattern.stops.length - 1 && last && run0(old.at(-1)) - run0(last) > 1;
    const other = pieces.some((p) => p.kind !== 'feed'), open = problems.length > 0, sum = (kind) => Math.round(pieces.reduce((s, p) => s + (p.kind === kind ? p.metres : 0), 0)), straight = sum('straight');
    let shape = null, joins = [], along = null, widest = 0;
    if (shaped && !open) {
      const dist = points.map((p) => number(p.dist)), measured = dist.every((d, i) => d >= (i ? dist[i - 1] : 0)) && dist.at(-1) > dist[0], unit = measured && total.at(-1) ? (dist.at(-1) - dist[0]) / total.at(-1) : 0;
      const digits = unit ? Math.min(6, Math.max(0, Math.ceil(-Math.log10(unit)), ...points.map((p) => (p.dist.split('.')[1] || '').length))) : 0, base = (p) => (measured ? dist[p.k] + (dist[p.k + 1] - dist[p.k]) * p.t : 0);
      along = { measured, digits, at: rows.map((_, j) => (pos[j] ? { at: base(pos[j]), shift: 0 } : null)), end: measured ? dist.at(-1) : 0 };
      if (other || cutStart || cutEnd) {
        const out = [], mark = Array(n).fill(null), short = (x) => String(+x.toFixed(6));
        let now = 0;
        const add = (lat, lon, d) => { const l = out.at(-1); if (l && +l.lat === +lat && +l.lon === +lon) { now = Math.max(now, d); return; } now = d; out.push({ lat: String(lat), lon: String(lon), d }); };
        // Two sources never meet exactly. The short gap between them is a straight line too, so it is counted and shown.
        const join = (lat, lon) => { const l = out.at(-1); if (!l) return; const gap = Core.metres(l, { lat, lon }); if (gap > 1) { joins.push([[+l.lat, +l.lon], [+lat, +lon]]); widest = Math.max(widest, gap); } add(lat, lon, now + gap * unit); };
        const spot = (p) => (p.t <= 0 ? [points[p.k].lat, points[p.k].lon] : p.t >= 1 ? [points[p.k + 1].lat, points[p.k + 1].lon] : [short(+points[p.k].lat + (points[p.k + 1].lat - points[p.k].lat) * p.t), short(+points[p.k].lon + (points[p.k + 1].lon - points[p.k].lon) * p.t)]);
        for (let j = 0; j < pieces.length; j++) {
          const p = pieces[j];
          if (p.kind === 'feed') {
            let end = j; while (end + 1 < pieces.length && pieces[end + 1].kind === 'feed') end++;
            const a = j === 0 && !cutStart ? { k: 0, t: 0 } : pos[j], b = end === pieces.length - 1 && !cutEnd ? { k: points.length - 2, t: 1 } : pos[end + 1], from = spot(a);
            if (out.length) join(...from); else add(...from, j === 0 && !cutStart && measured ? dist[0] : 0);
            const shift = now - base(a);
            for (let k = a.k + 1; k <= b.k; k++) if (after({ k: k - 1, t: 1 }, a)) add(points[k].lat, points[k].lon, (measured ? dist[k] : 0) + shift);
            add(...spot(b), base(b) + shift);
            for (let i = j; i <= end + 1; i++) mark[i] = mark[i] || { at: base(pos[i]) + shift, shift };
            j = end;
          } else {
            const l = p.kind === 'straight' ? [[stops[p.a].lat, stops[p.a].lon], [stops[p.b].lat, stops[p.b].lon]] : p.points;
            if (out.length) join(...l[0]); else add(...l[0], 0);
            mark[j] = mark[j] || { at: now, shift: null };
            for (let i = 1; i < l.length; i++) add(...l[i], now + Core.metres({ lat: l[i - 1][0], lon: l[i - 1][1] }, { lat: l[i][0], lon: l[i][1] }) * unit);
            mark[j + 1] = { at: now, shift: null };
          }
        }
        along = { measured, digits, at: mark, end: now };
        const list = out.map((p) => ({ lat: p.lat, lon: p.lon, dist: measured ? p.d.toFixed(digits) : '' })), km = (m) => (m / 1000).toFixed(1) + ' km', text = [[sum('feed'), 'the old route shape'], [sum('road'), 'roads from the road file'], [straight, 'straight lines that are not roads']].filter(([m]) => m).map(([m, t]) => km(m) + ' on ' + t).join(', ');
        const note = text.charAt(0).toUpperCase() + text.slice(1) + '.' + (joins.length ? ' ' + joins.length + (joins.length > 1 ? ' short straight joins' : ' short straight join') + ' of up to ' + Math.ceil(widest) + ' m between the sources.' : '');
        shape = { key: 'edit ' + hash(JSON.stringify([pattern.shape, list, pieces.map((p) => p.kind), joins])), from: pattern.shape, points: list, note };
        notes.push('The trip gets a new route shape, a changed copy of ' + pattern.shape + ': ' + note + ' The old shape stays.');
      }
    }
    if (!pattern.shape && (structural || changedWay)) notes.push('The feed has no route shape for these trips, so none is written.');
    if (pieces.some((p) => p.kind === 'road')) notes.push('The new way follows roads from the road file. ' + (roads.oneway ? 'One-way streets are respected' : 'The file has no one-way streets') + ', but turn restrictions, heights and weights are not known. Check it.');
    if (straight) notes.push('Between ' + pieces.filter((p) => p.kind === 'straight').map((p) => stops[p.a].name + ' and ' + stops[p.b].name).join(', ') + ' the way is a straight line, not a road. Correct it before you publish.');
    const ends = rows[0].stop !== pattern.stops[0] || rows[n - 1].stop !== pattern.stops.at(-1);
    if (ends) notes.push('The trip now runs from ' + name(0) + ' to ' + name(n - 1) + '. The headsign and the boarding rules stay as they are, so check them.');
    for (const s of new Set(rows.filter((r) => r.k < 0).map((r) => r.stop))) if (rows.filter((r) => r.stop === s).length > 1) notes.push(stops[s].name + ' is now served more than once by the same trip.');
    return { rows, keep, pieces, shape, joins, along, reach, problems, notes, structural, ends, straight, moved: rows.map((r, j) => r.k >= 0 && !keep.has(j)), lost: pattern.stops.map((_, k) => k).filter((k) => !rows.some((r) => r.k === k)) };
  }
  // Two independent 32-bit sums. The writer compares the points themselves, so an equal hash could not do harm.
  function hash(text) {
    let a = 0x811c9dc5, b = 0x1505;
    for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = (Math.imul(b, 33) + c) | 0; }
    return (a >>> 0).toString(16).padStart(8, '0') + (b >>> 0).toString(16).padStart(8, '0') + text.length.toString(16);
  }

  /* ---------- times ---------- */
  function times(edit, trip, geo, stops) {
    const { rows, keep, pieces, reach } = geo, n = rows.length, m = trip.stops.length, problems = [], name = (j) => stops[rows[j].stop].name, hand = edit.times[trip.id] || {};
    const all = [...trip.arr, ...trip.dep].filter((t) => t !== null), grid = all.every((t) => t % 60 === 0) ? 60 : 1, round = (t) => Math.round(t / grid) * grid;
    const arr0 = trip.arr.map((t, k) => t ?? trip.dep[k]), dep0 = trip.dep.map((t, k) => t ?? trip.arr[k]), stated = arr0.map((t) => t !== null);
    if (!stated[0] || !stated[m - 1]) return { problems: ['The feed has no time at the first or last stop of this trip.'] };
    for (let k = 1; k < m; k++) {
      if (stated[k]) continue;
      let b = k; while (!stated[b]) b++;
      const a = k - 1, part = reach[b] > reach[a] ? (reach[k] - reach[a]) / (reach[b] - reach[a]) : 1 / (b - a);
      arr0[k] = dep0[k] = round(dep0[a] + (arr0[b] - dep0[a]) * part);
    }
    const wait0 = arr0.map((a, k) => dep0[k] - a), moving = arr0[m - 1] - dep0[0] - wait0.slice(1, -1).reduce((s, w) => s + w, 0);
    const own = moving > 0 && reach[m - 1] > 0 ? reach[m - 1] / moving * 3.6 : 25, speed = edit.speed || Math.min(SPEED[1], Math.max(SPEED[0], own)), v = speed / 3.6;

    // Travel times. Where nothing changed, they stay. Elsewhere the old time grows or shrinks with the way.
    const wait = rows.map((r) => (r.k >= 0 ? wait0[r.k] : 0)), runs = [], byHand = pieces.map((p) => edit.runs[pair(p.from, p.to)] ?? null), way = pieces.map((p) => p.metres * (p.kind === 'straight' || p.kind === 'none' ? BEND : 1)), changed = pieces.map((p, i) => p.changed || byHand[i] !== null);
    const list = [...keep].sort((a, b) => a - b), known = new Map(list.map((j, i) => [j, i]));
    for (let j = 0; j < n - 1;) {
      if (!known.has(j)) { runs[j] = way[j] / v; j++; continue; }
      const next = list[known.get(j) + 1];
      if (next === undefined) { runs[j] = way[j] / v; j++; while (j < n - 1) { runs[j] = way[j] / v; j++; } break; }
      const a = rows[j].k, b = rows[next].k, was = arr0[b] - dep0[a] - wait0.slice(a + 1, b).reduce((s, w) => s + w, 0), long0 = reach[b] - reach[a];
      if (next === j + 1 && !pieces[j].changed) runs[j] = was;
      else {
        const long = way.slice(j, next).reduce((s, d) => s + d, 0), gain = long - long0, now = Math.abs(gain) < 5 ? was : gain > 0 ? was + gain / v : long0 ? was * long / long0 : was;
        for (let i = j; i < next; i++) runs[i] = long ? now * way[i] / long : now / (next - j);
      }
      j = next;
    }
    byHand.forEach((s, i) => { if (s !== null) runs[i] = s; });

    // Fixed times: set by hand, timing points, or every old stop, depending on the choice.
    const fixed = new Map(), base = list[0], last = n - 1;
    rows.forEach((r, j) => {
      const mine = hand[r.key];
      if (mine !== undefined) { fixed.set(j, j === last ? { arr: mine, dep: mine + wait[j], hand: true } : { arr: mine - (j ? wait[j] : 0), dep: mine, hand: true }); return; }
      const timing = r.k >= 0 && trip.tp && trip.tp[r.k] === '1';
      if (keep.has(j) && (j === base || (edit.later === 'timing' && timing) || edit.later === 'hold')) fixed.set(j, { arr: arr0[r.k], dep: dep0[r.k], timing });
      else if (edit.later === 'timing' && timing) problems.push(name(j) + ' is a timing point of the feed and moves to another place in the order. Set its time by hand, or let timing points move.');
    });
    const arr = Array(n), dep = Array(n), order = [...fixed.keys()].sort((a, b) => a - b);
    for (const j of order) { arr[j] = fixed.get(j).arr; dep[j] = fixed.get(j).dep; }
    for (let j = order[0] - 1; j >= 0; j--) { dep[j] = arr[j + 1] - runs[j]; arr[j] = dep[j] - wait[j]; }
    order.forEach((from, i) => {
      const to = order[i + 1] ?? n, use = runs.slice();
      if (to < n) {
        const zone = [];
        for (let j = from; j < to; j++) if (changed[j]) zone.push(j);
        const more = arr[to] - dep[from] - runs.slice(from, to).reduce((s, r) => s + r, 0) - wait.slice(from + 1, to).reduce((s, w) => s + w, 0), size = (l) => l.reduce((s, j) => s + runs[j], 0);
        if (more > 0) { const l = zone.length ? zone : [to - 1], all = size(l); for (const j of l) use[j] += all ? more * runs[j] / all : more / l.length; } else if (more < 0) {
          const l = [], f = fixed.get(to), fast = () => { const all = size(l); return all ? (all + more) / all : -1; };
          for (let j = zone.length ? zone[0] : to - 1; j < to; j++) l.push(j);
          const share = fast();
          if (share < 0) problems.push('To reach ' + name(to) + ' at ' + hours(arr[to]) + ', time would have to run backwards.');
          else if (!f.hand && share < HURRY && more < -30) problems.push(name(to) + ' must stay at ' + hours(arr[to]) + ', because ' + (edit.later === 'hold' ? 'all other stops keep their times' : 'it is a timing point of the feed') + '. The new way needs about ' + Math.max(1, Math.round(-more / 60)) + ' min more than there is. Let later stops move, or set the times by hand.');
          for (const j of l) use[j] = Math.max(0, runs[j] * share);
        }
      }
      for (let j = from + 1; j < to; j++) { arr[j] = dep[j - 1] + use[j - 1]; dep[j] = arr[j] + wait[j]; }
    });
    // Whole minutes stay whole minutes.
    for (let j = 0; j < n; j++) if (!fixed.has(j)) { arr[j] = round(arr[j]); dep[j] = Math.max(arr[j], round(dep[j])); }

    const was = (j) => (rows[j].k >= 0 ? rows[j].k : null), manual = rows.map((r, j) => Boolean(fixed.get(j) && fixed.get(j).hand)), est = [];
    for (let j = 0; j < n; j++) {
      const k = was(j), unsaid = k !== null && trip.arr[k] === null && trip.dep[k] === null, silent = unsaid && !manual[j] && j > 0 && j < last;
      const other = k === null || unsaid || arr[j] !== arr0[k] || dep[j] !== dep0[k];
      est.push(!silent && other && !manual[j] && !(j && byHand[j - 1] !== null && !est[j - 1]));
      if (silent) arr[j] = dep[j] = null;
    }
    if (arr.some((t) => t !== null && t < 0)) problems.push('The trip would start before the start of the service day.');
    let back = -Infinity, wrong = false;
    for (let j = 0; j < n; j++) for (const t of [arr[j], dep[j]]) if (t !== null) { if (t < back) wrong = true; back = t; }
    if (wrong && !problems.length) problems.push('Times would run backwards between stops.');
    for (let j = 0; j < n - 1 && !wrong; j++) {
      const a = rows[j].k, b = rows[j + 1].k;
      if (dep[j] === null || arr[j + 1] === null || (!pieces[j].changed && a >= 0 && arr[j + 1] - dep[j] >= Math.floor(arr0[b] - dep0[a]))) continue;
      const needs = pieces[j].metres / (arr[j + 1] - dep[j] + 60) * 3.6;
      if (needs > FASTEST) problems.push('From ' + name(j) + ' to ' + name(j + 1) + ' it is ' + (pieces[j].metres / 1000).toFixed(1) + ' km in ' + Math.round((arr[j + 1] - dep[j]) / 60) + ' minutes, which is more than ' + FASTEST + ' km/h.');
    }
    // One of arrival and departure may be empty in the feed. It stays empty.
    rows.forEach((r, j) => { if (r.k >= 0 && arr[j] !== null) { if (trip.arr[r.k] === null && trip.dep[r.k] !== null) arr[j] = null; if (trip.dep[r.k] === null && trip.arr[r.k] !== null) dep[j] = null; } });
    return { arr, dep, est, manual, problems, speed };
  }

  /* ---------- items ---------- */
  // One item for each trip of the pattern that changes, on its own dates inside the scope (null: all of them).
  function items(edit, pattern, { days, scope = null, ...world }) {
    const geo = geometry(edit, pattern, world), { stops } = world, out = [];
    for (const trip of pattern.trips) {
      const all = days.get(trip.service) || new Set(), on = Core.sorted(all).filter((d) => !scope || scope.has(d)), t = times(edit, trip, geo, stops);
      if (!on.length) continue;
      const same = !geo.structural && !geo.shape && !geo.problems.length && !t.problems.length;
      if (same && [...t.arr, ...t.dep].join() === [...trip.arr, ...trip.dep].join()) continue;
      const it = { id: 'edit|' + trip.id, kind: 'changed', route: trip.route, update: null, trip, days: on, notes: [...geo.notes], blocked: '', edit: true }, part = on.length < all.size, reject = (text) => { it.blocked = it.blocked || text; };
      const refs = (name) => trip.refs.filter((r) => name === '' || r.startsWith(name));
      if (trip.frequency) reject('This trip repeats by frequency (frequencies.txt), which cannot be changed here.');
      if (refs('translations.txt').length && geo.structural) reject('translations.txt refers to this trip and may count its stops, so its stops cannot be changed.');
      if (trip.refs.length && part) reject('Other files refer to this trip (' + trip.refs.join(', ') + '), so it cannot be changed on only some of its dates.');
      if (trip.refs.length && (geo.lost.length || geo.moved.some(Boolean) || geo.ends)) reject('Other files refer to this trip (' + trip.refs.join(', ') + ') and may need the stops that are removed or moved.');
      for (const p of [...geo.problems, ...t.problems]) reject(p);
      if (t.arr) {
        const est = t.est.filter(Boolean).length;
        it.next = { arr: t.arr, dep: t.dep, est: t.est, manual: t.manual, estimated: est, ok: !it.blocked, stops: edit.rows.map((r) => r.stop), from: edit.rows.map((r) => r.k), moved: geo.moved, put: [], added: [], shape: geo.shape, along: distances(geo, trip), edit: true };
        if (est) it.notes.push((est === 1 ? 'One time is an estimate' : est + ' times are estimates') + ', from the length of the way and ' + (edit.speed ? 'the speed that you set, ' : 'the average speed of this trip, ') + Math.round(t.speed) + ' km/h.');
        if (t.arr.some((x, j) => x !== null && it.next.from[j] >= 0 && trip.tp && trip.tp[it.next.from[j]] === '1' && x !== trip.arr[it.next.from[j]])) it.notes.push('A timing point of the feed gets a new time.');
      } else it.next = { arr: trip.arr, dep: trip.dep, est: trip.arr.map(() => false), manual: trip.arr.map(() => false), estimated: 0, ok: false, stops: trip.stops, from: trip.stops.map((_, k) => k), moved: trip.stops.map(() => false), put: [], added: [], shape: null, along: null, edit: true };
      if (geo.ends && trip.block) it.notes.push('The trip belongs to vehicle block ' + trip.block + '. Check that the vehicle can still reach its next trip.');
      if (trip.refs.length) it.notes.push('Other files refer to this trip (' + trip.refs.join(', ') + '). Check them after the update.');
      if (part) it.notes.push('On ' + (all.size - on.length) + ' other dates this trip stays as it is.');
      out.push(it);
    }
    return { items: out, geo };
  }
  // shape_dist_traveled for each row, or null to leave the text of the feed. Trips without distances get none.
  function distances(geo, trip) {
    const { along, shape, rows } = geo, old = trip.dist || [], some = old.some((d) => d !== '');
    if (!some) return null;
    if (!along || !along.measured) return rows.map((r) => (shape || r.k < 0 || geo.moved.some(Boolean) ? '' : null));
    let low = 0;
    const values = rows.map((r, j) => { const p = along.at[j], mine = r.k >= 0 && !geo.moved[j] ? number(old[r.k]) : NaN; low = Math.min(along.end, Math.max(low, p === null ? low : p.shift !== null && !Number.isNaN(mine) ? mine + p.shift : p.at)); return low; });
    return values.map((x, j) => { const r = rows[j]; return !shape && r.k >= 0 && !geo.moved[j] && number(old[r.k]) === x ? null : Math.min(x, along.end).toFixed(along.digits); });
  }

  /* ---------- report ---------- */
  function summary(edit, pattern, geo, stops, roads) {
    const at = (s) => ({ stop_id: stops[s].id, stop_name: stops[s].name }), source = { feed: 'route shape of the feed', road: 'road file', straight: 'straight line, not a road', none: 'no route shape in the feed', open: 'not known' };
    return {
      direction_id: pattern.direction, shape_id: pattern.shape, departures: pattern.trips.length, road_file: geo.pieces.some((p) => p.kind === 'road') ? roads : null,
      stops: { before: pattern.stops.map(at), after: edit.rows.map((r) => at(r.stop)), added: edit.rows.filter((r) => r.k < 0).map((r) => at(r.stop)), removed: geo.lost.map((k) => at(pattern.stops[k])), moved: edit.rows.filter((_, j) => geo.moved[j]).map((r) => at(r.stop)) },
      segments: geo.pieces.map((p) => ({ from: stops[p.a].id, to: stops[p.b].id, source: source[p.kind], metres: Math.round(p.metres), changed: p.changed })),
      straight_joins: geo.joins.length, times_after_the_change: { timing: 'later stops move, timing points keep their times', hold: 'all other stops keep their times', all: 'all later stops move' }[edit.later], speed_for_estimates_kmh: edit.speed,
    };
  }

  return Object.freeze({ patterns, start, set, insert, remove, restore, move, way, run, time, place, anchored, geometry, times, items, summary, isBus, NEAR });
}));
