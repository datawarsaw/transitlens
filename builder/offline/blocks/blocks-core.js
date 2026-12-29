/* BlocksCore: deterministic vehicle blocking, conflict checks, deadhead rules and Gantt layout model.
   No DOM, no network, no file access. Times are seconds from the start of the service day (24:10 is 87000).

   Rules that keep vehicle blocks safe:
   - Unmodified trips keep their exact GTFS block_id. Unrelated lines, trips and calendars are never changed.
   - Same-stop transitions have 0 deadhead. Different-stop transitions require an explicitly configured deadhead time;
     missing deadheads are flagged as unknown transfers and are NEVER silently assumed to be zero.
   - Explicit deadhead of 0 seconds is distinct from an unknown/missing deadhead.
   - Overnight continuations (previous day's trip ending >= 24:00) occupy [0, end - 86400] on the next service day
     and participate in overlap, deadhead, layover and unknown-transfer checks.
   - Block generation is strictly deterministic greedy earliest-available-vehicle chaining (no optimization / P13.2). */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('../update/update-core.js'));
  else root.BlocksCore = factory(root.UpdateCore);
}(typeof self !== 'undefined' ? self : this, function (Core) {
  'use strict';

  const DAY = 86400;
  const BAD_ID = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
  const begin = (v) => { for (let k = 0; k < v.arr.length; k++) if (v.dep[k] !== null || v.arr[k] !== null) return v.dep[k] ?? v.arr[k]; return 0; };
  const finish = (v) => { for (let k = v.arr.length - 1; k >= 0; k--) if (v.arr[k] !== null || v.dep[k] !== null) return v.arr[k] ?? v.dep[k]; return 0; };
  const hm = (t) => {
    const neg = t < 0, s = Math.abs(Math.round(t));
    return (neg ? '-' : '') + String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0') + (s % 60 ? ':' + String(s % 60).padStart(2, '0') : '');
  };
  const compareId = (a, b) => a.localeCompare(b, 'fi', { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);

  /* ---------- IDs & deadheads ---------- */
  function validateBlockId(id) {
    if (typeof id !== 'string') return 'Vehicle block ID must be text.';
    if (!id) return '';
    if (id !== id.trim() || BAD_ID.test(id)) return 'Vehicle block ID cannot start/end with spaces or contain control characters.';
    if (id.length > 128) return 'Vehicle block ID is too long (128 characters max).';
    return '';
  }

  function nextBlockId(used, prefix = 'B') {
    const clean = (prefix || 'B').trim() || 'B';
    for (let n = 1; ; n++) {
      const id = clean + n;
      if (!used.has(id)) { used.add(id); return id; }
    }
  }

  const deadheadKey = (fromStopId, toStopId) => fromStopId + '\n' + toStopId;
  const parseDeadheadKey = (key) => { const i = key.indexOf('\n'); return [key.slice(0, i), key.slice(i + 1)]; };

  // Returns { known, seconds, sameStop }. Never silently assumes zero for different stops.
  function deadheadOf(fromStopId, toStopId, deadheads) {
    if (!fromStopId || !toStopId) return { known: false, seconds: null, sameStop: false };
    if (fromStopId === toStopId) return { known: true, seconds: 0, sameStop: true };
    const key = deadheadKey(fromStopId, toStopId);
    if (deadheads && Object.prototype.hasOwnProperty.call(deadheads, key)) {
      const v = deadheads[key];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { known: true, seconds: v, sameStop: false };
    }
    return { known: false, seconds: null, sameStop: false };
  }

  function setDeadhead(deadheads, fromStopId, toStopId, seconds, both = false) {
    if (!fromStopId || !toStopId || fromStopId === toStopId) return deadheads;
    const next = { ...deadheads };
    const apply = (a, b) => {
      const k = deadheadKey(a, b);
      if (seconds === null || seconds === undefined) delete next[k];
      else next[k] = Math.max(0, Math.round(seconds));
    };
    apply(fromStopId, toStopId);
    if (both) apply(toStopId, fromStopId);
    return next;
  }

  // Evaluates the transition from prevTrip to nextTrip on the same vehicle.
  function transition(prev, next, deadheads, minLayover = 0) {
    const gap = next.start - prev.end;
    const fromStopId = prev.lastStopId, toStopId = next.firstStopId;
    if (gap < 0) return { type: 'overlap', gap, deadhead: null, layover: gap, known: true, sameStop: fromStopId === toStopId, fromStopId, toStopId };
    const dh = deadheadOf(fromStopId, toStopId, deadheads);
    if (!dh.known) return { type: 'unknown_transfer', gap, deadhead: null, layover: null, known: false, sameStop: false, fromStopId, toStopId };
    const layover = gap - dh.seconds;
    if (layover < 0) return { type: 'deadhead_conflict', gap, deadhead: dh.seconds, layover, known: true, sameStop: dh.sameStop, fromStopId, toStopId };
    if (layover < minLayover) return { type: 'short_layover', gap, deadhead: dh.seconds, layover, known: true, sameStop: dh.sameStop, fromStopId, toStopId };
    return { type: 'ok', gap, deadhead: dh.seconds, layover, known: true, sameStop: dh.sameStop, fromStopId, toStopId };
  }

  /* ---------- effective trip snapshots ---------- */
  function blockOfTrip(edit, id, originalBlock, isMade = false) {
    if (isMade) {
      const m = (edit.made || []).find((x) => x.id === id);
      return m ? (m.block || '') : '';
    }
    const map = edit.blocks || {};
    return Object.prototype.hasOwnProperty.call(map, id) ? map[id] : (originalBlock || '');
  }

  function makeStopIdLookup(stops) {
    return (i) => (stops[i] ? stops[i].id : '');
  }

  function lineRun(trip, rec, blockId, stops, routes, isMade, prevDay = false, fromTrip = null) {
    const src = rec || trip;
    const base = fromTrip || trip;
    const shift = prevDay ? -DAY : 0;
    const start = begin(src) + shift;
    const end = finish(src) + shift;
    const stopId = makeStopIdLookup(stops);
    const route = routes[base.route] || {};
    return {
      id: isMade ? rec.id : base.id,
      feedTripId: base.id,
      route: base.route,
      routeId: route.id || '',
      routeShort: route.short || route.id || '',
      direction: base.direction || '',
      headsign: base.headsign || '',
      service: base.service,
      block: blockId,
      start,
      end,
      rawStart: begin(src),
      rawEnd: finish(src),
      firstStop: base.stops[0],
      lastStop: base.stops[base.stops.length - 1],
      firstStopId: stopId(base.stops[0]),
      lastStopId: stopId(base.stops[base.stops.length - 1]),
      made: isMade,
      changed: Boolean(isMade || (editChangedTime(rec, base)) || blockId !== (base.block || '')),
      blockChanged: !isMade && blockId !== (base.block || ''),
      timeChanged: !isMade && editChangedTime(rec, base),
      mate: false,
      readOnly: prevDay,
      ghost: prevDay,
      frequency: Boolean(base.frequency),
      refs: base.refs || [],
    };
  }

  function editChangedTime(rec, base) {
    if (!rec) return false;
    return rec.arr.length !== base.arr.length || rec.arr.some((a, i) => a !== base.arr[i]) || rec.dep.some((d, i) => d !== base.dep[i]);
  }

  function mateRun(m, stops, prevDay = false) {
    const shift = prevDay ? -DAY : 0;
    const stopId = makeStopIdLookup(stops);
    return {
      id: m.id,
      feedTripId: m.id,
      route: -1,
      routeId: m.routeId || '',
      routeShort: m.routeId || '',
      direction: m.direction || '',
      headsign: m.headsign || '',
      service: m.service,
      block: m.block,
      start: m.span[0] + shift,
      end: m.span[1] + shift,
      rawStart: m.span[0],
      rawEnd: m.span[1],
      firstStop: m.firstStop ?? -1,
      lastStop: m.lastStop ?? -1,
      firstStopId: m.firstStop >= 0 ? stopId(m.firstStop) : '',
      lastStopId: m.lastStop >= 0 ? stopId(m.lastStop) : '',
      made: false,
      changed: false,
      blockChanged: false,
      timeChanged: false,
      mate: true,
      readOnly: true,
      ghost: prevDay,
      frequency: false,
      refs: [],
    };
  }

  /* ---------- single day schedule ---------- */
  function runsForDay(day, trips, mates, edit, days, scope, stops, routes, old = false) {
    const ownIds = new Set(trips.map((t) => t.id));
    const otherMates = (mates || []).filter((m) => m.block && !ownIds.has(m.id));
    const out = [];
    const collect = (d, prevDay) => {
      const inside = !old && (!scope || scope.has(d));
      for (const t of trips) {
        const set = days.get(t.service);
        if (!set || !set.has(d)) continue;
        const rec = inside && edit.trips ? edit.trips[t.id] : null;
        const blk = inside ? blockOfTrip(edit, t.id, t.block, false) : (t.block || '');
        const end = rec ? finish(rec) : finish(t);
        if (prevDay && end < DAY) continue;
        out.push(lineRun(t, rec, blk, stops, routes, false, prevDay));
      }
      if (inside) {
        for (const m of edit.made || []) {
          const base = trips.find((t) => t.id === m.like);
          if (!base) continue;
          const set = days.get(base.service);
          if (!set || !set.has(d)) continue;
          if (prevDay && finish(m) < DAY) continue;
          out.push(lineRun(base, m, m.block || '', stops, routes, true, prevDay, base));
        }
      }
      // Only include other-line mates that share a block with any active or edited trip (or all mates if inspecting).
      for (const m of otherMates) {
        const set = days.get(m.service);
        if (!set || !set.has(d)) continue;
        if (prevDay && m.span[1] < DAY) continue;
        out.push(mateRun(m, stops, prevDay));
      }
    };
    collect(day - 1, true);
    collect(day, false);
    // Keep only mate trips whose block is referenced by at least one loaded-line trip on this day (or previous day).
    const lineBlocks = new Set(out.filter((r) => !r.mate && !r.ghost && r.block).map((r) => r.block));
    for (const r of out) if (!r.mate && r.ghost && r.block) lineBlocks.add(r.block);
    return out.filter((r) => !r.mate || lineBlocks.has(r.block))
      .sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
  }

  function buildDay(day, trips, mates, edit, days, scope, stops, routes, cfg = {}, old = false) {
    const deadheads = cfg.deadheads || {};
    const minLayover = Math.max(0, cfg.minLayover ?? 300);
    const all = runsForDay(day, trips, mates, edit, days, scope, stops, routes, old);
    const byBlock = new Map();
    const unassigned = [];
    for (const r of all) {
      if (!r.block) { if (!r.ghost) unassigned.push(r); continue; }
      if (!byBlock.has(r.block)) byBlock.set(r.block, []);
      byBlock.get(r.block).push(r);
    }
    const conflicts = [], unknownTransfers = [], vehicles = [];
    for (const [blockId, list] of [...byBlock.entries()].sort((a, b) => compareId(a[0], b[0]))) {
      const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      // Skip blocks that only contain yesterday's ghost with no today trips at all.
      if (!sorted.some((r) => !r.ghost)) continue;
      const links = [];
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i], b = sorted[i + 1];
        if (a.ghost && b.ghost) continue;
        const tr = transition(a, b, deadheads, minLayover);
        links.push({ from: a, to: b, ...tr });
        if (tr.type !== 'ok') {
          const item = {
            type: tr.type,
            block: blockId,
            ids: [a.id, b.id],
            from: a,
            to: b,
            gap: tr.gap,
            deadhead: tr.deadhead,
            layover: tr.layover,
            fromStopId: tr.fromStopId,
            toStopId: tr.toStopId,
            before: a.ghost ? a.id : b.ghost ? b.id : '',
            key: [tr.type, blockId, a.id, b.id, a.ghost ? 'prev' : 'cur', b.ghost ? 'prev' : 'cur'].join('|'),
          };
          conflicts.push(item);
          if (tr.type === 'unknown_transfer') unknownTransfers.push(item);
        }
      }
      // Also detect multi-trip overlaps where trip i overlaps trip j > i + 1 (e.g. long trip spanning two short trips).
      for (let i = 0; i < sorted.length; i++) {
        for (let j = i + 2; j < sorted.length; j++) {
          const a = sorted[i], b = sorted[j];
          if (a.ghost && b.ghost) continue;
          if (b.start >= a.end) break;
          const item = {
            type: 'overlap',
            block: blockId,
            ids: [a.id, b.id],
            from: a,
            to: b,
            gap: b.start - a.end,
            deadhead: null,
            layover: b.start - a.end,
            fromStopId: a.lastStopId,
            toStopId: b.firstStopId,
            before: a.ghost ? a.id : b.ghost ? b.id : '',
            key: ['overlap', blockId, a.id, b.id, a.ghost ? 'prev' : 'cur', b.ghost ? 'prev' : 'cur'].join('|'),
          };
          conflicts.push(item);
        }
      }
      vehicles.push({
        block: blockId,
        runs: sorted,
        links,
        hasConflict: conflicts.some((c) => c.block === blockId && c.type !== 'unknown_transfer'),
        hasUnknown: unknownTransfers.some((c) => c.block === blockId),
        hasMate: sorted.some((r) => r.mate),
        hasOvernight: sorted.some((r) => r.ghost || r.rawEnd >= DAY),
      });
    }
    const todayLine = all.filter((r) => !r.mate && !r.ghost);
    return {
      day,
      vehicles,
      unassigned,
      conflicts,
      unknownTransfers,
      stats: {
        vehicleCount: vehicles.length,
        assignedTrips: todayLine.filter((r) => r.block).length,
        unassignedTrips: unassigned.filter((r) => !r.mate).length,
        conflictCount: conflicts.filter((c) => c.type !== 'unknown_transfer').length,
        unknownTransferCount: unknownTransfers.length,
        overlapCount: conflicts.filter((c) => c.type === 'overlap').length,
        deadheadConflictCount: conflicts.filter((c) => c.type === 'deadhead_conflict').length,
        shortLayoverCount: conflicts.filter((c) => c.type === 'short_layover').length,
        overnightCount: all.filter((r) => r.ghost || (!r.mate && r.rawEnd >= DAY)).length,
      },
    };
  }

  /* ---------- multi-day survey ---------- */
  // Groups identical calendar-signature days together so checking a full year stays fast.
  function survey(trips, mates, edit, days, scope, stops, routes, cfg = {}) {
    const ownIds = new Set(trips.map((t) => t.id));
    const activeBlocks = new Set();
    for (const t of trips) {
      activeBlocks.add(t.block || '');
      if (edit.blocks && Object.prototype.hasOwnProperty.call(edit.blocks, t.id)) activeBlocks.add(edit.blocks[t.id]);
    }
    for (const m of edit.made || []) if (m.block) activeBlocks.add(m.block);
    activeBlocks.delete('');
    const nearMates = (mates || []).filter((m) => m.block && !ownIds.has(m.id) && activeBlocks.has(m.block));
    const ownServices = [...new Set(trips.map((t) => t.service))].filter((s) => days.has(s));
    const allServices = [...new Set([...ownServices, ...nearMates.map((m) => m.service)])].filter((s) => days.has(s));

    // Only inspect days where the line runs, plus the day after any overnight line trip!
    const daySet = new Set();
    for (const t of trips) {
      const rec = edit.trips && edit.trips[t.id];
      const overnight = finish(rec || t) >= DAY || finish(t) >= DAY;
      for (const d of days.get(t.service) || []) { daySet.add(d); if (overnight) daySet.add(d + 1); }
    }
    for (const m of edit.made || []) {
      const base = trips.find((t) => t.id === m.like);
      if (!base) continue;
      const overnight = finish(m) >= DAY;
      for (const d of days.get(base.service) || []) { daySet.add(d); if (overnight) daySet.add(d + 1); }
    }

    const plans = new Map();
    for (const d of daySet) {
      const sig = (x) => allServices.map((s) => (days.get(s).has(x) ? '1' : '0')).join('') + (!scope || scope.has(x) ? '+' : '-');
      const k = sig(d) + '|' + sig(d - 1);
      if (!plans.has(k)) plans.set(k, []);
      plans.get(k).push(d);
    }

    const found = new Map();
    const order = { overlap: 0, deadhead_conflict: 1, short_layover: 2, unknown_transfer: 3 };
    let maxVehicles = 0, maxUnassigned = 0;

    for (const list of plans.values()) {
      const d = list[0];
      const cur = buildDay(d, trips, nearMates, edit, days, scope, stops, routes, cfg, false);
      const old = buildDay(d, trips, nearMates, edit, days, scope, stops, routes, cfg, true);
      if (cur.stats.vehicleCount > maxVehicles) maxVehicles = cur.stats.vehicleCount;
      if (cur.stats.unassignedTrips > maxUnassigned) maxUnassigned = cur.stats.unassignedTrips;
      const oldKeys = new Set(old.conflicts.map((c) => c.key));
      for (const c of cur.conflicts) {
        const fresh = !oldKeys.has(c.key);
        const key = c.key + '|' + fresh;
        if (!found.has(key)) found.set(key, { ...c, fresh, days: [] });
        found.get(key).days.push(...list);
      }
    }

    const conflicts = [...found.values()]
      .map((c) => ({ ...c, days: Core.sorted(new Set(c.days)) }))
      .sort((a, b) => (b.fresh - a.fresh) || order[a.type] - order[b.type] || compareId(a.block, b.block) || a.from.start - b.from.start || (a.key < b.key ? -1 : 1));

    const byTrip = new Map();
    for (const c of conflicts) {
      for (const id of c.ids) {
        if (!byTrip.has(id)) byTrip.set(id, []);
        byTrip.get(id).push(c);
      }
    }
    const unknownPairs = new Map();
    for (const c of conflicts) {
      if (c.type !== 'unknown_transfer') continue;
      const k = deadheadKey(c.fromStopId, c.toStopId);
      if (!unknownPairs.has(k)) unknownPairs.set(k, { fromStopId: c.fromStopId, toStopId: c.toStopId, count: 0, fresh: false, days: new Set() });
      const u = unknownPairs.get(k);
      u.count++;
      if (c.fresh) u.fresh = true;
      for (const d of c.days) u.days.add(d);
    }

    return {
      conflicts,
      unknownTransfers: conflicts.filter((c) => c.type === 'unknown_transfer'),
      unknownPairs: [...unknownPairs.values()].map((u) => ({ ...u, days: Core.sorted(u.days) })).sort((a, b) => compareId(a.fromStopId, b.fromStopId) || compareId(a.toStopId, b.toStopId)),
      byTrip,
      maxVehicles,
      maxUnassigned,
    };
  }

  /* ---------- per-trip blocking validation ---------- */
  // Returns blocking error messages for a trip edit if it causes an invalid block state.
  // Pre-existing feed issues on unmodified trips are NOT attributed unless the trip itself was edited into them.
  function validateTripBlock(tripId, blockId, surveyResult) {
    const errs = [];
    const badId = validateBlockId(blockId);
    if (badId) return [badId];
    if (!blockId) return [];
    const list = (surveyResult && surveyResult.byTrip.get(tripId)) || [];
    for (const c of list) {
      if (!c.fresh) continue;
      const other = c.ids.find((x) => x !== tripId) || c.ids[1];
      if (c.type === 'overlap') errs.push('Vehicle block ' + c.block + ' overlaps trip ' + other + ' (' + hm(c.from.start) + '–' + hm(c.from.end) + ' vs ' + hm(c.to.start) + '–' + hm(c.to.end) + (c.before ? ', overnight from day before' : '') + ').');
      else if (c.type === 'deadhead_conflict') errs.push('Vehicle block ' + c.block + ' lacks deadhead time between ' + c.fromStopId + ' and ' + c.toStopId + ' (gap ' + Math.round(c.gap / 60) + ' min, deadhead ' + Math.round(c.deadhead / 60) + ' min).');
      else if (c.type === 'short_layover') errs.push('Vehicle block ' + c.block + ' layover with ' + other + ' is too short (' + Math.round(c.layover / 60) + ' min after deadhead).');
      else if (c.type === 'unknown_transfer') errs.push('Unknown transfer from stop ' + c.fromStopId + ' to ' + c.toStopId + ' on block ' + c.block + ' (deadhead not configured; never assumed zero).');
    }
    return [...new Set(errs)];
  }

  /* ---------- deterministic feasible block generator (P13.0, NO optimization) ---------- */
  // Greedy earliest-available-vehicle chaining across ALL selected scope dates simultaneously.
  function generate(trips, mates, edit, days, scope, stops, routes, cfg = {}) {
    const deadheads = cfg.deadheads || {};
    const minLayover = Math.max(0, cfg.minLayover ?? 300);
    const mode = cfg.mode === 'rebuild' ? 'rebuild' : 'unassigned';
    const prefix = (cfg.prefix || 'B').trim() || 'B';
    const ownIds = new Set(trips.map((t) => t.id));
    const otherMates = (mates || []).filter((m) => m.block && !ownIds.has(m.id));
    const stopId = makeStopIdLookup(stops);

    const activeDaysOf = (service) => {
      const set = days.get(service) || new Set();
      return Core.sorted([...set].filter((d) => !scope || scope.has(d)));
    };

    // Reserve all globally known block IDs so new IDs never collide with unrelated lines.
    const usedIds = new Set(cfg.allBlocks || []);
    for (const t of trips) {
      if (t.block) usedIds.add(t.block);
      if (edit.blocks && edit.blocks[t.id]) usedIds.add(edit.blocks[t.id]);
    }
    for (const m of edit.made || []) if (m.block) usedIds.add(m.block);
    for (const m of otherMates) usedIds.add(m.block);

    const nextBlocks = { ...(edit.blocks || {}) };
    const nextMade = (edit.made || []).map((m) => ({ ...m }));
    const skippedFrequency = [], skippedProtected = [];

    // Build candidate list: feed trips + made trips active in scope.
    const candidates = [];
    for (const t of trips) {
      const on = activeDaysOf(t.service);
      if (!on.length) continue;
      const all = days.get(t.service) || new Set();
      const part = on.length < all.size;
      const curBlock = blockOfTrip(edit, t.id, t.block, false);
      const rec = edit.trips && edit.trips[t.id];
      const item = {
        id: t.id, made: false, trip: t, days: on, daySet: new Set(on),
        start: begin(rec || t), end: finish(rec || t),
        firstStopId: stopId(t.stops[0]), lastStopId: stopId(t.stops[t.stops.length - 1]),
        curBlock, origBlock: t.block || '',
      };
      if (t.frequency) { skippedFrequency.push(t.id); item.fixed = true; }
      else if (part && t.refs && t.refs.length) { skippedProtected.push(t.id); item.fixed = true; }
      else if (mode === 'rebuild') { item.target = ''; }
      else { item.target = curBlock; item.fixed = Boolean(curBlock); }
      candidates.push(item);
    }
    for (const m of nextMade) {
      const base = trips.find((t) => t.id === m.like);
      if (!base) continue;
      const on = activeDaysOf(base.service);
      if (!on.length) continue;
      const curBlock = m.block || '';
      const item = {
        id: m.id, made: true, madeRef: m, trip: base, days: on, daySet: new Set(on),
        start: begin(m), end: finish(m),
        firstStopId: stopId(base.stops[0]), lastStopId: stopId(base.stops[base.stops.length - 1]),
        curBlock, origBlock: '',
      };
      if (mode === 'rebuild') item.target = '';
      else { item.target = curBlock; item.fixed = Boolean(curBlock); }
      candidates.push(item);
    }

    // Per-block occupancy by day: blockId -> Map<day, run[]>
    const occupancy = new Map();
    const placeOn = (blockId, run, onDays) => {
      if (!blockId) return;
      if (!occupancy.has(blockId)) occupancy.set(blockId, new Map());
      const map = occupancy.get(blockId);
      for (const d of onDays) {
        if (!map.has(d)) map.set(d, []);
        map.get(d).push({ ...run, start: run.start, end: run.end });
        if (run.end >= DAY) {
          if (!map.has(d + 1)) map.set(d + 1, []);
          map.get(d + 1).push({ ...run, start: run.start - DAY, end: run.end - DAY, ghost: true });
        }
      }
    };

    // Pre-populate occupancy with mates (other lines), outside-scope trips, and fixed trips!
    for (const m of otherMates) {
      const on = Core.sorted(days.get(m.service) || new Set());
      placeOn(m.block, { id: m.id, start: m.span[0], end: m.span[1], firstStopId: m.firstStop >= 0 ? stopId(m.firstStop) : '', lastStopId: m.lastStop >= 0 ? stopId(m.lastStop) : '' }, on);
    }
    if (scope) {
      for (const t of trips) {
        if (!t.block) continue;
        const outside = Core.sorted([...(days.get(t.service) || new Set())].filter((d) => !scope.has(d)));
        if (outside.length) placeOn(t.block, { id: t.id, start: begin(t), end: finish(t), firstStopId: stopId(t.stops[0]), lastStopId: stopId(t.stops[t.stops.length - 1]) }, outside);
      }
    }
    for (const c of candidates) if (c.fixed && c.curBlock) placeOn(c.curBlock, c, c.days);

    // Feasibility check against every active day (including overnight boundaries d-1 -> d and d -> d+1).
    // Only the immediate predecessor and immediate successor on each day determine the transition.
    const checkFit = (blockId, c) => {
      const map = occupancy.get(blockId);
      if (!map) return { ok: true, score: Infinity };
      let minGap = Infinity;
      const checkDayList = (d, start, end) => {
        const list = map.get(d);
        if (!list || !list.length) return true;
        let prev = null, next = null;
        for (const r of list) {
          if (start < r.end && r.start < end) return false;
          if (r.end <= start) {
            if (!prev || r.end > prev.end || (r.end === prev.end && r.start > prev.start)) prev = r;
          } else if (end <= r.start) {
            if (!next || r.start < next.start || (r.start === next.start && r.end < next.end)) next = r;
          }
        }
        if (prev) {
          const tr = transition({ end: prev.end, lastStopId: prev.lastStopId }, { start, firstStopId: c.firstStopId }, deadheads, minLayover);
          if (tr.type !== 'ok') return false;
          if (tr.layover < minGap) minGap = tr.layover;
        }
        if (next) {
          const tr = transition({ end, lastStopId: c.lastStopId }, { start: next.start, firstStopId: next.firstStopId }, deadheads, minLayover);
          if (tr.type !== 'ok') return false;
          if (tr.layover < minGap) minGap = tr.layover;
        }
        return true;
      };
      for (const d of c.days) {
        if (!checkDayList(d, c.start, c.end)) return { ok: false, score: Infinity };
        if (c.end >= DAY && !checkDayList(d + 1, c.start - DAY, c.end - DAY)) return { ok: false, score: Infinity };
      }
      return { ok: true, score: minGap };
    };

    // Deterministic order: start time, end time, trip ID.
    const toAssign = candidates.filter((c) => !c.fixed).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
    const pool = [...new Set([...candidates.filter((c) => c.fixed && c.curBlock).map((c) => c.curBlock)])].sort(compareId);
    const createdBlocks = [];
    let assignedCount = 0, changedCount = 0;

    for (const c of toAssign) {
      // Pick feasible vehicle with smallest valid layover (greedy FIFO / earliest-ready), deterministic tie-break by block ID.
      let best = null;
      for (const bid of pool) {
        const fit = checkFit(bid, c);
        if (!fit.ok) continue;
        if (!best || fit.score < best.score || (fit.score === best.score && compareId(bid, best.bid) < 0)) {
          best = { bid, score: fit.score };
        }
      }
      const chosen = best ? best.bid : nextBlockId(usedIds, prefix);
      if (!best) { pool.push(chosen); pool.sort(compareId); createdBlocks.push(chosen); }
      placeOn(chosen, c, c.days);
      assignedCount++;
      if (c.made) {
        if ((c.madeRef.block || '') !== chosen) changedCount++;
        c.madeRef.block = chosen;
      } else {
        if (chosen === c.origBlock) delete nextBlocks[c.id];
        else nextBlocks[c.id] = chosen;
        if (chosen !== c.curBlock) changedCount++;
      }
    }

    // Keep blocks clean: drop keys equal to original feed value.
    for (const t of trips) {
      if (Object.prototype.hasOwnProperty.call(nextBlocks, t.id) && nextBlocks[t.id] === (t.block || '')) delete nextBlocks[t.id];
    }

    return {
      edit: { ...edit, blocks: nextBlocks, made: nextMade },
      createdBlocks,
      assignedCount,
      changedCount,
      skippedFrequency,
      skippedProtected,
      pool,
    };
  }

  // Minimum path cover of the time-ordered trip DAG. Each run has one
  // successor slot and one predecessor slot. Hungarian assignment to real
  // or dummy successors minimizes fleet first, then empty driving seconds.
  function optimizeFleet(input, cfg = {}) {
    const runs = [...input].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
    const n = runs.length;
    if (!n || n > 400) throw new Error('Choose a line with 1–400 departures on the selected date.');
    if (runs.some(r => !Number.isSafeInteger(r.start) || !Number.isSafeInteger(r.end) || r.end < r.start))
      throw new Error('Resolve invalid trip times before optimizing.');
    // Bound the total fractional cost below one second. Among equal
    // deadhead totals, shorter gaps maximize productive utilization.
    const scale = n * (runs[n - 1].start - runs[0].start + 1);
    const cost = runs.map((r, i) => runs.map((s, j) => {
      if (j <= i || r.end > s.start) return Infinity;
      const link = transition(r, s, cfg.deadheads, cfg.minLayover ?? 300);
      return link.type === 'ok' ? link.deadhead + link.gap / scale : Infinity;
    }));
    // All real links together cost less than one additional vehicle.
    const penalty = scale;
    const m = 2 * n, u = new Float64Array(n + 1), v = new Float64Array(m + 1);
    const owner = new Int32Array(m + 1), via = new Int32Array(m + 1);
    for (let row = 1; row <= n; row++) {
      owner[0] = row;
      const seen = new Uint8Array(m + 1), slack = new Float64Array(m + 1).fill(Infinity);
      let col = 0;
      do {
        seen[col] = 1;
        const i = owner[col];
        let delta = Infinity, next = 0;
        for (let j = 1; j <= m; j++) {
          if (seen[j]) continue;
          const d = (j <= n ? cost[i - 1][j - 1] : penalty) - u[i] - v[j];
          if (d < slack[j]) { slack[j] = d; via[j] = col; }
          if (slack[j] < delta) { delta = slack[j]; next = j; }
        }
        for (let j = 0; j <= m; j++) {
          if (seen[j]) { u[owner[j]] += delta; v[j] -= delta; }
          else slack[j] -= delta;
        }
        col = next;
      } while (owner[col]);
      while (col) { owner[col] = owner[via[col]]; col = via[col]; }
    }
    const successor = new Map(), chains = [];
    let empty = 0, drive = 0, span = 0;
    for (let j = 1; j <= n; j++) if (owner[j]) {
      successor.set(owner[j] - 1, j - 1);
      empty += Math.floor(cost[owner[j] - 1][j - 1]);
    }
    for (let i = 0; i < n; i++) if (!owner[i + 1]) {
      const chain = [];
      for (let k = i; k !== undefined; k = successor.get(k)) {
        chain.push(runs[k]);
        drive += runs[k].end - runs[k].start;
      }
      chains.push(chain);
      span += chain[chain.length - 1].end - chain[0].start;
    }
    return { chains, empty, utilization: span ? Math.round(100 * drive / span) : null };
  }

  function clearBlocks(edit, trips, days, scope) {
    const nextBlocks = { ...(edit.blocks || {}) };
    const nextMade = (edit.made || []).map((m) => ({ ...m }));
    let changed = 0;
    const skippedProtected = [];
    for (const t of trips) {
      const all = days.get(t.service) || new Set();
      const on = [...all].filter((d) => !scope || scope.has(d));
      if (!on.length) continue;
      if (t.frequency) { skippedProtected.push(t.id); continue; }
      if (on.length < all.size && t.refs && t.refs.length) { skippedProtected.push(t.id); continue; }
      const cur = blockOfTrip(edit, t.id, t.block, false);
      if (cur !== '') {
        if ((t.block || '') === '') delete nextBlocks[t.id];
        else nextBlocks[t.id] = '';
        changed++;
      }
    }
    for (const m of nextMade) {
      if (m.block) { m.block = ''; changed++; }
    }
    return { edit: { ...edit, blocks: nextBlocks, made: nextMade }, changed, skippedProtected };
  }

  function setTripBlock(edit, trip, blockId, isMade = false) {
    if (isMade) {
      return { ...edit, made: (edit.made || []).map((m) => (m.id === trip.id ? { ...m, block: blockId } : m)) };
    }
    const nextBlocks = { ...(edit.blocks || {}) };
    if (blockId === (trip.block || '')) delete nextBlocks[trip.id];
    else nextBlocks[trip.id] = blockId;
    return { ...edit, blocks: nextBlocks };
  }

  /* ---------- report summary ---------- */
  function summary(dayInfo, surveyResult, cfg, deadheads, stops) {
    const stopName = (id) => { const s = stops.find((x) => x.id === id); return s ? s.name : id; };
    return {
      min_layover_seconds: Math.max(0, cfg.minLayover ?? 300),
      deadheads: Object.entries(deadheads || {}).map(([k, secs]) => {
        const [from, to] = parseDeadheadKey(k);
        return { from_stop_id: from, from_stop_name: stopName(from), to_stop_id: to, to_stop_name: stopName(to), seconds: secs };
      }),
      vehicle_count_max: surveyResult.maxVehicles,
      unassigned_trips_max: surveyResult.maxUnassigned,
      conflicts: surveyResult.conflicts.map((c) => ({
        type: c.type,
        block_id: c.block,
        trips: c.ids,
        from_stop_id: c.fromStopId,
        to_stop_id: c.toStopId,
        gap_seconds: c.gap,
        deadhead_seconds: c.deadhead,
        layover_seconds: c.layover,
        from_the_day_before: c.before || null,
        already_in_the_feed: !c.fresh,
        dates: c.days.map(Core.fromDay),
      })),
    };
  }

  return Object.freeze({
    DAY,
    hm,
    compareId,
    validateBlockId,
    nextBlockId,
    deadheadKey,
    parseDeadheadKey,
    deadheadOf,
    setDeadhead,
    transition,
    blockOfTrip,
    runsForDay,
    buildDay,
    survey,
    validateTripBlock,
    generate,
    optimizeFleet,
    clearBlocks,
    setTripBlock,
    summary,
  });
}));
