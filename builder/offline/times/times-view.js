/* TimesView: draws the departures of one day as a table and as a time–distance diagram. Both show the same values from TimesCore.
   Time runs from left to right, the stops from top to bottom. Lines differ in form as well as in colour. */
window.TimesView = (function () {
  'use strict';

  const Core = window.TimesCore, TOP = 26, ROW = 17, PAD = 14, REACH = 12;
  function s(tag, props, ...kids) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props || {})) if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v);
    n.append(...kids.filter(Boolean));
    return n;
  }
  const minutes = (t) => (t > 0 ? '+' : t < 0 ? '−' : '±') + (Math.abs(t) % 60 ? Math.floor(Math.abs(t) / 60) + ':' + String(Math.abs(t) % 60).padStart(2, '0') : Math.abs(t) / 60) + ' min';

  /* ---------- table ---------- */
  const quiet = (h, text) => h('span', { class: 'update-quiet' }, text);
  // The content of one cell. bad is true if the time cannot be right, clash if another departure is in the way.
  function cell(h, v, k, bad, clash) {
    if (k < 0) return [quiet(h, 'Does not stop'), h('span', { 'aria-hidden': 'true' }, '·')];
    const a = v.arr[k], d = v.dep[k], now = Core.at(v, k), old = v.made ? null : Core.at(v.trip, k), stay = a !== null && d !== null && a !== d, changed = !v.made && (a !== v.trip.arr[k] || d !== v.trip.dep[k]);
    if (now === null) return [quiet(h, 'No time in the feed'), h('span', { 'aria-hidden': 'true' }, '–')];
    const text = stay ? [h('small', null, 'arr ' + Core.hm(a)), h('br'), Core.hm(d)] : Core.hm(now), warn = (bad || clash) && [' ', h('b', { class: 'studio-sign', 'aria-hidden': 'true' }, '!'), quiet(h, bad ? ' Not possible' : ' Conflict')];
    if (v.made) return [h('ins', null, quiet(h, 'New: '), text), warn];
    if (!changed) return [text, warn];
    const was = v.trip.arr[k] !== null && v.trip.dep[k] !== null && v.trip.arr[k] !== v.trip.dep[k] ? Core.hm(v.trip.arr[k]) + '/' + Core.hm(v.trip.dep[k]) : Core.hm(old);
    return [h('del', null, quiet(h, 'Feed: '), was), ' ', h('ins', null, quiet(h, 'Now: '), text), warn];
  }
  const state = (v, k) => (k < 0 ? 'none' : v.made ? 'new' : v.changed && (v.arr[k] !== v.trip.arr[k] || v.dep[k] !== v.trip.dep[k]) ? 'changed' : '');
  /* m: {h, runs, group, stops, sel: {id, row}, picked: Set, bad: id -> Set of positions, clash: Set of 'id|row', gaps: id -> gap, row: stop of the intervals,
     pick(id, on)}. Row -1 is the head. Exactly one cell can be reached with Tab; the arrow keys move from there. */
  function table(m) {
    const { h, runs, group, stops, sel, picked } = m, spots = runs.map((v) => { const out = []; v.rows.forEach((r, k) => { out[r] = k; }); return out; });
    const here = (id, row) => sel.id === id && sel.row === row, base = (v, row) => ({ 'data-id': v.id, 'data-r': String(row), 'data-key': 'cell ' + v.id + ' ' + row, tabindex: here(v.id, row) ? '0' : '-1' });
    const head = (v) => {
      const cannot = m.bad.get(v.id), text = v.made ? 'New' : v.changed ? 'Changed' : 'Feed';
      return h('th', { scope: 'col', ...base(v, -1), 'aria-selected': String(picked.has(v.id)), 'data-state': v.made ? 'added' : v.changed ? 'changed' : 'same', class: sel.id === v.id ? 'on' : null },
        h('input', { type: 'checkbox', tabindex: '-1', checked: picked.has(v.id), 'aria-label': 'Select ' + Core.hm(Core.begin(v)), onchange: (e) => m.pick(v.id, e.target.checked) }), h('b', null, Core.hm(Core.begin(v))), h('span', null, text + (cannot && cannot.size ? ' · not possible' : '')), h('small', { title: v.id }, v.made ? 'copy of ' + v.trip.id : v.id));
    };
    return h('table', { id: 'studio-matrix', role: 'grid', 'aria-multiselectable': 'true', 'aria-label': 'Times at each stop for each departure', 'aria-describedby': 'studio-matrix-help' },
      h('thead', null, h('tr', null, h('th', { scope: 'col' }, 'Stop'), runs.map(head)),
        h('tr', { class: 'studio-gaps' }, h('th', { scope: 'row' }, 'Interval', h('small', null, 'at ' + stops[group.stops[m.row]].name)), runs.map((v) => { const g = m.gaps.get(v.id); return h('td', { class: g && g.state !== 'ok' ? 'uneven' : null }, g ? [minutes(g.gap).slice(1), g.state !== 'ok' && h('small', null, g.state === 'close' ? ' too close' : ' irregular')] : [quiet(h, 'None'), h('span', { 'aria-hidden': 'true' }, '–')]); }))),
      h('tbody', null, group.stops.map((stop, row) => h('tr', null, h('th', { scope: 'row' }, stops[stop].name, h('small', null, stops[stop].id)), runs.map((v, i) => { const k = spots[i][row] ?? -1, bad = k >= 0 && m.bad.has(v.id) && m.bad.get(v.id).has(k), clash = m.clash.has(v.id + '|' + row); return h('td', { ...base(v, row), class: [state(v, k), sel.id === v.id && 'on', (bad || clash) && 'odd'].filter(Boolean).join(' ') || null }, cell(h, v, k, bad, clash)); })))));
  }

  /* ---------- diagram ---------- */
  // Stops lie as far apart as they are, but never so close that their names overlap.
  function heights(group, stops) {
    const l = group.stops.map((x) => stops[x]), far = l.slice(1).map((b, i) => (b.lat && l[i].lat ? UpdateCore.metres(l[i], b) : 0)), all = far.reduce((a, b) => a + b, 0), least = ROW * far.length, more = Math.max(0, Math.min(620, Math.max(230, 25 * far.length)) - least);
    let y = TOP + 12;
    return [y, ...far.map((d) => (y += ROW + (all ? more * d / all : more / far.length)))];
  }
  const dot = (x, y, r) => `M${(x - r).toFixed(1)} ${y.toFixed(1)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 ${-2 * r} 0`;
  const diamond = (x, y, r) => `M${x.toFixed(1)} ${(y - r).toFixed(1)}l${r} ${r}l${-r} ${r}l${-r} ${-r}z`;
  const spots = (v, x, y) => v.rows.flatMap((row, k) => (Core.at(v, k) === null ? [] : [{ id: v.id, k, row, x: x(Core.at(v, k)), y: y[row], in: x(v.arr[k] ?? v.dep[k]), out: x(v.dep[k] ?? v.arr[k]) }]));
  const path = (l) => l.map((p, i) => (i ? 'L' : 'M') + p.in.toFixed(1) + ' ' + p.y.toFixed(1) + (p.out !== p.in ? 'L' + p.out.toFixed(1) + ' ' + p.y.toFixed(1) : '')).join('');
  // One departure: the feed below, the current version above it, and the difference between them.
  function trip(m, v, selected) {
    const { x, y, stops, group } = m, l = spots(v, x, y), moved = v.changed && !v.made, was = moved ? spots({ ...v, arr: v.trip.arr, dep: v.trip.dep }, x, y) : null, bad = m.bad.get(v.id) || new Set();
    const g = s('g', { class: 'run ' + (v.made ? 'new' : moved ? 'changed' : 'same') + (selected ? ' on' : ''), 'data-trip': v.id }, s('title', {}, (v.made ? 'New departure ' : 'Trip ' + v.id + ' ') + Core.hm(Core.begin(v))));
    if (was && m.overlay) g.append(s('path', { class: 'between', d: path(l) + [...was].reverse().map((p) => 'L' + p.out.toFixed(1) + ' ' + p.y.toFixed(1) + (p.out !== p.in ? 'L' + p.in.toFixed(1) + ' ' + p.y.toFixed(1) : '')).join('') + 'Z' }), s('path', { class: 'was', d: path(was) }));
    if (selected) g.append(s('path', { class: 'halo', d: path(l) }));
    g.append(s('path', { class: 'line', d: path(l) }), s('path', { class: 'dots', d: l.map((p) => (v.made ? diamond(p.x, p.y, 4.5) : dot(p.x, p.y, moved ? 3.5 : 2.2))).join('') }));
    const odd = l.filter((p) => bad.has(p.k) || m.clash.has(v.id + '|' + p.row));
    if (odd.length) g.append(s('path', { class: 'clash', d: odd.map((p) => `M${(p.x - 7).toFixed(1)} ${(p.y - 7).toFixed(1)}h14v14h-14z`).join('') }));
    if (selected) for (const p of l) {
      const now = Core.at(v, p.k), old = v.made ? null : Core.at(v.trip, p.k), here = m.sel.row === p.row;
      g.append(s('g', { class: 'grip' + (here ? ' here' : ''), role: 'slider', tabindex: here ? '0' : '-1', 'data-key': 'grip ' + p.k, 'data-k': p.k, 'aria-orientation': 'horizontal', 'aria-label': 'Time at ' + stops[group.stops[p.row]].name, 'aria-valuemin': 0, 'aria-valuemax': 172799, 'aria-valuenow': now, 'aria-valuetext': Core.hm(now) + (old !== null && old !== now ? ', in the feed ' + Core.hm(old) : ''), 'aria-describedby': 'studio-diagram-help' }, s('circle', { class: 'area', cx: p.x, cy: p.y, r: 13 }), v.made ? s('path', { class: 'knob', d: diamond(p.x, p.y, 7) }) : s('circle', { class: 'knob', cx: p.x, cy: p.y, r: 5.5 })));
    }
    return g;
  }
  // Labels with the difference to the feed. Only where there is room, because the table has them all.
  function deltas(m) {
    const taken = [], g = s('g', { class: 'delta', 'aria-hidden': 'true' });
    for (const v of [...m.runs].sort((a, b) => (b.id === m.sel.id) - (a.id === m.sel.id))) {
      if (!v.changed) continue;
      const p = spots(v, m.x, m.y).find((q) => v.made || Core.at(v, q.k) !== Core.at(v.trip, q.k));
      if (!p) continue;
      const text = v.made ? 'new' : minutes(Core.at(v, p.k) - Core.at(v.trip, p.k)), w = text.length * 6.4 + 6, side = v.id === m.sel.id ? 16 : 8, box = [p.x + side, p.y - 15, p.x + side + w, p.y];
      if (box[2] > m.wide || taken.some((b) => box[0] < b[2] && b[0] < box[2] && box[1] < b[3] && b[1] < box[3])) continue;
      taken.push(box); g.append(s('text', { x: box[0], y: p.y - 4 }, text));
    }
    return g;
  }
  const STEPS = [5, 10, 15, 30, 60, 120, 180];
  /* m: {runs, group, stops, sel, bad, clash, overlay, width, scale: pixels for a minute, 0 to fit, or null for a scale that can be read, narrow}. Adds x, y, points, wide and scale to m. */
  function diagram(m) {
    const { runs, group, stops } = m, spans = runs.flatMap((v) => [UpdateCore.span(v), ...(v.made ? [] : [UpdateCore.span(v.trip)])]), left = m.narrow ? 104 : 172, room = m.width - left - 2;
    const from = Math.floor((Math.min(...spans.map((x) => x[0])) - 300) / 1800) * 1800, to = Math.ceil((Math.max(...spans.map((x) => x[1])) + 300) / 1800) * 1800, fit = (room - 2 * PAD) / ((to - from) / 60);
    m.scale = Math.min(24, Math.max(fit, m.scale ?? 1.2)); // 0 shows the whole period.
     m.fit = fit; m.from = from; m.to = to;
    m.wide = Math.max(room, (to - from) / 60 * m.scale + 2 * PAD); m.x = (t) => (t - from) / 60 * m.scale + PAD; m.time = (x) => from + (x - PAD) / m.scale * 60;
    m.y = heights(group, stops);
    const high = m.y.at(-1) + 18, step = STEPS.find((n) => n * m.scale >= 46) || 240, lines = [], hours = [];
    for (let t = Math.ceil(from / 60 / step) * step * 60; t <= to; t += step * 60) { const x = m.x(t); lines.push(s('path', { class: t % 86400 ? 'tick' : 'tick midnight', d: `M${x.toFixed(1)} ${TOP}V${high}` })); hours.push(s('text', { class: 'hour', x: x.toFixed(1), y: 16, 'text-anchor': 'middle' }, Core.hm(t))); }
    const cut = (text, n) => (text.length > n ? text.slice(0, n - 4).trim() + '…' + text.slice(-3) : text); // Keeps the platform at the end.
    const names = s('svg', { class: 'studio-names', width: left, height: high, viewBox: `0 0 ${left} ${high}`, 'aria-hidden': 'true' }, ...m.y.map((y, i) => s('text', { x: left - 8, y: y + 4, 'text-anchor': 'end', class: m.sel.row === i ? 'on' : null }, s('title', {}, stops[group.stops[i]].name), cut(stops[group.stops[i]].name, m.narrow ? 14 : 25))));
    const ordered = [...runs].sort((a, b) => a.changed - b.changed).filter((v) => v.id !== m.sel.id), mine = runs.find((v) => v.id === m.sel.id);
    const plot = s('svg', { class: 'studio-plot', width: m.wide, height: high, viewBox: `0 0 ${m.wide} ${high}`, role: 'group', 'aria-label': 'Time–distance diagram: ' + runs.length + ' departures, ' + Core.hm(from) + ' to ' + Core.hm(to) + '. The table above has the same times.' },
      s('g', { 'aria-hidden': 'true' }, ...lines, ...m.y.map((y) => s('path', { class: 'level', d: `M0 ${y.toFixed(1)}H${m.wide}` })), ...hours), ...ordered.map((v) => trip(m, v, false)), mine && trip(m, mine, true), deltas(m), s('g', { class: 'readout', 'aria-hidden': 'true' }));
    m.points = runs.flatMap((v) => spots(v, m.x, m.y));
    return { names, plot };
  }
  // The nearest point to a place in the diagram. The selected departure goes first.
  function nearest(m, x, y, reach = REACH) {
    let best = null;
    for (const p of m.points) { const d = Math.hypot(p.x - x, p.y - y) - (p.id === m.sel.id ? 4 : 0); if (d <= reach && (!best || d < best.d)) best = { ...p, d }; }
    return best;
  }
  function readout(m, plot, p, text) {
    const g = plot.querySelector('.readout');
    if (!p) { g.replaceChildren(); return; }
    const w = text.length * 6.6 + 14, x = Math.min(m.wide - w - 2, Math.max(2, p.x + 12)), y = p.y > 60 ? p.y - 34 : p.y + 14;
    g.replaceChildren(s('rect', { x, y, width: w, height: 22, rx: 5 }), s('text', { x: x + 7, y: y + 15 }, text));
  }
  const swatch = (kind) => s('svg', { width: 34, height: 16, viewBox: '0 0 34 16', class: 'studio-swatch', 'aria-hidden': 'true' }, kind === 'clash' ? s('path', { class: 'clash', d: 'M11 2h12v12h-12z' }) : s('g', { class: 'run ' + kind }, kind === 'was' ? s('path', { class: 'was', d: 'M1 8H33' }) : s('path', { class: 'line', d: 'M1 8H33' }), kind === 'was' ? null : s('path', { class: 'dots', d: kind === 'new' ? diamond(17, 8, 4.5) : dot(17, 8, kind === 'changed' ? 3.5 : 2.2) })));

  return { table, cell, state, diagram, trip, nearest, readout, swatch, minutes };
}());
