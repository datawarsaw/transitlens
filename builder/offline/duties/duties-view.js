/* DutiesView: renders the interactive per-driver Gantt chart (P15.1).
   Rows are drivers (plus Unassigned at the bottom). Displays trips with vehicle IDs,
   breaks, driver relief / handovers, vehicle changes, overnight continuations, and conflicts.
   Differentiates states by pattern, border, icon/text, and color. */
window.DutiesView = (function () {
  'use strict';

  const DC = window.DutiesCore, TOP = 28, ROW_H = 48, BAR_H = 28, PAD = 16;
  const STEPS = [15, 30, 60, 120, 180, 240];

  function s(tag, props, ...kids) {
    const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(props || {})) if (v !== null && v !== undefined && v !== false) n.setAttribute(k, v);
    n.append(...kids.flat(3).filter((c) => c !== null && c !== undefined && c !== false));
    return n;
  }

  const mins = (sec) => {
    const neg = sec < 0, a = Math.abs(Math.round(sec));
    const m = Math.floor(a / 60), r = a % 60;
    return (neg ? '−' : '') + m + (r ? ':' + String(r).padStart(2, '0') : '') + 'm';
  };
  const cut = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

  function gantt(m) {
    const { evalData, selKind, selId, width, narrow } = m;
    const rows = evalData.duties.map((d) => {
      const checks = d.ruleChecks || [];
      const exceeded = checks.filter((c) => c.status === 'exceeded');
      const warned = checks.filter((c) => c.status === 'warning');
      const tipParts = checks
        .filter((c) => c.status !== 'ok')
        .map((c) => `${c.label}: ${c.actualSec === null ? 'unknown' : Math.round(c.actualSec / 60) + 'm'} / ${Math.round(c.limitSec / 60)}m (${c.status})`);
      return {
        id: d.id,
        label: d.id,
        sub: d.trips.length + 't' + (d.breaks.length ? ' · ' + d.breaks.length + 'b' : '') + ' · ' + mins(d.drivingSec) + (d.hasOvernight ? ' ☾' : ''),
        items: d.items,
        trips: d.trips,
        breaks: d.breaks,
        vehicleIds: d.vehicleIds,
        unassigned: false,
        hasConflict: d.hasConflict,
        hasAssumption: exceeded.length > 0,
        hasWarning: warned.length > 0,
        hasUnknown: d.hasUnknown,
        tipText: tipParts.join('\n'),
      };
    });
    if (evalData.unassigned.length) {
      rows.push({
        id: '',
        label: 'Unassigned',
        sub: evalData.unassigned.length + (evalData.unassigned.length === 1 ? ' trip' : ' trips'),
        items: evalData.unassigned.map((u) => ({ kind: 'trip', id: u.trip.id, start: u.trip.start, end: u.trip.end, data: u.trip, reason: u.text })),
        trips: evalData.unassigned.map((u) => u.trip),
        breaks: [],
        vehicleIds: [],
        unassigned: true,
        hasConflict: false,
        hasUnknown: false,
      });
    }

    const left = narrow ? 92 : 132;
    const room = Math.max(220, width - left - 2);
    const allItems = rows.flatMap((r) => r.items);
    const minT = allItems.length ? Math.min(...allItems.map((x) => x.start)) : 5 * 3600;
    const maxT = allItems.length ? Math.max(...allItems.map((x) => x.end)) : 24 * 3600;
    const from = Math.floor((Math.min(minT, maxT - 3600) - 900) / 3600) * 3600;
    const to = Math.ceil((Math.max(maxT, from + 3600) + 900) / 3600) * 3600;
    const fit = (room - 2 * PAD) / Math.max(60, (to - from) / 60);
    m.fit = fit;
    m.scale = Math.min(18, Math.max(fit, m.scale ?? Math.max(fit, narrow ? 0.55 : 0.95)));
    m.from = from;
    m.to = to;
    m.wide = Math.max(room, (to - from) / 60 * m.scale + 2 * PAD);
    m.x = (t) => (t - from) / 60 * m.scale + PAD;
    m.timeAtX = (x) => from + ((x - PAD) / m.scale) * 60;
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
      const isMid = t > 0 && t % DC.DAY === 0;
      ticks.push(s('path', { class: isMid ? 'dty-tick midnight' : 'dty-tick', d: `M${x.toFixed(1)} ${TOP}V${high}` }));
      hours.push(s('text', { class: isMid ? 'dty-hour midnight' : 'dty-hour', x: x.toFixed(1), y: 18, 'text-anchor': 'middle' }, DC.hm(t)));
    }

    const labelNodes = [];
    rows.forEach((row, i) => {
      const y = m.rowY(i);
      const flagChar = row.hasConflict ? '!' : row.hasAssumption ? '!' : row.hasUnknown ? '?' : row.hasWarning ? '!' : '';
      const flagCls = row.hasConflict ? 'bad' : row.hasAssumption ? 'warn' : row.hasUnknown ? 'unk' : row.hasWarning ? 'warn' : '';
      labelNodes.push(
        s('g', { class: 'dty-label-row' + (row.unassigned ? ' unassigned' : '') + (row.hasConflict ? ' bad' : row.hasAssumption ? ' warn' : row.hasUnknown ? ' unk' : ''), 'data-row-idx': i, 'data-driver': row.id },
          s('title', {}, row.label + (row.tipText ? '\n' + row.tipText : '')),
          s('rect', { x: 0, y, width: left, height: ROW_H, class: 'dty-label-bg' }),
          s('line', { x1: 0, y1: y + ROW_H, x2: left, y2: y + ROW_H, class: 'dty-gridline' }),
          s('text', { x: 10, y: y + 20, class: 'dty-label-name' }, s('title', {}, row.label), cut(row.label, narrow ? 10 : 14)),
          s('text', { x: 10, y: y + 36, class: 'dty-label-sub' }, row.sub),
          flagChar && s('text', { x: left - 12, y: y + 24, class: 'dty-row-flag ' + flagCls, 'text-anchor': 'middle', 'aria-hidden': 'true' }, flagChar)
        )
      );
    });
    const labels = s('svg', { class: 'dty-labels', width: left, height: high, viewBox: `0 0 ${left} ${high}`, 'aria-hidden': 'true' },
      s('rect', { x: 0, y: 0, width: left, height: TOP, class: 'dty-corner' }),
      s('text', { x: 10, y: 18, class: 'dty-corner-text' }, 'Driver'),
      s('line', { x1: 0, y1: TOP, x2: left, y2: TOP, class: 'dty-gridline' }),
      ...labelNodes
    );

    const rowBg = [], linkNodes = [], barNodes = [], markerNodes = [];
    const dropLayer = s('g', { class: 'dty-drop-layer', 'aria-hidden': 'true' });

    const hatch = (x, y, w, h, st, cls) => {
      if (w < 6 || h < 6) return null;
      let d = '';
      for (let i = -h; i < w; i += st) {
        const ax = Math.max(x, x + i), bx = Math.min(x + w, x + i + h);
        const ay = y + (ax - (x + i)), by = y + (bx - (x + i));
        if (bx > ax) d += `M${ax.toFixed(1)} ${by.toFixed(1)}L${bx.toFixed(1)} ${ay.toFixed(1)}`;
      }
      return d ? s('path', { d, class: cls, 'aria-hidden': 'true' }) : null;
    };

    // Map handovers by driver for crisp diamond markers on timeline.
    const handoverByDriver = new Map();
    for (const h of evalData.handovers || []) {
      for (const who of [h.fromDriver, h.toDriver]) {
        if (!handoverByDriver.has(who)) handoverByDriver.set(who, []);
        handoverByDriver.get(who).push(h);
      }
    }

    rows.forEach((row, i) => {
      const y = m.rowY(i), midY = y + ROW_H / 2, barY = y + (ROW_H - BAR_H) / 2;
      rowBg.push(s('rect', { x: 0, y, width: m.wide, height: ROW_H, class: 'dty-lane' + (row.unassigned ? ' unassigned' : i % 2 ? ' alt' : ''), 'data-row-idx': i, 'data-driver': row.id }));
      rowBg.push(s('line', { x1: 0, y1: y + ROW_H, x2: m.wide, y2: y + ROW_H, class: 'dty-gridline' }));

      // Trip-to-trip connectors within a driver duty (vehicle change, unknown, infeasible).
      if (!row.unassigned) {
        for (let k = 0; k < row.trips.length - 1; k++) {
          const a = row.trips[k], b = row.trips[k + 1];
          const x1 = m.x(a.end), x2 = m.x(b.start);
          if (b.start < a.end) {
            const ox1 = Math.max(m.x(a.start), m.x(b.start)), ox2 = Math.min(m.x(a.end), m.x(b.end));
            const ow = Math.max(3, ox2 - ox1);
            linkNodes.push(s('g', {},
              s('title', {}, `Overlap on ${row.label}: ${a.id} and ${b.id}`),
              s('rect', { x: ox1, y: y + 5, width: ow, height: ROW_H - 10, class: 'dty-overlap', rx: 3 }),
              hatch(ox1, y + 5, ow, ROW_H - 10, 7, 'dty-stripe bad')
            ));
            continue;
          }
          const isVc = a.block && b.block && a.block !== b.block;
          const dh = isVc && DC.driverTravelOf
            ? DC.driverTravelOf(a.lastStopId, b.firstStopId, evalData.config)
            : DC.deadheadOf(a.lastStopId, b.firstStopId, evalData.config.deadheads, evalData.config.deadheadSources);
          const cls = !dh.known ? 'unk' : (b.start - a.end) < dh.seconds ? 'bad' : isVc ? 'vchg' : 'same';
          const w = x2 - x1;
          if (w >= 2) {
            const labelKind = isVc
              ? (dh.kind === 'driver_travel' ? 'Driver travel (manual)' : dh.kind === 'vehicle_deadhead_proxy' ? 'Vehicle deadhead proxy' : 'Vehicle change')
              : 'Vehicle deadhead';
            const tip = !dh.known
              ? `Unknown ${isVc ? 'driver travel' : 'vehicle deadhead'} ${a.lastStopId} → ${b.firstStopId} (gap ${mins(b.start - a.end)}; never assumed zero)`
              : (b.start - a.end) < dh.seconds
                ? `Infeasible ${labelKind.toLowerCase()} ${a.lastStopId} → ${b.firstStopId}: gap ${mins(b.start - a.end)} < required ${mins(dh.seconds)}`
                : isVc
                  ? `${labelKind} ${a.block} → ${b.block} (${mins(b.start - a.end)}, travel ${mins(dh.seconds)}${dh.source ? ', ' + dh.source : ''})`
                  : `Wait/gap ${mins(b.start - a.end)} on ${a.block || 'unblocked'}${dh.seconds ? ' (deadhead ' + mins(dh.seconds) + ')' : ''}`;
            linkNodes.push(s('g', { class: 'dty-link ' + cls },
              s('title', {}, tip),
              s('line', { x1, y1: midY, x2, y2: midY, class: 'dty-link-line' }),
              w >= 24 && s('text', { x: (x1 + x2) / 2, y: midY - 6, 'text-anchor': 'middle', class: 'dty-link-txt' },
                !dh.known ? '?' : (b.start - a.end) < dh.seconds ? '!' : isVc ? '⇄ ' + b.block : mins(b.start - a.end))
            ));
          }
        }
      }

      // Draw bars (trips and breaks).
      for (const it of row.items) {
        const x1 = m.x(it.start), x2 = m.x(it.end), w = Math.max(10, x2 - x1);
        const selected = selKind === it.kind && selId === it.id;

        if (it.kind === 'break') {
          const b = it.data;
          const aria = `Break ${b.id}, ${b.label || 'Break'}, driver ${row.label}, ${DC.hm(b.start)} to ${DC.hm(b.end)}${b.stopId ? ' at ' + b.stopId : ''}`;
          barNodes.push(
            s('g', {
              class: 'dty-bar brk' + (selected ? ' on' : '') + (b.auto ? ' auto' : ''),
              'data-kind': 'break',
              'data-item-id': b.id,
              'data-driver': row.id,
              'data-row-idx': i,
              'data-key': 'dty break ' + b.id,
              role: 'button',
              tabindex: selected ? '0' : '-1',
              'aria-label': aria,
              'aria-pressed': String(selected),
            },
              s('title', {}, aria),
              s('rect', { x: x1, y: barY + 2, width: w, height: BAR_H - 4, rx: 5, class: 'dty-bar-rect' }),
              hatch(x1 + 1, barY + 3, w - 2, BAR_H - 6, 7, 'dty-stripe brk'),
              w >= 26 && s('text', { x: x1 + w / 2, y: barY + 18, 'text-anchor': 'middle', class: 'dty-bar-txt brk' }, w >= 60 ? 'Break ' + mins(b.end - b.start) : 'BRK')
            )
          );
          continue;
        }

        const r = it.data;
        const tConflicts = (evalData.byTrip.get(r.id) || []).filter((c) => c.driverId === row.id);
        const hasHard = tConflicts.some((c) => c.type !== 'unknown_transfer' && c.type !== 'assumption_span' && c.type !== 'assumption_continuous');
        const hasUnk = tConflicts.some((c) => c.type === 'unknown_transfer');
        const vTag = r.block ? '[' + r.block + '] ' : '';
        const text = w >= 92 ? vTag + (r.routeShort || r.routeId) + ' ' + DC.hm(r.start)
          : w >= 54 ? (r.block || r.routeShort || r.routeId)
            : w >= 24 ? (r.routeShort || '') : '';
        const aria = `Trip ${r.id}, route ${r.routeShort || r.routeId}, vehicle ${r.block || 'none'}, ${DC.hm(r.start)} to ${DC.hm(r.end)}, stops ${r.firstStopId} to ${r.lastStopId}, driver ${row.label}` + (it.reason ? ', ' + it.reason : '') + (hasHard ? ', has conflict' : hasUnk ? ', unknown transfer' : '');
        const dirCls = r.direction === '0' ? 'dir0' : r.direction === '1' ? 'dir1' : 'dirx';
        const cls = ['dty-bar', 'trip', dirCls, r.rawEnd >= DC.DAY && 'overnight', hasHard && 'bad', !hasHard && hasUnk && 'unk', selected && 'on', row.unassigned && 'unassigned'].filter(Boolean).join(' ');
        barNodes.push(
          s('g', {
            class: cls,
            'data-kind': 'trip',
            'data-item-id': r.id,
            'data-driver': row.id,
            'data-row-idx': i,
            'data-key': 'dty trip ' + r.id,
            role: 'button',
            tabindex: selected ? '0' : '-1',
            'aria-label': aria,
            'aria-pressed': String(selected),
          },
            s('title', {}, aria),
            s('rect', { x: x1, y: barY, width: w, height: BAR_H, rx: 5, class: 'dty-bar-rect' }),
            text && s('text', { x: x1 + 5, y: barY + 18, class: 'dty-bar-txt' }, cut(text, Math.floor((w - 8) / 6.2))),
            (hasHard || hasUnk) && w >= 18 && s('circle', { cx: x1 + w - 7, cy: barY + 7, r: 5.5, class: hasHard ? 'dty-badge bad' : 'dty-badge unk' }),
            (hasHard || hasUnk) && w >= 18 && s('text', { x: x1 + w - 7, y: barY + 10.5, 'text-anchor': 'middle', class: 'dty-badge-txt', 'aria-hidden': 'true' }, hasHard ? '!' : '?')
          )
        );
      }

      // Handover / relief diamond markers
      const hoList = handoverByDriver.get(row.id) || [];
      for (const ho of hoList) {
        const hx = m.x(ho.fromDriver === row.id ? ho.time : ho.nextTime);
        const badHo = ho.status === 'overlap' || ho.status === 'infeasible_transfer';
        const unkHo = ho.status === 'unknown_transfer';
        const dir = ho.fromDriver === row.id ? 'out' : 'in';
        const tip = `Handover (${ho.blockId}): ${ho.fromDriver} → ${ho.toDriver} at ${ho.fromStopId}${ho.sameStop ? '' : ' → ' + ho.toStopId} (${DC.hm(ho.time)}, gap ${mins(ho.gap)})`;
        markerNodes.push(
          s('g', { class: 'dty-handover ' + dir + (badHo ? ' bad' : unkHo ? ' unk' : '') },
            s('title', {}, tip),
            s('polygon', { points: `${hx},${y + 4} ${hx + 5},${y + 9} ${hx},${y + 14} ${hx - 5},${y + 9}`, class: 'dty-diamond' })
          )
        );
      }
    });

    const plot = s('svg', {
      class: 'dty-plot',
      width: m.wide,
      height: high,
      viewBox: `0 0 ${m.wide} ${high}`,
      role: 'group',
      'aria-label': `Driver duties Gantt chart: ${evalData.duties.length} drivers, ${evalData.unassigned.length} unassigned trips, ${DC.hm(from)} to ${DC.hm(to)}.`,
    },
      s('g', { 'aria-hidden': 'true' },
        s('rect', { x: 0, y: 0, width: m.wide, height: TOP, class: 'dty-header-bg' }),
        ...rowBg, ...ticks, ...hours,
        s('line', { x1: 0, y1: TOP, x2: m.wide, y2: TOP, class: 'dty-gridline' })
      ),
      s('g', { class: 'dty-links' }, ...linkNodes),
      dropLayer,
      s('g', { class: 'dty-bars' }, ...barNodes),
      s('g', { class: 'dty-markers' }, ...markerNodes)
    );

    return { labels, plot };
  }

  return { gantt, mins };
}());
