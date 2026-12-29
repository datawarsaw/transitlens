/* ScenariosView: offline SVG schematic map comparison between Scenario A and Scenario B.
   Zero external tiles or network requests. Provides accessible title, desc and text legend. */
window.ScenariosView = (function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs, ...kids) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v !== undefined && v !== null && v !== false) n.setAttribute(k, String(v));
    }
    for (const k of kids) {
      if (k !== null && k !== undefined && k !== false) n.append(k);
    }
    return n;
  }

  function renderMap({ stops, groups, editA, editB, days, day, scope, nameA, nameB }) {
    const TC = window.TimesCore;
    const width = 760, height = 280, pad = 28;
    const stopIdxSet = new Set();
    const segments = [];
    const shiftCount = new Map();
    const effScope = scope || new Set([day]);

    for (const g of groups || []) {
      const seq = g.stops || [];
      for (let i = 0; i < seq.length; i++) {
        stopIdxSet.add(seq[i]);
        if (i > 0) segments.push([seq[i - 1], seq[i]]);
      }
      const runsA = TC.runs(editA, g, day, { days, scope: effScope });
      const runsB = TC.runs(editB, g, day, { days, scope: effScope });
      const mapA = new Map(runsA.map((r) => [r.id, r]));
      const mapB = new Map(runsB.map((r) => [r.id, r]));
      for (const [id, rB] of mapB) {
        const rA = mapA.get(id);
        if (!rA) continue;
        for (let i = 0; i < seq.length; i++) {
          const tA = (rA.dep && Number.isFinite(rA.dep[i])) ? rA.dep[i] : (rA.arr && Number.isFinite(rA.arr[i]) ? rA.arr[i] : null);
          const tB = (rB.dep && Number.isFinite(rB.dep[i])) ? rB.dep[i] : (rB.arr && Number.isFinite(rB.arr[i]) ? rB.arr[i] : null);
          if (tA !== null && tB !== null && tA !== tB) {
            shiftCount.set(seq[i], (shiftCount.get(seq[i]) || 0) + 1);
          }
        }
      }
    }

    const toCoord = (v) => (v === null || v === undefined || v === '') ? NaN : Number(v);
    const pts = [...stopIdxSet]
      .map((i) => ({ idx: i, stop: stops[i], lat: stops[i] ? toCoord(stops[i].lat) : NaN, lon: stops[i] ? toCoord(stops[i].lon) : NaN }))
      .filter((p) => p.stop && Number.isFinite(p.lat) && Number.isFinite(p.lon));

    if (!pts.length) {
      return { svg: null, summary: 'No stop coordinates available for map comparison.' };
    }

    const lats = pts.map((p) => p.lat);
    const lons = pts.map((p) => p.lon);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLon = Math.min(...lons), maxLon = Math.max(...lons);
    const midLat = ((minLat + maxLat) / 2) * (Math.PI / 180);
    const cosLat = Math.max(0.15, Math.cos(midLat));
    const spanX = Math.max(1e-5, (maxLon - minLon) * cosLat);
    const spanY = Math.max(1e-5, maxLat - minLat);
    const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
    const offX = (width - spanX * scale) / 2;
    const offY = (height - spanY * scale) / 2;

    const proj = (st) => ({
      x: offX + (toCoord(st.lon) - minLon) * cosLat * scale,
      y: height - offY - (toCoord(st.lat) - minLat) * scale,
    });

    const changedStops = pts.filter((p) => shiftCount.has(p.idx));
    const svg = el('svg', {
      viewBox: '0 0 ' + width + ' ' + height,
      role: 'img',
      'aria-label': 'Route schematic comparing ' + nameA + ' and ' + nameB,
      class: 'scn-map-svg',
    },
      el('title', {}, nameA + ' vs ' + nameB + ' route comparison'),
      el('desc', {}, pts.length + ' stops plotted offline without background tiles. ' + changedStops.length + ' stops have shifted departure times between scenarios.'),
      el('rect', { x: 0, y: 0, width, height, rx: 8, fill: '#f8fafc', stroke: '#cbd5e1' })
    );

    const seenSeg = new Set();
    for (const [u, v] of segments) {
      const k = u + '>' + v;
      if (seenSeg.has(k)) continue;
      seenSeg.add(k);
      const su = stops[u], sv = stops[v];
      if (!su || !sv || !Number.isFinite(su.lat) || !Number.isFinite(sv.lat)) continue;
      const p1 = proj(su), p2 = proj(sv);
      svg.append(el('line', {
        x1: p1.x.toFixed(1),
        y1: p1.y.toFixed(1),
        x2: p2.x.toFixed(1),
        y2: p2.y.toFixed(1),
        stroke: '#64748b',
        'stroke-width': 2.5,
        'stroke-linecap': 'round',
        opacity: 0.7,
      }));
    }

    for (const { idx, stop } of pts) {
      const p = proj(stop);
      const shifts = shiftCount.get(idx) || 0;
      const g = el('g', {});
      if (shifts > 0) {
        g.append(el('circle', {
          cx: p.x.toFixed(1),
          cy: p.y.toFixed(1),
          r: 8,
          fill: '#fef3c7',
          stroke: '#d97706',
          'stroke-width': 2,
        }));
      }
      g.append(el('circle', {
        cx: p.x.toFixed(1),
        cy: p.y.toFixed(1),
        r: shifts > 0 ? 4 : 3.5,
        fill: shifts > 0 ? '#b45309' : '#0f766e',
        stroke: '#ffffff',
        'stroke-width': 1,
      }, el('title', {}, stop.name + ' [' + stop.id + ']' + (shifts ? ' · ' + shifts + ' shifted trip(s)' : ' · unchanged'))));
      svg.append(g);
    }

    // Label terminal stops cleanly without overlapping bounding boxes
    const primaryStops = (groups && groups[0] && Array.isArray(groups[0].stops)) ? groups[0].stops : [];
    const termIdx = primaryStops.length >= 2 ? [primaryStops[0], primaryStops[primaryStops.length - 1]] : [pts[0].idx, pts[pts.length - 1].idx];
    const terminals = [...new Set(termIdx)]
      .map((i) => pts.find((p) => p.idx === i))
      .filter(Boolean);
    const placedBoxes = [];
    for (const t of terminals) {
      const p = proj(t.stop);
      const label = t.stop.name.slice(0, 26);
      const textW = Math.max(40, label.length * 6.3);
      const textH = 14;
      const preferRight = p.x <= width / 2;
      const candidates = [
        { x: p.x + (preferRight ? 8 : -8), y: p.y + 4, anchor: preferRight ? 'start' : 'end' },
        { x: p.x + (preferRight ? -8 : 8), y: p.y + 4, anchor: preferRight ? 'end' : 'start' },
        { x: p.x, y: p.y - 12, anchor: 'middle' },
        { x: p.x, y: p.y + 18, anchor: 'middle' },
      ];
      let chosen = candidates[0];
      for (const c of candidates) {
        const left = c.anchor === 'start' ? c.x : c.anchor === 'end' ? c.x - textW : c.x - textW / 2;
        const right = left + textW;
        const top = c.y - textH + 2;
        const bottom = c.y + 2;
        const clamped = left >= 6 && right <= width - 6 && top >= 6 && bottom <= height - 6;
        const overlaps = placedBoxes.some((b) => !(right + 4 < b.left || left - 4 > b.right || bottom + 2 < b.top || top - 2 > b.bottom));
        if (clamped && !overlaps) { chosen = c; break; }
      }
      const left = chosen.anchor === 'start' ? chosen.x : chosen.anchor === 'end' ? chosen.x - textW : chosen.x - textW / 2;
      const clampedX = Math.max(8 + (chosen.anchor === 'end' ? textW : chosen.anchor === 'middle' ? textW / 2 : 0),
        Math.min(width - 8 - (chosen.anchor === 'start' ? textW : chosen.anchor === 'middle' ? textW / 2 : 0), chosen.x));
      const clampedY = Math.max(16, Math.min(height - 8, chosen.y));
      placedBoxes.push({ left: Math.max(6, left), right: Math.min(width - 6, left + textW), top: clampedY - textH + 2, bottom: clampedY + 2 });
      svg.append(el('text', {
        x: clampedX.toFixed(1),
        y: clampedY.toFixed(1),
        'text-anchor': chosen.anchor,
        'font-size': 11,
        fill: '#0f172a',
        'font-weight': 600,
        stroke: '#f8fafc',
        'stroke-width': 3,
        'paint-order': 'stroke',
      }, label));
    }

    const summary = pts.length + ' stops plotted offline (no map tiles; straight stop-to-stop schematic). '
      + (changedStops.length
        ? changedStops.length + ' stop(s) have shifted times between ' + nameA + ' and ' + nameB + '.'
        : 'No stop times shifted between ' + nameA + ' and ' + nameB + ' on matched trips.');
    return { svg, summary };
  }

  return { renderMap };
}());
