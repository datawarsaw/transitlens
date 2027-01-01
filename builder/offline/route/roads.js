/* Roads: finds a way for a bus along roads from a local GeoJSON file. No DOM, no network.
   Roads join only where their lines share a point, so a bridge does not connect to the road below it. If there is no way,
   the answer says why and contains no line at all: a straight line must never pass for a road. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../update/update-core.js'));
  else root.Roads = factory(root.UpdateCore);
}(typeof self !== 'undefined' ? self : this, function (Core) {
  'use strict';

  const REACH = 50, LIMIT = { points: 1500000 };
  const CLOSED = new Set(['footway', 'cycleway', 'path', 'steps', 'pedestrian', 'corridor', 'bridleway', 'track', 'platform', 'elevator', 'crossing', 'construction', 'proposed', 'planned', 'abandoned', 'disused', 'razed', 'raceway', 'via_ferrata']);
  const fail = (text) => { throw Object.assign(Error(text), { shown: true }); };

  // OpenStreetMap tags, if the file has them. Without them every line counts as a road for both directions.
  function rules(p) {
    const has = (...keys) => keys.some((k) => ['yes', 'designated', 'official'].includes(p[k])), no = (k) => ['no', 'private'].includes(p[k]), bus = has('bus', 'psv');
    if (!bus && (CLOSED.has(p.highway) || no('access') || no('vehicle') || no('motor_vehicle'))) return 0;
    if (['no'].includes(p.bus) || ['no'].includes(p.psv)) return 0;
    if (p['oneway:bus'] === 'no' || p['oneway:psv'] === 'no') return 3;
    const one = String(p.oneway ?? '').toLowerCase();
    return one === '-1' || one === 'reverse' ? 2 : ['yes', 'true', '1'].includes(one) || (one !== 'no' && ['roundabout', 'circular'].includes(p.junction)) ? 1 : 3;
  }

  function build(data) {
    const parts = !data || typeof data !== 'object' ? null : data.type === 'FeatureCollection' && Array.isArray(data.features) ? data.features : data.type === 'Feature' ? [data] : ['LineString', 'MultiLineString'].includes(data.type) ? [{ geometry: data }] : null;
    if (!parts) fail('This is not a GeoJSON file with roads.');
    const nodes = new Map(), lat = [], lon = [], from = [], to = [], dir = [], long = [], lines = [];
    let oneway = false, count = 0, left = 0;
    const node = (a, b) => { const k = a.toFixed(6) + ',' + b.toFixed(6); let i = nodes.get(k); if (i === undefined) { i = lat.length; nodes.set(k, i); lat.push(a); lon.push(b); } return i; };
    for (const f of parts) {
      const g = f && f.geometry, list = !g ? [] : g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
      if (!Array.isArray(list) || !list.length) continue;
      const way = rules(f.properties || {});
      if (!way) { left++; continue; }
      if (way !== 3) oneway = true;
      for (const l of list) {
        if (!Array.isArray(l) || l.length < 2) continue;
        if ((count += l.length) > LIMIT.points) fail('This road file is too large. Cut out the area around the line.');
        let last = -1;
        const drawn = [];
        for (const p of l) {
          if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number' || !(Math.abs(p[0]) <= 180) || !(Math.abs(p[1]) <= 90)) fail('The roads must be in longitude and latitude (WGS 84). Export them again in that system.');
          const i = node(p[1], p[0]);
          drawn.push([p[1], p[0]]);
          if (last >= 0 && last !== i) { from.push(last); to.push(i); dir.push(way); long.push(Core.metres({ lat: lat[last], lon: lon[last] }, { lat: lat[i], lon: lon[i] })); }
          last = i;
        }
        lines.push(drawn);
      }
    }
    if (!from.length) fail('The file contains no road that a bus can use.');
    // Roads at each node, and which roads belong together.
    const first = new Int32Array(lat.length + 1), next = new Int32Array(from.length * 2), part = new Int32Array(lat.length).fill(-1);
    for (let e = 0; e < from.length; e++) { first[from[e] + 1]++; first[to[e] + 1]++; }
    for (let i = 0; i < lat.length; i++) first[i + 1] += first[i];
    const fill = first.slice();
    for (let e = 0; e < from.length; e++) { next[fill[from[e]]++] = e; next[fill[to[e]]++] = e; }
    for (let i = 0, n = 0; i < lat.length; i++) {
      if (part[i] >= 0) continue;
      const open = [i]; part[i] = n;
      while (open.length) { const a = open.pop(); for (let x = first[a]; x < first[a + 1]; x++) { const b = from[next[x]] === a ? to[next[x]] : from[next[x]]; if (part[b] < 0) { part[b] = n; open.push(b); } } }
      n++;
    }
    return { lat, lon, from, to, dir, long, first, next, part, lines, oneway, left, known: new Map() };
  }

  // The nearest place on each group of connected roads, at most `reach` metres away: group -> {e, t, d, at}.
  function snap(g, p, reach = REACH) {
    const out = new Map(), high = 111320, wide = Math.cos(p.lat * Math.PI / 180) * high, X = (i) => (g.lon[i] - p.lon) * wide, Y = (i) => (g.lat[i] - p.lat) * high;
    for (let e = 0; e < g.from.length; e++) {
      const a = g.from[e], b = g.to[e], ay = Y(a), by = Y(b);
      if ((ay > reach && by > reach) || (ay < -reach && by < -reach)) continue;
      const ax = X(a), bx = X(b), dx = bx - ax, dy = by - ay, size = dx * dx + dy * dy, t = size ? Math.min(1, Math.max(0, -(ax * dx + ay * dy) / size)) : 0, d = Math.hypot(ax + dx * t, ay + dy * t), best = out.get(g.part[a]);
      if (d <= reach && (!best || d < best.d)) out.set(g.part[a], { e, t, d });
    }
    for (const s of out.values()) { const a = g.from[s.e], b = g.to[s.e]; s.at = s.t === 0 ? [g.lat[a], g.lon[a]] : s.t === 1 ? [g.lat[b], g.lon[b]] : [+(g.lat[a] + (g.lat[b] - g.lat[a]) * s.t).toFixed(6), +(g.lon[a] + (g.lon[b] - g.lon[a]) * s.t).toFixed(6)]; }
    return out;
  }

  // Shortest way between two places on roads (Dijkstra with a heap), or null.
  function shortest(g, s, t) {
    const S = g.long[s.e], T = g.long[t.e], cost = new Float64Array(g.lat.length).fill(Infinity), back = new Int32Array(g.lat.length).fill(-1), heap = [];
    let best = Infinity, end = -2; // -1: directly along one road.
    if (s.e === t.e && (t.t >= s.t ? g.dir[s.e] & 1 : g.dir[s.e] & 2)) { best = Math.abs(t.t - s.t) * S; end = -1; }
    const push = (i, c, b) => {
      if (c >= cost[i]) return;
      cost[i] = c; back[i] = b;
      let k = heap.length;
      heap.push([c, i]);
      while (k) { const up = (k - 1) >> 1; if (heap[up][0] <= heap[k][0]) break; [heap[up], heap[k]] = [heap[k], heap[up]]; k = up; }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) { heap[0] = last; for (let k = 0; ;) { let c = 2 * k + 1; if (c >= heap.length) break; if (c + 1 < heap.length && heap[c + 1][0] < heap[c][0]) c++; if (heap[k][0] <= heap[c][0]) break; [heap[c], heap[k]] = [heap[k], heap[c]]; k = c; } }
      return top;
    };
    if (g.dir[s.e] & 1) push(g.to[s.e], (1 - s.t) * S, -1);
    if (g.dir[s.e] & 2) push(g.from[s.e], s.t * S, -1);
    while (heap.length) {
      const [c, i] = pop();
      if (c >= best) break;
      if (c > cost[i]) continue;
      if (i === g.from[t.e] && g.dir[t.e] & 1 && c + t.t * T < best) { best = c + t.t * T; end = i; }
      if (i === g.to[t.e] && g.dir[t.e] & 2 && c + (1 - t.t) * T < best) { best = c + (1 - t.t) * T; end = i; }
      for (let x = g.first[i]; x < g.first[i + 1]; x++) { const e = g.next[x]; if (g.from[e] === i ? g.dir[e] & 1 : g.dir[e] & 2) push(g.from[e] === i ? g.to[e] : g.from[e], c + g.long[e], i); }
    }
    if (end === -2) return null;
    const points = [t.at];
    for (let i = end; i >= 0; i = back[i]) points.unshift([g.lat[i], g.lon[i]]);
    points.unshift(s.at);
    return points.filter((p, i) => !i || i === points.length - 1 && points.length === 2 || far(p, points[i - 1]) > 0.2);
  }
  const far = (a, b) => Core.metres({ lat: a[0], lon: a[1] }, { lat: b[0], lon: b[1] });
  const length = (points) => points.reduce((sum, p, i) => sum + (i ? far(points[i - 1], p) : 0), 0);
  // Does a bus that comes along a and leaves along b have to turn round?
  function turns(a, b) {
    if (!a || !b || a.length < 2 || b.length < 2) return false;
    const [p, q] = a.slice(-2), [r, s] = b, w = Math.cos(q[0] * Math.PI / 180), x1 = (q[1] - p[1]) * w, y1 = q[0] - p[0], x2 = (s[1] - r[1]) * w, y2 = s[0] - r[0], size = Math.hypot(x1, y1) * Math.hypot(x2, y2);
    return size > 0 && (x1 * x2 + y1 * y2) / size < -0.97;
  }

  // from, to and via: {lat, lon}. Gives {ok, points, metres, turns} or {ok: false, why}.
  function way(g, from, to, via = []) {
    const list = [from, ...via, to].map((p) => ({ lat: +p.lat, lon: +p.lon })), key = JSON.stringify(list);
    if (g.known.has(key)) return g.known.get(key);
    const answer = (x) => { if (g.known.size > 2000) g.known.clear(); g.known.set(key, x); return x; }, no = (why) => answer({ ok: false, why });
    const near = list.map((p) => snap(g, p)), gone = near.findIndex((s) => !s.size);
    if (gone >= 0) return no('There is no road within ' + REACH + ' m of ' + (gone === 0 ? 'the first stop' : gone === list.length - 1 ? 'the second stop' : 'a chosen point') + '.');
    const groups = [...near[0].keys()].filter((k) => near.every((s) => s.has(k))).sort((a, b) => near.reduce((n, s) => n + s.get(a).d - s.get(b).d, 0));
    for (const k of groups) {
      const legs = near.slice(1).map((s, i) => shortest(g, near[i].get(k), s.get(k)));
      if (legs.some((l) => !l)) continue;
      const points = legs.flatMap((l, i) => (i ? l.slice(1) : l));
      return answer({ ok: true, points, metres: length(points), turns: legs.slice(1).filter((l, i) => turns(legs[i], l)).length });
    }
    return no(groups.length ? 'One-way streets leave no way between these stops.' : 'The roads near these stops are not connected in the file.');
  }

  return Object.freeze({ build, way, snap, turns, far, length, REACH });
}));
