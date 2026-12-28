/* Before and after: a timetable with both versions in each cell, and a map of the route. Everything shown comes from UpdateCore.
   There is no background map, because the page has no network access. The same facts are listed as text below the map. */
window.UpdateView = (function () {
  'use strict';

  const COLUMNS = 60, RING = 16, NOTE = 'straight line, not a road';
  function s(tag, props, ...kids) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props || {})) n.setAttribute(k, v);
    n.append(...kids);
    return n;
  }
  const quiet = (h, text) => h('span', { class: 'update-quiet' }, text);

  /* ---------- timetable ---------- */
  function cell(h, hm, c) {
    if (!c) return h('td', { class: 'none' }, quiet(h, 'Does not stop'), h('span', { 'aria-hidden': 'true' }, '·'));
    const now = [hm(c.after), c.estimated && h('small', null, ' estimate')];
    if (c.state === 'same') return h('td', null, hm(c.after));
    if (c.state === 'removed') return h('td', { class: 'gone' }, h('del', null, quiet(h, 'Removed: '), hm(c.before)));
    if (c.state === 'new') return h('td', { class: 'new' }, h('ins', null, quiet(h, 'New: '), now));
    // Equal minutes with other seconds are still a change.
    return h('td', { class: 'changed' }, h('del', null, quiet(h, 'Before: '), hm(c.before)), ' ', h('ins', null, quiet(h, 'After: '), now));
  }
  // head(item, on) gives the texts above a column.
  function timetable({ h, hm, grid, stops, isNew, head, label }) {
    const columns = grid.columns.slice(0, COLUMNS);
    if (!columns.length) return h('p', { class: 'update-empty' }, 'No departures to show. Departures that need a decision are listed below.');
    const used = grid.stops.map((stop, i) => [stop, i]).filter(([, i]) => columns.some((c) => c.cells[i]));
    return h('div', null, h('div', { class: 'pdf-scroll update-grid', tabindex: '0', role: 'group', 'aria-label': label }, h('table', null,
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Stop'), columns.map((c) => { const [title, state, more] = head(c.item, c.on); return h('th', { scope: 'col', 'data-state': c.on ? c.item.kind : 'same', 'data-column': c.item.id }, h('b', null, title), h('span', null, state), h('small', null, more)); }))),
      h('tbody', null, used.map(([stop, i]) => h('tr', { class: isNew(stop) ? 'new' : null, 'data-stop': stops[stop].id }, h('th', { scope: 'row' }, stops[stop].name, isNew(stop) && h('span', { class: 'match-tag yes' }, 'New stop'), h('small', null, stops[stop].id)), columns.map((c) => cell(h, hm, c.cells[i]))))))),
    grid.columns.length > COLUMNS && h('p', null, 'Only the first ' + COLUMNS + ' of ' + grid.columns.length + ' departures are shown. Choose one date to see fewer.'));
  }

  /* ---------- map ---------- */
  const round = (x) => Math.round(x * 10) / 10;
  // zoom: 'whole', 'near' for the changed part, or the position of a new stop, to see the straight way to it.
  // Widths of the texts on the map, in the fonts of update-ui.css.
  const pen = document.createElement('canvas').getContext('2d'), long = (text, size) => { pen.font = `600 ${size}px "Segoe UI",Arial,sans-serif`; return pen.measureText(text).width + 4; };
  function picture(all) {
    const { route, stops, zoom, direct, width, label, extra = 0 } = all;
    const near = zoom !== 'whole', edges = direct.flatMap((x) => x.points.slice(1).map((p, i) => [x.points[i], p]).filter((_, i) => x.straight[i]));
    const changed = route.segments.filter((x) => x.state !== 'kept'), fresh = route.stops.filter((x) => x.state === 'new');
    const one = typeof zoom === 'number', box = one ? direct.flatMap((x) => (x.to === zoom && x.straight.at(-1) ? x.points.slice(-2) : x.from === zoom && x.straight[0] ? x.points.slice(0, 2) : [])) : (near && (changed.length || fresh.length) ? changed : route.segments).flatMap((x) => x.points), least = one ? 0.0006 : 0.002;
    for (const x of one ? fresh.filter((x) => x.stop === zoom) : near ? fresh : route.stops) if (stops[x.stop].lat) box.push([+stops[x.stop].lat, +stops[x.stop].lon]);
    if (!box.length) return null;
    const W = Math.max(260, Math.min(1100, Math.round(width))), H = Math.round(Math.min(470, W * 0.8)) + extra, pad = 34;
    const lat = box.map((p) => p[0]), lon = box.map((p) => p[1]), low = lat.reduce((a, b) => Math.min(a, b)), high = lat.reduce((a, b) => Math.max(a, b)), west = lon.reduce((a, b) => Math.min(a, b)), east = lon.reduce((a, b) => Math.max(a, b));
    const shrink = Math.cos((low + high) / 2 * Math.PI / 180), scale = Math.min((W - 2 * pad) / Math.max((east - west) * shrink, least), (H - 2 * pad) / Math.max(high - low, least));
    const at = ([a, b]) => [round(W / 2 + (b - (west + east) / 2) * shrink * scale), round(H / 2 - (a - (low + high) / 2) * scale)];
    // Straight connectors are dotted, so that they cannot be taken for a road. The way back is not drawn again: two dotted lines can look solid.
    const drawn = new Set(), line = (x, kind) => {
      const runs = [];
      x.straight.forEach((straight, i) => { if (!runs.length || runs.at(-1).straight !== straight) runs.push({ straight, points: [x.points[i]] }); runs.at(-1).points.push(x.points[i + 1]); });
      return s('g', { class: 'seg ' + kind, 'data-from': stops[x.from].id, 'data-to': stops[x.to].id }, ...runs.map((r) => ({ straight: r.straight, points: r.points.map((p) => at(p).join()) })).filter((r) => { if (!r.straight || kind === 'dropped') return true; const key = [r.points, [...r.points].reverse()].map((l) => l.join(' ')).sort()[0], first = !drawn.has(key); drawn.add(key); return first; }).map((r) => s('polyline', { points: r.points.join(' '), ...(r.straight ? { class: 'straight' } : {}) })));
    };
    const pick = (state) => route.segments.filter((x) => x.state === state && x.points.length > 1);
    const svg = s('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': label, class: 'update-map' });
    svg.append(...pick('dropped').map((x) => line(x, 'dropped')), ...pick('kept').map((x) => line(x, x.retimed ? 'kept retimed' : 'kept')), ...pick('new').map((x) => line(x, 'new')));
    const order = { kept: 0, retimed: 1, dropped: 2, new: 3 }, shown = route.stops.filter((x) => stops[x.stop].lat).map((x) => ({ ...x, at: at([+stops[x.stop].lat, +stops[x.stop].lon]) })).filter((x) => x.at[0] > 0 && x.at[0] < W && x.at[1] > 0 && x.at[1] < H).sort((a, b) => order[a.state] - order[b.state]);
    for (const x of shown) {
      const [cx, cy] = x.at, g = s('g', { class: 'stop ' + x.state, 'data-stop': stops[x.stop].id }, s('title', {}, stops[x.stop].name + ' [' + stops[x.stop].id + ']'));
      // The form differs too, so the map does not depend on colours.
      if (x.state === 'new') g.append(s('rect', { x: cx - 8, y: cy - 8, width: 16, height: 16, transform: `rotate(45 ${cx} ${cy})` }), s('path', { d: `M${cx - 4} ${cy}h8M${cx} ${cy - 4}v8` }));
      else if (x.state === 'dropped') g.append(s('circle', { cx, cy, r: 6 }), s('path', { d: `M${cx - 3} ${cy - 3}l6 6M${cx + 3} ${cy - 3}l-6 6` }));
      else g.append(s('circle', { cx, cy, r: x.state === 'retimed' ? 6 : 4.5 }));
      svg.append(g);
    }
    // On a large map the straight way can be shorter than the marker. The ring and the caption do not depend on the scale.
    const linked = new Set(direct.flatMap((x) => [x.from, x.to])), ringed = shown.filter((x) => x.state === 'new' && linked.has(x.stop)), room = [];
    for (const x of ringed) { svg.append(s('circle', { cx: x.at[0], cy: x.at[1], r: RING, class: 'ring under' }), s('circle', { cx: x.at[0], cy: x.at[1], r: RING, class: 'ring' })); room.push([x.at[0] - RING - 4, x.at[1] - RING - 4, x.at[0] + RING + 4, x.at[1] + RING + 4]); }
    // Captions must not hide the dots.
    for (const [p, q] of edges.map((e) => e.map(at))) { const n = Math.min(400, Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / 8)); for (let i = 1; i < n; i++) { const x = p[0] + (q[0] - p[0]) * i / n, y = p[1] + (q[1] - p[1]) * i / n; if (n > 4) room.push([x - 4, y - 4, x + 4, y + 4]); } }
    // The scale bar has its place too.
    const metre = scale / 111320, step = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000].filter((m) => m * metre <= W / 3).pop() || 10;
    room.push([8, H - 34, Math.max(64, 16 + step * metre), H - 6]);
    // Names: changed stops and the ends of the line first, and only where there is room. The list below has all of them.
    const ends = new Set(), beside = new Set(changed.flatMap((x) => [x.from, x.to])), taken = [...shown.map(({ at: [x, y] }) => [x - 12, y - 12, x + 12, y + 12]), ...room];
    for (const x of route.stops) if (!route.segments.some((g) => g.to === x.stop) || !route.segments.some((g) => g.from === x.stop)) ends.add(x.stop);
    const free = (a, b, wide, rows) => a > 2 && a + wide < W - 2 && b > 16 && b + 18 * (rows - 1) < H - 8 && !taken.some((t) => a < t[2] && a + wide > t[0] && b - 15 < t[3] && b + 18 * (rows - 1) + 6 > t[1]);
    const short = (x) => (stops[x.stop].name.length > 28 ? stops[x.stop].name.slice(0, 27) + '…' : stops[x.stop].name);
    // These captions are always written: beside the stop, else at the nearest free place with a line to the stop, in two or three
    // rows. If a narrow map has no such place, it gets higher.
    for (const x of ringed) {
      const [cx, cy] = x.at;
      let found = null;
      for (const note of [[NOTE], NOTE.split(/(?<=,) /)]) {
        const rows = note.length + 1, down = 18 * (rows - 1) + 6, wide = Math.max(long(short(x), 13), ...note.map((t) => long(t, 12))), places = [];
        for (const [a, b] of [[cx + RING + 5, cy - 5], [cx - RING - 5 - wide, cy - 5], [cx - wide / 2, cy - RING - down - 5], [cx - wide / 2, cy + RING + 20]]) places.push([a, b, 0]);
        for (let b = 17; b < H - 8; b += 5) for (let a = 3; a < W - wide - 2; a += 5) places.push([a, b, Math.hypot(Math.max(a - cx, cx - a - wide, 0), Math.max(b - 15 - cy, cy - b - down, 0))]);
        const place = places.sort((p, q) => p[2] - q[2]).find(([a, b]) => free(a, b, wide, rows));
        if (place && (!found || place[2] + 20 < found.far)) found = { a: place[0], b: place[1], far: place[2], wide, down, note };
      }
      if (!found) { if (extra < 400) return picture({ ...all, extra: extra + 40 }); continue; }
      const { a, b, far, wide, down, note } = found, end = [Math.max(a, Math.min(a + wide, cx)), Math.max(b - 15, Math.min(b + down, cy))], cut = RING / Math.max(RING, Math.hypot(end[0] - cx, end[1] - cy)); // From the edge of the ring.
      if (far > RING + 12) svg.append(s('path', { d: `M${round(cx + (end[0] - cx) * cut)} ${round(cy + (end[1] - cy) * cut)}L${round(end[0])} ${round(end[1])}`, class: 'lead' }));
      taken.push([a, b - 15, a + wide, b + down]);
      svg.append(s('text', { x: round(a), y: round(b), class: 'new' }, short(x)), s('text', { x: round(a), y: round(b + 18), class: 'note' }, ...note.map((t, i) => s('tspan', { x: round(a), dy: i ? 18 : 0 }, i < note.length - 1 ? t + ' ' : t))));
    }
    const rank = (x) => (x.state === 'new' || x.state === 'dropped' ? 0 : beside.has(x.stop) ? 1 : ends.has(x.stop) ? 2 : 3);
    for (const x of shown.filter((x) => !ringed.includes(x)).sort((a, b) => rank(a) - rank(b))) {
      const name = short(x), wide = long(name, 13), [cx, cy] = x.at;
      const place = [[cx + 13, cy + 4], [cx - 13 - wide, cy + 4], [cx - wide / 2, cy - 19], [cx - wide / 2, cy + 28]].find(([a, b]) => free(a, b, wide, 1));
      if (!place) continue;
      taken.push([place[0], place[1] - 15, place[0] + wide, place[1] + 6]);
      svg.append(s('text', { x: round(place[0]), y: round(place[1]), class: x.state }, name));
    }
    svg.append(s('path', { d: `M12 ${H - 16}v6h${round(step * metre)}v-6`, class: 'scale' }), s('text', { x: 14, y: H - 18, class: 'scale' }, step < 1000 ? step + ' m' : step / 1000 + ' km'));
    return svg;
  }
  const swatch = (kind) => (kind.startsWith('stop') ? s('svg', { viewBox: '0 0 24 16', class: 'update-map key', 'aria-hidden': 'true' }, s('g', { class: kind }, kind === 'stop ring' ? s('circle', { cx: 12, cy: 8, r: 6.5, class: 'ring' }) : kind === 'stop new' ? s('rect', { x: 6, y: 2, width: 12, height: 12, transform: 'rotate(45 12 8)' }) : s('circle', { cx: 12, cy: 8, r: 5 })))
    : s('svg', { viewBox: '0 0 24 16', class: 'update-map key', 'aria-hidden': 'true' }, s('g', { class: kind }, s('path', { d: 'M2 8h20', class: kind.includes('link') ? 'straight' : 'line' }))));
  function map({ h, route, stops, zoom, setZoom, width, many, btn }) {
    const list = (state) => route.segments.filter((x) => x.state === state), at = (state) => route.stops.filter((x) => x.state === state), name = (i) => stops[i].name, pairs = (l) => l.map((x) => name(x.from) + ' → ' + name(x.to)).join('; ');
    const added = list('new'), dropped = list('dropped'), slower = route.segments.filter((x) => x.state === 'kept' && x.retimed), lost = route.stops.filter((x) => !stops[x.stop].lat), direct = route.segments.filter((x) => x.state !== 'dropped' && x.straight.some(Boolean));
    const facts = [[at('new'), 'New stops'], [at('dropped'), 'Stops no longer used'], [at('retimed'), 'Stops with new times']].filter(([l]) => l.length).map(([l, text]) => h('li', null, h('b', null, text + ': '), l.map((x) => name(x.stop)).join('; ')))
      .concat([[direct, 'Straight line, not a road'], [added, 'New segments'], [dropped, 'Segments no longer used'], [slower, 'Segments with another travel time']].filter(([l]) => l.length).map(([l, text]) => h('li', null, h('b', null, text + ': '), pairs(l))));
    const text = 'Map of the route. ' + [many(at('new').length, 'new stop'), many(at('retimed').length, 'stop') + ' with new times', many(added.length, 'new segment'), many(dropped.length, 'segment') + ' no longer used', many(direct.length, 'segment') + ' with a straight line that is not a road'].join(', ') + '. Details follow as text.';
    const fresh = new Set(at('new').map((x) => x.stop)), ways = direct.filter((x) => fresh.has(x.from) || fresh.has(x.to)), detours = [...fresh].filter((i) => ways.some((x) => x.from === i || x.to === i)), view = typeof zoom === 'number' && !detours.includes(zoom) ? 'near' : zoom, svg = picture({ route, stops, zoom: view, direct: ways, width, label: text }), changes = added.length + dropped.length + at('new').length > 0;
    if (!svg) return h('p', { class: 'update-empty' }, 'There is nothing to show on the map.');
    const key = [[at('new'), 'stop new', 'New stop'], [at('retimed'), 'stop retimed', 'New times'], [at('kept'), 'stop kept', 'Same times'], [added, 'seg new', 'New segment'], [direct, 'seg new link', 'Straight line, not a road'], [ways, 'stop ring', 'Stop reached by a straight line'], [dropped, 'seg dropped', 'No longer used'], [slower, 'seg kept retimed', 'Other travel time'], [list('kept'), 'seg kept', 'Same segment']].filter(([l]) => l.length);
    return h('div', { class: 'update-mapbox' }, svg, h('ul', { class: 'update-key' }, key.map(([, kind, label]) => h('li', null, swatch(kind), label))),
      changes && h('div', { class: 'pdf-actions' }, [['whole', 'Whole route', 'whole'], ['near', 'Changed part', 'near'], ...detours.map((i) => [i, 'Straight line to ' + name(i), 'stop ' + stops[i].id])].map(([value, text, key]) => btn(text, () => setZoom(value), { 'aria-pressed': String(view === value), 'data-key': 'map ' + key }))),
      facts.length > 0 ? h('ul', { class: 'update-facts' }, facts) : h('p', null, 'The route and the times stay as they are.'),
      lost.length > 0 && h('p', null, 'Without a position in the feed, so not on the map: ' + lost.map((x) => name(x.stop)).join('; ') + '.'),
      h('p', { class: 'update-hint' }, 'Solid lines are the route shapes of the feed. Dotted lines are straight: they lead to a new stop, or join stops of a trip without a shape. They are estimates and do not follow roads. There is no background map, because the page works without a network connection.'));
  }

  return Object.freeze({ timetable, map });
}());
