/* BlocksView: draws the vehicle blocks of one service date as an interactive Gantt chart.
   Each row is one vehicle block (plus Unassigned at the bottom). Time runs left to right, including past 24:00.
   Bars and connectors differ in pattern, border and text as well as colour. */
window.BlocksView = (function () {
  'use strict';

  const BC = window.BlocksCore, TOP = 28, ROW_H = 44, BAR_H = 26, PAD = 16;
  const STEPS = [15, 30, 60, 120, 180, 240];

  function s(tag, props, ...kids) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props || {})) if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v);
    n.append(...kids.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
    return n;
  }

  const dirArrow = (d) => (d === '0' ? '→' : d === '1' ? '←' : '•');
  const mins = (sec) => {
    const neg = sec < 0, a = Math.abs(Math.round(sec));
    const m = Math.floor(a / 60), r = a % 60;
    return (neg ? '−' : '') + m + (r ? ':' + String(r).padStart(2, '0') : '') + 'm';
  };
  const cut = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

  // Computes SVG { labels, plot } and attaches layout coordinates onto model `m`.
  function gantt(m) {
    const { dayInfo, selId, conflictsByTrip, width, narrow } = m;
    const rows = dayInfo.vehicles.map((v) => ({
      id: v.block,
      label: v.block,
      sub: v.runs.filter((r) => !r.ghost && !r.mate).length + 't' + (v.hasMate ? ' +other' : '') + (v.hasOvernight ? ' ☾' : ''),
      runs: v.runs,
      links: v.links,
      unassigned: false,
      hasConflict: v.hasConflict,
      hasUnknown: v.hasUnknown,
    }));
    if (dayInfo.unassigned.length) {
      rows.push({
        id: '',
        label: 'Unassigned',
        sub: dayInfo.unassigned.length + (dayInfo.unassigned.length === 1 ? ' trip' : ' trips'),
        runs: dayInfo.unassigned,
        links: [],
        unassigned: true,
        hasConflict: false,
        hasUnknown: false,
      });
    }
    const left = narrow ? 88 : 124;
    const room = Math.max(220, width - left - 2);
    const allRuns = rows.flatMap((r) => r.runs);
    const minT = allRuns.length ? Math.min(...allRuns.map((r) => r.start)) : 5 * 3600;
    const maxT = allRuns.length ? Math.max(...allRuns.map((r) => r.end)) : 24 * 3600;
    const from = Math.floor((Math.min(minT, maxT - 3600) - 900) / 3600) * 3600;
    const to = Math.ceil((Math.max(maxT, from + 3600) + 900) / 3600) * 3600;
    const fit = (room - 2 * PAD) / Math.max(60, (to - from) / 60);
    m.fit = fit;
    m.scale = Math.min(18, Math.max(fit, m.scale ?? Math.max(fit, narrow ? 0.55 : 0.95)));
    m.from = from;
    m.to = to;
    m.wide = Math.max(room, (to - from) / 60 * m.scale + 2 * PAD);
    m.x = (t) => (t - from) / 60 * m.scale + PAD;
    m.rows = rows;
    m.rowY = (idx) => TOP + idx * ROW_H;
    m.rowAtY = (y) => {
      if (!rows.length) return -1;
      const idx = Math.floor((y - TOP) / ROW_H);
      return Math.max(0, Math.min(rows.length - 1, idx));
    };

    const high = TOP + Math.max(1, rows.length) * ROW_H + 10;
    const step = STEPS.find((n) => n * m.scale >= 50) || 240;
    const ticks = [], hours = [];
    for (let t = Math.ceil(from / 60 / step) * step * 60; t <= to; t += step * 60) {
      const x = m.x(t);
      const isMid = t > 0 && t % BC.DAY === 0;
      ticks.push(s('path', { class: isMid ? 'blk-tick midnight' : 'blk-tick', d: `M${x.toFixed(1)} ${TOP}V${high}` }));
      hours.push(s('text', { class: isMid ? 'blk-hour midnight' : 'blk-hour', x: x.toFixed(1), y: 18, 'text-anchor': 'middle' }, BC.hm(t)));
    }

    // Left frozen vehicle label column
    const labelNodes = [];
    rows.forEach((row, i) => {
      const y = m.rowY(i);
      labelNodes.push(
        s('g', { class: 'blk-label-row' + (row.unassigned ? ' unassigned' : '') + (row.hasConflict ? ' bad' : row.hasUnknown ? ' unk' : ''), 'data-row-idx': i, 'data-block': row.id },
          s('rect', { x: 0, y, width: left, height: ROW_H, class: 'blk-label-bg' }),
          s('line', { x1: 0, y1: y + ROW_H, x2: left, y2: y + ROW_H, class: 'blk-gridline' }),
          s('text', { x: 10, y: y + 19, class: 'blk-label-name' }, s('title', {}, row.label), cut(row.label, narrow ? 10 : 14)),
          s('text', { x: 10, y: y + 34, class: 'blk-label-sub' }, row.sub),
          (row.hasConflict || row.hasUnknown) && s('text', { x: left - 12, y: y + 22, class: row.hasConflict ? 'blk-row-flag bad' : 'blk-row-flag unk', 'text-anchor': 'middle', 'aria-hidden': 'true' }, row.hasConflict ? '!' : '?')
        )
      );
    });
    const labels = s('svg', { class: 'blk-labels', width: left, height: high, viewBox: `0 0 ${left} ${high}`, 'aria-hidden': 'true' },
      s('rect', { x: 0, y: 0, width: left, height: TOP, class: 'blk-corner' }),
      s('text', { x: 10, y: 18, class: 'blk-corner-text' }, 'Vehicle'),
      s('line', { x1: 0, y1: TOP, x2: left, y2: TOP, class: 'blk-gridline' }),
      ...labelNodes
    );

    const rowBg = [], linkNodes = [], barNodes = [], dropLayer = s('g', { class: 'blk-drop-layer', 'aria-hidden': 'true' });
    // Pure inline SVG diagonal hatch lines (no CSS pattern references, keeping strict CSP/offline checks clean).
    const hatch = (x, y, w, h, step, cls) => {
      if (w < 6 || h < 6) return null;
      let d = '';
      for (let i = -h; i < w; i += step) {
        const ax = Math.max(x, x + i), bx = Math.min(x + w, x + i + h);
        const ay = y + (ax - (x + i)), by = y + (bx - (x + i));
        if (bx > ax) d += `M${ax.toFixed(1)} ${by.toFixed(1)}L${bx.toFixed(1)} ${ay.toFixed(1)}`;
      }
      return d ? s('path', { d, class: cls, 'aria-hidden': 'true' }) : null;
    };

    rows.forEach((row, i) => {
      const y = m.rowY(i), midY = y + ROW_H / 2;
      rowBg.push(s('rect', { x: 0, y, width: m.wide, height: ROW_H, class: 'blk-lane' + (row.unassigned ? ' unassigned' : i % 2 ? ' alt' : ''), 'data-row-idx': i, 'data-block': row.id }));
      rowBg.push(s('line', { x1: 0, y1: y + ROW_H, x2: m.wide, y2: y + ROW_H, class: 'blk-gridline' }));

      // Layovers, deadheads, unknown transfers & overlaps
      for (const lk of row.links) {
        const x1 = m.x(lk.from.end), x2 = m.x(lk.to.start);
        if (lk.type === 'overlap') {
          const ox1 = Math.max(m.x(lk.from.start), m.x(lk.to.start)), ox2 = Math.min(m.x(lk.from.end), m.x(lk.to.end));
          if (ox2 > ox1) {
            const ow = Math.max(3, ox2 - ox1);
            linkNodes.push(s('g', {},
              s('title', {}, `Overlap on ${row.label}: ${lk.from.id} and ${lk.to.id} (${mins(lk.gap)})`),
              s('rect', { x: ox1, y: y + 5, width: ow, height: ROW_H - 10, class: 'blk-overlap', rx: 3 }),
              hatch(ox1, y + 5, ow, ROW_H - 10, 7, 'blk-stripe bad')
            ));
          }
          continue;
        }
        const w = x2 - x1;
        if (w < 1) continue;
        const cls = lk.type === 'unknown_transfer' ? 'unk' : lk.type === 'deadhead_conflict' ? 'bad' : lk.type === 'short_layover' ? 'short' : lk.sameStop ? 'layover' : 'deadhead';
        const tip = lk.type === 'unknown_transfer'
          ? `Unknown transfer ${lk.fromStopId} → ${lk.toStopId} (gap ${mins(lk.gap)}; deadhead not configured)`
          : lk.type === 'deadhead_conflict'
            ? `Deadhead conflict ${lk.fromStopId} → ${lk.toStopId}: gap ${mins(lk.gap)} < deadhead ${mins(lk.deadhead)}`
            : lk.type === 'short_layover'
              ? `Short layover: ${mins(lk.layover)} (gap ${mins(lk.gap)}, deadhead ${mins(lk.deadhead)})`
              : lk.sameStop
                ? `Layover ${mins(lk.layover)} at ${lk.fromStopId}`
                : `Deadhead ${mins(lk.deadhead)} (${lk.fromStopId} → ${lk.toStopId}), layover ${mins(lk.layover)}`;
        linkNodes.push(s('g', { class: 'blk-link ' + cls },
          s('title', {}, tip),
          s('line', { x1, y1: midY, x2, y2: midY, class: 'blk-link-line' }),
          w >= 20 && s('text', { x: (x1 + x2) / 2, y: midY - 4, 'text-anchor': 'middle', class: 'blk-link-txt' },
            lk.type === 'unknown_transfer' ? '?' : lk.type === 'deadhead_conflict' ? '!' : !lk.sameStop ? 'DH ' + mins(lk.deadhead) : mins(lk.layover)),
          lk.type === 'unknown_transfer' && w >= 12 && w < 20 && s('text', { x: (x1 + x2) / 2, y: midY - 4, 'text-anchor': 'middle', class: 'blk-link-txt' }, '?')
        ));
      }

      // Trip bars
      const barY = y + (ROW_H - BAR_H) / 2;
      for (const r of row.runs) {
        const x1 = m.x(r.start), x2 = m.x(r.end), w = Math.max(8, x2 - x1);
        const list = (conflictsByTrip && conflictsByTrip.get(r.id)) || [];
        const hasHard = list.some((c) => c.type !== 'unknown_transfer' && c.block === row.id);
        const hasUnk = list.some((c) => c.type === 'unknown_transfer' && c.block === row.id);
        const selected = !r.mate && !r.ghost && r.id === selId;
        const dirCls = r.direction === '0' ? 'dir0' : r.direction === '1' ? 'dir1' : 'dirx';
        const cls = [
          'blk-bar',
          r.mate ? 'mate' : r.ghost ? 'ghost' : dirCls,
          r.made && 'made',
          r.changed && !r.made && 'changed',
          hasHard && 'bad',
          !hasHard && hasUnk && 'unk',
          selected && 'on',
        ].filter(Boolean).join(' ');
        const tag = (r.routeShort || r.routeId) + ' ' + dirArrow(r.direction);
        const text = w >= 78 ? tag + ' ' + BC.hm(r.start) : w >= 40 ? tag : w >= 20 ? (r.routeShort || '') : '';
        const aria = `${r.mate ? 'Other line ' : r.ghost ? 'Previous day ' : ''}${r.made ? 'New ' : ''}trip ${r.id}, route ${r.routeShort || r.routeId} direction ${r.direction || 'unset'}${r.headsign ? ' towards ' + r.headsign : ''}, ${BC.hm(r.start)} to ${BC.hm(r.end)}, stops ${r.firstStopId} to ${r.lastStopId}, vehicle ${row.label}` + (hasHard ? ', has conflict' : hasUnk ? ', unknown transfer' : '');
        const interactive = !r.mate && !r.ghost;
        barNodes.push(
          s('g', {
            class: cls,
            'data-trip-id': r.id,
            'data-block': row.id,
            'data-row-idx': i,
            'data-key': interactive ? 'blk ' + r.id : null,
            role: interactive ? 'button' : 'img',
            tabindex: interactive ? (selected ? '0' : '-1') : null,
            'aria-label': aria,
            'aria-pressed': interactive ? String(selected) : null,
          },
            s('title', {}, aria),
            s('rect', { x: x1, y: barY, width: w, height: BAR_H, rx: 5, class: 'blk-bar-rect' }),
            (r.mate || r.ghost) && hatch(x1 + 1, barY + 1, w - 2, BAR_H - 2, 8, r.ghost ? 'blk-stripe ghost' : 'blk-stripe'),
            text && s('text', { x: x1 + 5, y: barY + 17, class: 'blk-bar-txt' }, text),
            (hasHard || hasUnk) && w >= 18 && s('circle', { cx: x1 + w - 7, cy: barY + 7, r: 5.5, class: hasHard ? 'blk-badge bad' : 'blk-badge unk' }),
            (hasHard || hasUnk) && w >= 18 && s('text', { x: x1 + w - 7, y: barY + 10.5, 'text-anchor': 'middle', class: 'blk-badge-txt', 'aria-hidden': 'true' }, hasHard ? '!' : '?')
          )
        );
      }
    });

    const plot = s('svg', {
      class: 'blk-plot',
      width: m.wide,
      height: high,
      viewBox: `0 0 ${m.wide} ${high}`,
      role: 'group',
      'aria-label': `Fleet timeline Gantt chart: ${dayInfo.vehicles.length} vehicles, ${dayInfo.unassigned.length} unassigned trips, ${BC.hm(from)} to ${BC.hm(to)}.`,
    },
      s('g', { 'aria-hidden': 'true' },
        s('rect', { x: 0, y: 0, width: m.wide, height: TOP, class: 'blk-header-bg' }),
        ...rowBg, ...ticks, ...hours,
        s('line', { x1: 0, y1: TOP, x2: m.wide, y2: TOP, class: 'blk-gridline' })
      ),
      s('g', { class: 'blk-links' }, ...linkNodes),
      dropLayer,
      s('g', { class: 'blk-bars' }, ...barNodes)
    );

    return { labels, plot };
  }

  return { gantt, dirArrow, mins };
}());
