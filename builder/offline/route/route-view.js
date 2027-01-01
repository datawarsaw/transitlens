/* Map of the route editor: the old and the new way, the stops, other stops of the feed and the roads from the local file.
   Everything that can be done on the map can also be done in the lists beside it. Uses the map styles of ../update. */
window.RouteView = (function () {
  'use strict';

  const DOTS = 400, LINES = 9000, NOTE = 'straight line, not a road';
  const pen = document.createElement('canvas').getContext('2d'), long = (text, size) => { pen.font = `600 ${size}px "Segoe UI",Arial,sans-serif`; return pen.measureText(text).width + 4; };
  const round = (x) => Math.round(x * 10) / 10;
  function s(tag, props, ...kids) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props || {})) if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    n.append(...kids);
    return n;
  }

  /* view: {lat, lon, scale: pixels for one degree of latitude} */
  function fit(points, width, height, least = 0.0016) {
    const lat = points.map((p) => p[0]), lon = points.map((p) => p[1]), min = (l) => l.reduce((a, b) => Math.min(a, b)), max = (l) => l.reduce((a, b) => Math.max(a, b));
    const mid = [(min(lat) + max(lat)) / 2, (min(lon) + max(lon)) / 2], shrink = Math.cos(mid[0] * Math.PI / 180), pad = 40;
    return { lat: mid[0], lon: mid[1], scale: Math.min((width - 2 * pad) / Math.max((max(lon) - min(lon)) * shrink, least), (height - 2 * pad) / Math.max(max(lat) - min(lat), least)) };
  }
  function size(width) { const W = Math.max(260, Math.min(1100, Math.round(width))); return [W, Math.round(Math.max(300, Math.min(520, W * 0.8)))]; }

  // old: pieces of the feed that are no longer used. geo: RouteCore.geometry. marks: [{stop, key, state, number}].
  function map({ width, view, stops, roads, old, geo, marks, others, via, selected, candidate, adding, label, pick, moveTo }) {
    const [W, H] = size(width), shrink = Math.cos(view.lat * Math.PI / 180), at = ([a, b]) => [round(W / 2 + (b - view.lon) * shrink * view.scale), round(H / 2 - (a - view.lat) * view.scale)];
    const back = (x, y) => ({ lat: view.lat - (y - H / 2) / view.scale, lon: view.lon + (x - W / 2) / view.scale / shrink });
    const [north, south, west, east] = [view.lat + H / 2 / view.scale, view.lat - H / 2 / view.scale, view.lon - W / 2 / view.scale / shrink, view.lon + W / 2 / view.scale / shrink];
    const inside = ([a, b]) => a <= north && a >= south && b >= west && b <= east, path = (points) => 'M' + points.map((p) => at(p).join(' ')).join('L');
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label, class: 'update-map route-map' + (adding ? ' adding' : '') }), said = [];
    if (roads) {
      const near = roads.lines.filter((l) => l.some(inside));
      if (near.length <= LINES) svg.append(s('path', { d: near.map(path).join(''), class: 'roads' })); else said.push('Zoom in to see the roads.');
    }
    for (const p of old) if (p.points.length > 1) svg.append(s('g', { class: 'seg dropped' }, s('path', { d: path(p.points) })));
    const wide = [], notes = [];
    for (const p of geo.pieces) {
      if (p.points.length < 2) continue;
      const kind = p.kind === 'feed' || (p.kind === 'none' && !p.changed) ? 'kept' : 'new', on = selected === p.from + '>' + p.to, straight = p.kind === 'straight' || p.kind === 'none', d = path(p.points);
      svg.append(s('g', { class: 'seg ' + kind + (on ? ' on' : ''), 'data-way': p.kind, 'data-from': stops[p.a].id, 'data-to': stops[p.b].id }, ...(on ? [s('path', { d, class: 'halo' })] : []), s('path', { d, class: straight ? 'straight' : 'solid' })));
      wide.push(s('path', { d, class: 'grip', onclick: (e) => { if (!moved && !adding) { e.stopPropagation(); pick({ piece: p }); } } }));
      if (p.kind === 'straight') notes.push(p);
    }
    for (const j of geo.joins) svg.append(s('g', { class: 'seg new', 'data-way': 'join' }, s('path', { d: path(j), class: 'straight' })));
    svg.append(...wide);

    const free = others.filter((i) => inside([+stops[i].lat, +stops[i].lon]));
    if (free.length <= DOTS) for (const i of free) {
      const [cx, cy] = at([+stops[i].lat, +stops[i].lon]);
      svg.append(s('g', { class: 'other' + (candidate === i ? ' on' : ''), 'data-other': stops[i].id, onclick: (e) => { if (!moved && !adding) { e.stopPropagation(); pick({ other: i }); } } }, s('title', {}, 'Add ' + stops[i].name + ' [' + stops[i].id + ']'), s('circle', { cx, cy, r: 11, class: 'grip' }), s('circle', { cx, cy, r: candidate === i ? 7 : 3.5 })));
    } else said.push('Zoom in to see other stops of the feed.');
    const order = { kept: 0, dropped: 1, moved: 2, new: 3 }, shown = marks.filter((m) => stops[m.stop].lat).map((m) => ({ ...m, at: at([+stops[m.stop].lat, +stops[m.stop].lon]) })).filter((m) => m.at[0] > 0 && m.at[0] < W && m.at[1] > 0 && m.at[1] < H).sort((a, b) => order[a.state] - order[b.state]);
    for (const m of shown) {
      const [cx, cy] = m.at, g = s('g', { class: 'stop ' + (m.state === 'moved' ? 'retimed' : m.state) + (selected === m.key ? ' on' : ''), 'data-stop': stops[m.stop].id, onclick: (e) => { if (!moved && !adding) { e.stopPropagation(); pick({ row: m }); } } }, s('title', {}, stops[m.stop].name + ' [' + stops[m.stop].id + ']'), s('circle', { cx, cy, r: 14, class: 'grip' }));
      if (selected === m.key) g.append(s('circle', { cx, cy, r: 13, class: 'chosen' }));
      if (m.state === 'new') g.append(s('rect', { x: cx - 8, y: cy - 8, width: 16, height: 16, transform: `rotate(45 ${cx} ${cy})` }), s('path', { d: `M${cx - 4} ${cy}h8M${cx} ${cy - 4}v8` }));
      else if (m.state === 'dropped') g.append(s('circle', { cx, cy, r: 6 }), s('path', { d: `M${cx - 3} ${cy - 3}l6 6M${cx + 3} ${cy - 3}l-6 6` }));
      else g.append(s('circle', { cx, cy, r: m.state === 'moved' ? 7 : 5 }));
      svg.append(g);
    }
    for (const p of via) { const [x, y] = at([p.lat, p.lon]); svg.append(s('path', { d: `M${x} ${y - 8}l8 8l-8 8l-8 -8z`, class: 'via' })); }

    // Texts: straight lines are always named, then stops where there is room.
    const metre = view.scale / 111320, step = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000].filter((m) => m * metre <= W / 3).pop() || 10;
    const taken = [...shown.map(({ at: [x, y] }) => [x - 11, y - 11, x + 11, y + 11]), [8, H - 34, Math.max(64, 16 + step * metre), H - 6]];
    const open = (a, b, w) => a > 2 && a + w < W - 2 && b > 16 && b < H - 8 && !taken.some((t) => a < t[2] && a + w > t[0] && b - 14 < t[3] && b + 6 > t[1]);
    const write = (text, x, y, kind, must) => {
      const w = long(text, 13), beside = [[x + 14, y + 4], [x - 14 - w, y + 4], [x - w / 2, y - 18], [x - w / 2, y + 28]];
      let place = beside.find(([a, b]) => open(a, b, w));
      if (!place && must) { const all = []; for (let b = 20; b < H - 8; b += 8) for (let a = 4; a < W - w - 2; a += 8) all.push([a, b, Math.hypot(Math.max(a - x, x - a - w, 0), b - 5 - y)]); place = all.sort((p, q) => p[2] - q[2]).find(([a, b]) => open(a, b, w)); }
      if (!place) return;
      taken.push([place[0], place[1] - 14, place[0] + w, place[1] + 6]);
      if (place[2] > 20) svg.append(s('path', { d: `M${x} ${y}L${round(Math.max(place[0], Math.min(place[0] + w, x)))} ${round(place[1] > y ? place[1] - 14 : place[1] + 5)}`, class: 'lead' }));
      svg.append(s('text', { x: round(place[0]), y: round(place[1]), class: kind }, text));
    };
    for (const p of notes) { const [a, b] = p.points.map(at), x = (a[0] + b[0]) / 2, y = (a[1] + b[1]) / 2; if (x > 0 && x < W && y > 0 && y < H) write(NOTE, x, y, 'note', true); }
    const rank = (m) => (selected === m.key ? 0 : m.state !== 'kept' ? 1 : m.end ? 2 : 3), short = (t) => (t.length > 26 ? t.slice(0, 25) + '…' : t);
    for (const m of [...shown].sort((a, b) => rank(a) - rank(b))) write((m.number ? m.number + ' ' : '') + short(stops[m.stop].name), ...m.at, m.state === 'new' ? 'new' : 'name', false);
    if (candidate !== null && candidate !== undefined && stops[candidate].lat) write(short(stops[candidate].name), ...at([+stops[candidate].lat, +stops[candidate].lon]), 'name', false);
    svg.append(s('path', { d: `M12 ${H - 16}v6h${round(step * metre)}v-6`, class: 'scale' }), s('text', { x: 14, y: H - 18, class: 'scale' }, step < 1000 ? step + ' m' : step / 1000 + ' km'));

    // Dragging moves the map. A click after a drag is not a choice.
    let from = null, moved = false;
    const place = (e) => { const r = svg.getBoundingClientRect(); return [(e.clientX - r.left) * W / r.width, (e.clientY - r.top) * H / r.height]; };
    svg.addEventListener('pointerdown', (e) => { if (e.button) return; from = place(e); moved = false; });
    svg.addEventListener('pointermove', (e) => { if (!from || !e.buttons) return; const [x, y] = place(e); if (!moved && Math.hypot(x - from[0], y - from[1]) < 6) return; if (!moved) svg.setPointerCapture(e.pointerId); moved = true; svg.setAttribute('viewBox', `${round(from[0] - x)} ${round(from[1] - y)} ${W} ${H}`); });
    svg.addEventListener('pointerup', (e) => { if (!from || !moved) { from = null; return; } const [x, y] = place(e), p = back(W / 2 + from[0] - x, H / 2 + from[1] - y); from = null; moveTo({ ...view, ...p }); });
    svg.addEventListener('pointercancel', () => { from = null; moved = false; svg.setAttribute('viewBox', `0 0 ${W} ${H}`); });
    svg.addEventListener('click', (e) => { if (moved || !adding) return; pick({ point: back(...place(e)) }); });
    return { svg, said };
  }

  const swatch = (kind, line) => s('svg', { viewBox: '0 0 24 16', class: 'update-map key', 'aria-hidden': 'true' }, s('g', { class: kind }, line ? s('path', { d: 'M2 8h20', class: line }) : kind === 'stop new' ? s('rect', { x: 6, y: 2, width: 12, height: 12, transform: 'rotate(45 12 8)' }) : s('circle', { cx: 12, cy: 8, r: kind === 'other' ? 3.5 : 5 })));
  return Object.freeze({ map, fit, size, swatch });
}());
