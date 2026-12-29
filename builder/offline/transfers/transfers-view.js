/* TransfersView: offline SVG schematic map for Transfer Review Center (P15.3.2).
   Zero external tiles or network calls. Renders stop clusters, exact GTFS IDs,
   and directed transfer arrows with distinct color + dash patterns for status. */
window.TransfersView = (function () {
  'use strict';

  const NS = 'http://www.w3.org/2000/svg';

  function el(tag, attrs, ...kids) {
    const n = document.createElementNS(NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v !== undefined && v !== null && v !== false) n.setAttribute(k, String(v));
    }
    for (const k of kids.flat(3)) {
      if (k !== null && k !== undefined && k !== false) n.append(k);
    }
    return n;
  }

  function toNum(v) {
    if (v === null || v === undefined || String(v).trim() === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function renderMap({ items = [], clusters = [], stops = [], selectedKey = '', onSelect = null }) {
    const stopById = new Map((stops || []).map((s) => [s.id, s]));
    const pts = [];
    const seen = new Set();
    const pushStop = (id) => {
      if (seen.has(id)) return;
      const s = stopById.get(id);
      if (!s) return;
      const lat = toNum(s.lat), lon = toNum(s.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) return;
      seen.add(id);
      pts.push({ id: s.id, name: s.name, lat, lon });
    };

    for (const it of items) {
      pushStop(it.fromStopId);
      pushStop(it.toStopId);
    }
    if (!pts.length) {
      for (const cl of clusters.slice(0, 12)) {
        for (const sid of cl.stopIds) pushStop(sid);
      }
    }
    if (!pts.length) {
      return { svg: null, summary: 'No stop coordinates available for the transfer review map.' };
    }

    const width = 920, height = 270, pad = 54;
    const lats = pts.map((p) => p.lat), lons = pts.map((p) => p.lon);
    const minLat = Math.min(...lats), maxLat = Math.max(...lats);
    const minLon = Math.min(...lons), maxLon = Math.max(...lons);
    const midLat = ((minLat + maxLat) / 2) * (Math.PI / 180);
    const cosLat = Math.max(0.15, Math.cos(midLat));
    const spanX = Math.max(0.0005, (maxLon - minLon) * cosLat);
    const spanY = Math.max(0.0005, maxLat - minLat);
    const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
    const offX = (width - spanX * scale) / 2;
    const offY = (height - spanY * scale) / 2;

    const proj = (p) => ({
      x: offX + (p.lon - minLon) * cosLat * scale,
      y: height - offY - (p.lat - minLat) * scale,
    });
    const pos = new Map(pts.map((p) => [p.id, proj(p)]));

    const svg = el('svg', {
      viewBox: '0 0 ' + width + ' ' + height,
      class: 'trf-map-svg',
      role: 'img',
      'aria-label': 'Offline schematic map of stop clusters and directed transfer pairs',
    },
    el('title', {}, 'Transfer Review Center map'),
    el('desc', {}, pts.length + ' stops, ' + items.length + ' directed transfer pair(s), ' + clusters.length + ' suggested cluster(s). No external tiles.'),
    el('rect', { x: 0, y: 0, width, height, rx: 10, fill: '#f7f8f3', stroke: '#cbd5ce' }));

    const arrowColor = { unk: '#b45309', ok: '#15803d', bad: '#a8371f', rej: '#64748b' };
    function drawArrowHead(tipX, tipY, fromX, fromY, color) {
      const ang = Math.atan2(tipY - fromY, tipX - fromX);
      const len = 8, spread = 0.45;
      const x1 = tipX - len * Math.cos(ang - spread), y1 = tipY - len * Math.sin(ang - spread);
      const x2 = tipX - len * Math.cos(ang + spread), y2 = tipY - len * Math.sin(ang + spread);
      return el('path', {
        d: `M${x1.toFixed(1)} ${y1.toFixed(1)} L${tipX.toFixed(1)} ${tipY.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)} z`,
        fill: color,
        'aria-hidden': 'true',
      });
    }

    // Draw cluster halos for clusters visible in this map
    for (const cl of clusters) {
      const members = cl.stopIds.map((id) => pos.get(id)).filter(Boolean);
      if (members.length < 2) continue;
      const cx = members.reduce((s, m) => s + m.x, 0) / members.length;
      const cy = members.reduce((s, m) => s + m.y, 0) / members.length;
      const rad = Math.max(18, Math.max(...members.map((m) => Math.hypot(m.x - cx, m.y - cy))) + 14);
      svg.append(el('circle', {
        cx: cx.toFixed(1),
        cy: cy.toFixed(1),
        r: rad.toFixed(1),
        class: 'trf-cluster-halo ' + cl.confidence,
      }, el('title', {}, cl.label + ' (' + cl.confidence + ' confidence): ' + cl.stopIds.join(', '))));
    }

    // Draw directed transfer arrows (offset slightly so A->B and B->A never overlap!)
    for (const it of items) {
      const p1 = pos.get(it.fromStopId), p2 = pos.get(it.toStopId);
      if (!p1 || !p2) continue;
      const dx = p2.x - p1.x, dy = p2.y - p1.y;
      const len = Math.max(1, Math.hypot(dx, dy));
      const nx = -dy / len, ny = dx / len;
      const curve = it.hasReversePair ? 18 : 8;
      const mx = (p1.x + p2.x) / 2 + nx * curve;
      const my = (p1.y + p2.y) / 2 + ny * curve;
      const isBad = it.hasConflict;
      const isRej = it.resolved.status === 'rejected';
      const isOk = it.resolved.known && !isBad;
      const cls = isBad ? 'bad' : isRej ? 'rej' : isOk ? 'ok' : 'unk';
      const isSel = it.key === selectedKey;

      const d = len < 22
        ? `M${p1.x.toFixed(1)} ${p1.y.toFixed(1)} C${(p1.x + nx * 30).toFixed(1)} ${(p1.y + ny * 30).toFixed(1)} ${(p2.x + nx * 30).toFixed(1)} ${(p2.y + ny * 30).toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`
        : `M${p1.x.toFixed(1)} ${p1.y.toFixed(1)} Q${mx.toFixed(1)} ${my.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;

      const edge = el('path', {
        d,
        class: 'trf-edge ' + cls + (isSel ? ' sel' : '') + (it.actor === 'driver' ? ' driver' : ''),
        tabindex: onSelect ? '0' : undefined,
        role: onSelect ? 'button' : undefined,
        'aria-label': it.fromStopId + ' to ' + it.toStopId + ' (' + it.count + ', ' + (it.resolved.known ? it.resolved.seconds + ' s' : it.resolved.status) + ')',
      }, el('title', {}, it.fromStopId + ' → ' + it.toStopId + ' · ' + it.count + ' transition(s) · ' + it.movementLabel + ' · ' + (it.resolved.known ? it.resolved.seconds + ' s' : it.resolved.status)));
      if (onSelect) {
        edge.addEventListener('click', () => onSelect(it.key));
        edge.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onSelect(it.key); } });
      }
      svg.append(edge);
      // Inline arrowhead polygon near the midpoint/target
      const headRefX = len < 22 ? p2.x + nx * 30 : mx;
      const headRefY = len < 22 ? p2.y + ny * 30 : my;
      const ax = len < 22 ? (p1.x + p2.x) / 2 + nx * 22.5 : (0.25 * p1.x + 0.5 * mx + 0.25 * p2.x);
      const ay = len < 22 ? (p1.y + p2.y) / 2 + ny * 22.5 : (0.25 * p1.y + 0.5 * my + 0.25 * p2.y);
      const tx = len < 22 ? p2.x : p2.x;
      const ty = len < 22 ? p2.y : p2.y;
      svg.append(drawArrowHead(len < 22 ? ax : (ax * 0.4 + tx * 0.6), len < 22 ? ay : (ay * 0.4 + ty * 0.6), len < 22 ? p1.x + nx * 30 : headRefX, len < 22 ? p1.y + ny * 30 : headRefY, arrowColor[cls]));

      const lx = len < 22 ? (p1.x + p2.x) / 2 + nx * 36 : mx;
      const ly = len < 22 ? (p1.y + p2.y) / 2 + ny * 36 : my;
      const anchor = lx < 130 ? 'start' : lx > width - 130 ? 'end' : 'middle';
      svg.append(el('text', {
        x: lx.toFixed(1),
        y: (ly - 6).toFixed(1),
        class: 'trf-edge-label ' + cls,
        'text-anchor': anchor,
      }, it.fromStopId + '→' + it.toStopId + ' (' + it.count + ')'));
    }

    // Draw stops with preserved GTFS IDs
    pts.forEach((p, idx) => {
      const c = pos.get(p.id);
      const labelY = idx % 2 === 0 ? c.y + 18 : c.y - 10;
      svg.append(
        el('circle', { cx: c.x.toFixed(1), cy: c.y.toFixed(1), r: '5.5', class: 'trf-stop-dot' },
          el('title', {}, p.id + ' · ' + p.name)),
        el('text', { x: c.x.toFixed(1), y: labelY.toFixed(1), class: 'trf-stop-label', 'text-anchor': 'middle' }, p.id)
      );
    });

    return {
      svg,
      summary: 'Offline schematic (no map tiles): ' + pts.length + ' stop(s), ' + items.length + ' directed pair(s), ' + clusters.length + ' cluster suggestion(s).',
    };
  }

  return Object.freeze({ renderMap });
}());
