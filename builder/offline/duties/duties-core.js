/* DutiesCore: deterministic driver duties from vehicle blocks for a selected service date (P15.0 + P15.1).
   No DOM, no network, no file access. Times are seconds from the start of the service day (24:10 is 87000).

   Key safety & determinism invariants:
   - Read-only with respect to GTFS feed, vehicle blocks (block_id) and all other service dates.
   - Each eligible trip is assigned to EXACTLY ONE driver duty, OR explicitly listed in unassigned with a reason.
   - Duplicate assignments and invalid/overlapping manual moves are rejected by mutation helpers.
   - Same-stop transfers have 0 deadhead; different-stop transfers require an explicit configured deadhead time.
     Missing deadheads are flagged as unknown transfers and NEVER silently assumed to be zero.
   - Overnight continuations (previous day's trip ending >= 24:00) occupy [0, end - 86400] on the selected day
     as read-only context and participate in overlap, handover and transfer checks.
   - Planning rules (max driving, max span, break duration, handover buffer) are labeled as planning assumptions.
     Regulatory compliance, optimization and roster exports are explicitly outside this release. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../blocks/blocks-core.js'));
  } else {
    root.DutiesCore = factory(root.BlocksCore);
  }
}(typeof self !== 'undefined' ? self : this, function (BC) {
  'use strict';

  const DAY = BC ? BC.DAY : 86400;
  const BAD_ID = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/;
  const compareId = (a, b) => String(a).localeCompare(String(b), 'fi', { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
  const hm = BC ? BC.hm : (t) => {
    const neg = t < 0, s = Math.abs(Math.round(t));
    return (neg ? '-' : '') + String(Math.floor(s / 3600)).padStart(2, '0') + ':' + String(Math.floor(s / 60) % 60).padStart(2, '0') + (s % 60 ? ':' + String(s % 60).padStart(2, '0') : '');
  };

  const DEFAULT_CONFIG = Object.freeze({
    maxContinuousSec: 270 * 60,   // Planning assumption: 4h30 before relief/break
    maxDutySpanSec: 600 * 60,     // Planning assumption: 10h00 total duty span
    breakDurationSec: 30 * 60,    // Planning assumption: 30 min break duration
    breakAfterSec: 180 * 60,      // Planning assumption: insert auto-break after 3h00 work if gap fits
    minHandoverSec: 5 * 60,       // Planning assumption: 5 min driver relief/handover buffer
    prefix: 'D',
    deadheads: {},
    allowVehicleChanges: false,   // Deterministic cross-block chaining disabled by default (manual moves always allowed)
    includeUnblocked: false,      // Explain unblocked trips instead of auto-assigning them
  });

  function normalizeConfig(raw = {}) {
    const num = (v, def, min, max) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def;
    };
    const prefix = String(raw.prefix || DEFAULT_CONFIG.prefix).trim().slice(0, 12) || 'D';
    return {
      maxContinuousSec: num(raw.maxContinuousSec, DEFAULT_CONFIG.maxContinuousSec, 30 * 60, 16 * 3600),
      maxDutySpanSec: num(raw.maxDutySpanSec, DEFAULT_CONFIG.maxDutySpanSec, 60 * 60, 20 * 3600),
      breakDurationSec: num(raw.breakDurationSec, DEFAULT_CONFIG.breakDurationSec, 5 * 60, 4 * 3600),
      breakAfterSec: num(raw.breakAfterSec, DEFAULT_CONFIG.breakAfterSec, 15 * 60, 12 * 3600),
      minHandoverSec: num(raw.minHandoverSec, DEFAULT_CONFIG.minHandoverSec, 0, 120 * 60),
      prefix,
      deadheads: raw.deadheads && typeof raw.deadheads === 'object' ? { ...raw.deadheads } : {},
      allowVehicleChanges: Boolean(raw.allowVehicleChanges),
      includeUnblocked: Boolean(raw.includeUnblocked),
    };
  }

  function planningAssumptions(cfgRaw) {
    const c = normalizeConfig(cfgRaw);
    return [
      { key: 'max_continuous', label: 'Max continuous work (planning assumption)', value: Math.round(c.maxContinuousSec / 60) + ' min' },
      { key: 'max_span', label: 'Max duty span (planning assumption)', value: Math.round(c.maxDutySpanSec / 60) + ' min' },
      { key: 'break_duration', label: 'Break duration (planning assumption)', value: Math.round(c.breakDurationSec / 60) + ' min' },
      { key: 'break_after', label: 'Auto-break threshold (planning assumption)', value: Math.round(c.breakAfterSec / 60) + ' min' },
      { key: 'min_handover', label: 'Min handover buffer (planning assumption)', value: Math.round(c.minHandoverSec / 60) + ' min' },
      { key: 'deadhead_rule', label: 'Different-stop transfer rule', value: 'Configured deadhead only (never assumed zero)' },
      { key: 'scope_note', label: 'Outside P15 release', value: 'Regulatory/labor compliance, optimization, roster exports' },
    ];
  }

  function validateDriverId(id) {
    if (typeof id !== 'string' || !id.trim()) return 'Driver ID is required.';
    if (id !== id.trim() || BAD_ID.test(id)) return 'Driver ID cannot start/end with spaces or contain control characters.';
    if (id.length > 64) return 'Driver ID is too long (64 characters max).';
    return '';
  }

  function nextId(used, prefix) {
    const clean = String(prefix || 'D').trim() || 'D';
    for (let n = 1; ; n++) {
      const id = clean + n;
      if (!used.has(id)) { used.add(id); return id; }
    }
  }

  function deadheadOf(fromStopId, toStopId, deadheads) {
    if (BC && BC.deadheadOf) return BC.deadheadOf(fromStopId, toStopId, deadheads);
    if (!fromStopId || !toStopId) return { known: false, seconds: null, sameStop: false };
    if (fromStopId === toStopId) return { known: true, seconds: 0, sameStop: true };
    const key = fromStopId + '\n' + toStopId;
    if (deadheads && Object.prototype.hasOwnProperty.call(deadheads, key)) {
      const v = deadheads[key];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { known: true, seconds: v, sameStop: false };
    }
    return { known: false, seconds: null, sameStop: false };
  }

  function cloneState(state) {
    return {
      day: state.day,
      drivers: (state.drivers || []).map((d) => ({ ...d })),
      assignments: { ...(state.assignments || {}) }, // tripId -> driverId
      breaks: (state.breaks || []).map((b) => ({ ...b })),
      unassignedReasons: { ...(state.unassignedReasons || {}) }, // tripId -> reason code
      nextBreakSeq: state.nextBreakSeq || 1,
    };
  }

  /* ---------- eligible & context trips from BlocksCore.buildDay ---------- */
  function extractRuns(dayInfo) {
    const eligible = [];
    const context = []; // mate / overnight ghost runs (read-only)
    const byId = new Map();
    const vehicles = (dayInfo && dayInfo.vehicles) || [];
    for (const v of vehicles) {
      for (const r of v.runs || []) {
        const snap = { ...r, block: r.block || v.block || '' };
        if (snap.ghost || snap.mate) {
          context.push(snap);
        } else {
          eligible.push(snap);
          byId.set(snap.id, snap);
        }
      }
    }
    for (const r of (dayInfo && dayInfo.unassigned) || []) {
      const snap = { ...r, block: r.block || '' };
      if (!snap.ghost && !snap.mate) {
        eligible.push(snap);
        byId.set(snap.id, snap);
      }
    }
    eligible.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
    context.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
    return { eligible, context, byId };
  }

  function emptyState(day) {
    return { day: day ?? 0, drivers: [], assignments: {}, breaks: [], unassignedReasons: {}, nextBreakSeq: 1 };
  }

  function reasonText(code) {
    switch (code) {
      case 'frequency_trip': return 'Frequency-based trip (excluded from deterministic duty generation)';
      case 'no_vehicle_block': return 'Trip has no vehicle block assigned on this date';
      case 'invalid_times': return 'Trip has missing or invalid start/end times';
      case 'manually_unassigned': return 'Unassigned manually in Duties view';
      case 'overlap_rejected': return 'Could not assign without overlapping existing work';
      case 'unassigned':
      default: return 'Not assigned to any driver duty';
    }
  }

  /* ---------- deterministic duty generation from vehicle blocks ---------- */
  function generateDuties(dayInfo, rawCfg = {}) {
    const cfg = normalizeConfig(rawCfg);
    const { eligible } = extractRuns(dayInfo);
    const state = emptyState(dayInfo ? dayInfo.day : 0);
    const usedDriverIds = new Set();
    let breakSeq = 1;

    // Group eligible trips by vehicle block (deterministic order).
    const byBlock = new Map();
    for (const r of eligible) {
      if (r.frequency) {
        state.unassignedReasons[r.id] = 'frequency_trip';
        continue;
      }
      if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end < r.start) {
        state.unassignedReasons[r.id] = 'invalid_times';
        continue;
      }
      if (!r.block) {
        if (!cfg.includeUnblocked) {
          state.unassignedReasons[r.id] = 'no_vehicle_block';
          continue;
        }
      }
      const key = r.block || '__UNBLOCKED__';
      if (!byBlock.has(key)) byBlock.set(key, []);
      byBlock.get(key).push(r);
    }

    const blockKeys = [...byBlock.keys()].sort((a, b) => {
      if (a === '__UNBLOCKED__') return 1;
      if (b === '__UNBLOCKED__') return -1;
      return compareId(a, b);
    });

    const segments = []; // built per block first, then optionally chained across blocks
    for (const bk of blockKeys) {
      const list = byBlock.get(bk).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      let cur = null;

      const closeCur = () => {
        if (cur && cur.trips.length) segments.push(cur);
        cur = null;
      };

      for (const r of list) {
        if (!cur) {
          cur = {
            trips: [r],
            breaks: [],
            start: r.start,
            end: r.end,
            workSinceBreak: r.end - r.start,
            blockId: r.block || '',
          };
          continue;
        }
        const prev = cur.trips[cur.trips.length - 1];
        const gap = r.start - prev.end;
        const dh = r.block && prev.block === r.block
          ? deadheadOf(prev.lastStopId, r.firstStopId, cfg.deadheads)
          : { known: false, seconds: null, sameStop: false };
        const canBreakHere = gap >= cfg.breakDurationSec && (dh.sameStop || (dh.known && gap - dh.seconds >= cfg.breakDurationSec));
        const wouldSpan = r.end - cur.start > cfg.maxDutySpanSec;
        const wouldContinuous = cur.workSinceBreak + (r.end - r.start) > cfg.maxContinuousSec;
        const isOverlap = gap < 0;
        const isUnknownOrInfeasible = r.block && prev.block === r.block && (!dh.known || gap < dh.seconds);

        // If continuous work exceeds assumption AND we have enough gap for a break, insert an explicit break!
        if (!isOverlap && !isUnknownOrInfeasible && !wouldSpan && wouldContinuous && canBreakHere) {
          const dhPad = dh.sameStop ? 0 : dh.seconds;
          const bStart = prev.end + dhPad;
          const bEnd = bStart + cfg.breakDurationSec;
          if (bEnd <= r.start) {
            cur.breaks.push({
              id: 'BRK-' + (breakSeq++),
              start: bStart,
              end: bEnd,
              stopId: prev.lastStopId || r.firstStopId || '',
              blockId: r.block || '',
              label: 'Break (assumed)',
              auto: true,
            });
            cur.trips.push(r);
            cur.end = r.end;
            cur.workSinceBreak = r.end - r.start;
            continue;
          }
        }

        // Also proactively insert a break once workSinceBreak >= breakAfterSec if there is a clean break-sized gap.
        if (!isOverlap && !isUnknownOrInfeasible && !wouldSpan && cur.workSinceBreak >= cfg.breakAfterSec && canBreakHere && !wouldContinuous) {
          const dhPad = dh.sameStop ? 0 : dh.seconds;
          const bStart = prev.end + dhPad;
          const bEnd = bStart + cfg.breakDurationSec;
          if (bEnd <= r.start) {
            cur.breaks.push({
              id: 'BRK-' + (breakSeq++),
              start: bStart,
              end: bEnd,
              stopId: prev.lastStopId || r.firstStopId || '',
              blockId: r.block || '',
              label: 'Break (assumed)',
              auto: true,
            });
            cur.trips.push(r);
            cur.end = r.end;
            cur.workSinceBreak = r.end - r.start;
            continue;
          }
        }

        // Split into a new driver duty segment on overlap, span limit, continuous limit (without break), or missing block.
        if (isOverlap || wouldSpan || wouldContinuous || (!r.block && bk === '__UNBLOCKED__')) {
          closeCur();
          cur = {
            trips: [r],
            breaks: [],
            start: r.start,
            end: r.end,
            workSinceBreak: r.end - r.start,
            blockId: r.block || '',
          };
          continue;
        }

        cur.trips.push(r);
        cur.end = r.end;
        cur.workSinceBreak += r.end - r.start;
      }
      closeCur();
    }

    // Optional deterministic cross-block chaining (vehicle changes) when explicitly enabled.
    const driversOut = [];
    segments.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
    for (const seg of segments) {
      let target = null;
      if (cfg.allowVehicleChanges && seg.blockId) {
        const firstTrip = seg.trips[0];
        for (const d of driversOut) {
          const lastTrip = d.lastTrip;
          if (!lastTrip || lastTrip.block === seg.blockId) continue;
          const gap = firstTrip.start - lastTrip.end;
          if (gap < 0) continue;
          const dh = deadheadOf(lastTrip.lastStopId, firstTrip.firstStopId, cfg.deadheads);
          if (!dh.known || gap < dh.seconds + cfg.minHandoverSec) continue;
          if (seg.end - d.start > cfg.maxDutySpanSec) continue;
          const segWork = seg.trips.reduce((acc, t) => acc + (t.end - t.start), 0);
          if (d.workSinceBreak + segWork > cfg.maxContinuousSec && gap < dh.seconds + cfg.breakDurationSec) continue;
          target = d;
          break;
        }
      }
      if (!target) {
        const id = nextId(usedDriverIds, cfg.prefix);
        target = { id, label: 'Driver ' + id.replace(/^\D+/, '') || id, start: seg.start, end: seg.end, lastTrip: seg.trips[seg.trips.length - 1], workSinceBreak: 0 };
        state.drivers.push({ id: target.id, label: target.label });
        driversOut.push(target);
      } else {
        const prev = target.lastTrip;
        const firstTrip = seg.trips[0];
        const dh = deadheadOf(prev.lastStopId, firstTrip.firstStopId, cfg.deadheads);
        const gap = firstTrip.start - prev.end;
        if (dh.known && gap - dh.seconds >= cfg.breakDurationSec) {
          const bStart = prev.end + dh.seconds;
          state.breaks.push({
            id: 'BRK-' + (breakSeq++),
            driverId: target.id,
            start: bStart,
            end: bStart + cfg.breakDurationSec,
            stopId: prev.lastStopId || '',
            blockId: firstTrip.block || '',
            label: 'Break / changeover',
            auto: true,
          });
          target.workSinceBreak = 0;
        }
        target.end = seg.end;
        target.lastTrip = seg.trips[seg.trips.length - 1];
      }
      for (const t of seg.trips) {
        state.assignments[t.id] = target.id;
        target.workSinceBreak += t.end - t.start;
      }
      for (const b of seg.breaks) {
        state.breaks.push({ ...b, driverId: target.id });
        target.workSinceBreak = seg.trips[seg.trips.length - 1].end - seg.trips[seg.trips.length - 1].start;
      }
    }

    state.nextBreakSeq = breakSeq;
    return state;
  }

  /* ---------- full evaluation: duties, handovers, vehicle changes, conflicts, coverage ---------- */
  function evaluate(state, dayInfo, rawCfg = {}) {
    const cfg = normalizeConfig(rawCfg);
    const { eligible, context, byId } = extractRuns(dayInfo);
    const st = state || emptyState(dayInfo ? dayInfo.day : 0);
    const driverMap = new Map();
    for (const d of st.drivers || []) {
      driverMap.set(d.id, {
        id: d.id,
        label: d.label || d.id,
        trips: [],
        breaks: [],
        items: [],
        vehicleIds: [],
        spanSec: 0,
        drivingSec: 0,
        breakSec: 0,
        hasConflict: false,
        hasUnknown: false,
        hasOvernight: false,
      });
    }

    const conflicts = [];
    const seenTripOwner = new Map();
    const unassigned = [];

    // Check duplicate assignments & map trips into driver duties.
    for (const r of eligible) {
      const driverId = st.assignments && Object.prototype.hasOwnProperty.call(st.assignments, r.id) ? st.assignments[r.id] : '';
      if (!driverId || !driverMap.has(driverId)) {
        const reason = (st.unassignedReasons && st.unassignedReasons[r.id])
          || (r.frequency ? 'frequency_trip' : !r.block ? 'no_vehicle_block' : 'unassigned');
        unassigned.push({ trip: r, reason, text: reasonText(reason) });
        continue;
      }
      if (seenTripOwner.has(r.id)) {
        conflicts.push({
          type: 'duplicate_assignment',
          driverId,
          ids: [r.id],
          start: r.start,
          end: r.end,
          message: 'Trip ' + r.id + ' is assigned to multiple drivers (' + seenTripOwner.get(r.id) + ' and ' + driverId + ').',
          key: 'dup|' + r.id,
        });
        continue;
      }
      seenTripOwner.set(r.id, driverId);
      const drv = driverMap.get(driverId);
      drv.trips.push(r);
      if (r.rawEnd >= DAY || r.ghost) drv.hasOvernight = true;
    }

    // Map breaks into driver duties.
    for (const b of st.breaks || []) {
      const drv = driverMap.get(b.driverId);
      if (!drv) continue;
      if (!Number.isFinite(b.start) || !Number.isFinite(b.end) || b.end <= b.start) {
        conflicts.push({
          type: 'invalid_break',
          driverId: b.driverId,
          ids: [b.id],
          start: b.start,
          end: b.end,
          message: 'Break ' + b.id + ' on ' + drv.id + ' has invalid start/end times.',
          key: 'brk_bad|' + b.id,
        });
        continue;
      }
      drv.breaks.push({ ...b });
    }

    const vehicleChanges = [];
    const byDriver = new Map();
    const byTrip = new Map();
    const pushDriverConflict = (c) => {
      conflicts.push(c);
      if (c.driverId) {
        if (!byDriver.has(c.driverId)) byDriver.set(c.driverId, []);
        byDriver.get(c.driverId).push(c);
        const drv = driverMap.get(c.driverId);
        if (drv) {
          if (c.type === 'unknown_transfer' || c.type === 'assumption_span' || c.type === 'assumption_continuous') {
            if (c.type === 'unknown_transfer') drv.hasUnknown = true;
          } else {
            drv.hasConflict = true;
          }
        }
      }
      for (const id of c.ids || []) {
        if (!byTrip.has(id)) byTrip.set(id, []);
        byTrip.get(id).push(c);
      }
    };

    // Per-driver timeline, overlap, transfer, break and assumption checks.
    const duties = [];
    for (const drv of [...driverMap.values()].sort((a, b) => compareId(a.id, b.id))) {
      drv.trips.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      drv.breaks.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      drv.items = [
        ...drv.trips.map((t) => ({ kind: 'trip', id: t.id, start: t.start, end: t.end, data: t })),
        ...drv.breaks.map((b) => ({ kind: 'break', id: b.id, start: b.start, end: b.end, data: b })),
      ].sort((a, b) => a.start - b.start || (a.kind === 'break' ? -1 : 1) || a.end - b.end || compareId(a.id, b.id));

      drv.vehicleIds = [...new Set(drv.trips.map((t) => t.block).filter(Boolean))].sort(compareId);
      drv.drivingSec = drv.trips.reduce((sum, t) => sum + Math.max(0, t.end - t.start), 0);
      drv.breakSec = drv.breaks.reduce((sum, b) => sum + Math.max(0, b.end - b.start), 0);
      if (drv.items.length) {
        drv.spanSec = Math.max(...drv.items.map((x) => x.end)) - Math.min(...drv.items.map((x) => x.start));
      }

      // Check overlaps between any two items (trip-trip, trip-break, break-break).
      for (let i = 0; i < drv.items.length; i++) {
        for (let j = i + 1; j < drv.items.length; j++) {
          const a = drv.items[i], b = drv.items[j];
          if (b.start >= a.end) break;
          const overlapType = (a.kind === 'break' || b.kind === 'break') ? 'break_overlap' : 'overlap';
          pushDriverConflict({
            type: overlapType,
            driverId: drv.id,
            ids: [a.id, b.id],
            from: a,
            to: b,
            gap: b.start - a.end,
            message: (overlapType === 'break_overlap' ? 'Break overlap' : 'Trip overlap') + ' on ' + drv.id + ': ' + a.id + ' (' + hm(a.start) + '–' + hm(a.end) + ') and ' + b.id + ' (' + hm(b.start) + '–' + hm(b.end) + ').',
            key: [overlapType, drv.id, a.id, b.id].join('|'),
          });
        }
      }

      // Check consecutive trips for transfers, deadheads & vehicle changes.
      for (let i = 0; i < drv.trips.length - 1; i++) {
        const a = drv.trips[i], b = drv.trips[i + 1];
        const gap = b.start - a.end;
        const dh = deadheadOf(a.lastStopId, b.firstStopId, cfg.deadheads);
        const isVehicleChange = Boolean(a.block && b.block && a.block !== b.block);
        let status = 'ok';
        if (gap < 0) status = 'overlap';
        else if (!dh.known) {
          status = 'unknown_transfer';
          pushDriverConflict({
            type: 'unknown_transfer',
            driverId: drv.id,
            ids: [a.id, b.id],
            fromStopId: a.lastStopId,
            toStopId: b.firstStopId,
            gap,
            deadhead: null,
            message: 'Unknown transfer on ' + drv.id + ': ' + a.lastStopId + ' → ' + b.firstStopId + ' (gap ' + Math.round(gap / 60) + ' min; deadhead not configured).',
            key: ['unk', drv.id, a.id, b.id].join('|'),
          });
        } else if (gap < dh.seconds) {
          status = 'infeasible_transfer';
          pushDriverConflict({
            type: 'infeasible_transfer',
            driverId: drv.id,
            ids: [a.id, b.id],
            fromStopId: a.lastStopId,
            toStopId: b.firstStopId,
            gap,
            deadhead: dh.seconds,
            message: 'Infeasible transfer on ' + drv.id + ': ' + a.lastStopId + ' → ' + b.firstStopId + ' (gap ' + Math.round(gap / 60) + ' min < deadhead ' + Math.round(dh.seconds / 60) + ' min).',
            key: ['infeas', drv.id, a.id, b.id].join('|'),
          });
        } else if (isVehicleChange && gap < dh.seconds + cfg.minHandoverSec) {
          status = 'short_handover';
          pushDriverConflict({
            type: 'short_handover',
            driverId: drv.id,
            ids: [a.id, b.id],
            fromStopId: a.lastStopId,
            toStopId: b.firstStopId,
            gap,
            deadhead: dh.seconds,
            message: 'Short vehicle-change buffer on ' + drv.id + ': ' + a.block + ' → ' + b.block + ' (' + Math.round((gap - dh.seconds) / 60) + ' min after deadhead).',
            key: ['vc_short', drv.id, a.id, b.id].join('|'),
          });
        }
        if (isVehicleChange) {
          vehicleChanges.push({
            driverId: drv.id,
            fromTripId: a.id,
            toTripId: b.id,
            fromBlock: a.block,
            toBlock: b.block,
            fromStopId: a.lastStopId,
            toStopId: b.firstStopId,
            time: a.end,
            nextTime: b.start,
            gap,
            deadhead: dh.known ? dh.seconds : null,
            status,
          });
        }
      }

      // Labeled planning assumption notices (not regulatory compliance).
      if (drv.spanSec > cfg.maxDutySpanSec) {
        pushDriverConflict({
          type: 'assumption_span',
          driverId: drv.id,
          ids: drv.trips.map((t) => t.id).slice(0, 2),
          message: 'Planning assumption exceeded on ' + drv.id + ': span ' + Math.round(drv.spanSec / 60) + ' min > ' + Math.round(cfg.maxDutySpanSec / 60) + ' min (not a legal compliance check).',
          key: 'span|' + drv.id,
        });
      }
      // Track continuous work without break.
      let continuous = 0, maxCont = 0;
      for (const it of drv.items) {
        if (it.kind === 'break') { continuous = 0; continue; }
        continuous += Math.max(0, it.end - it.start);
        if (continuous > maxCont) maxCont = continuous;
      }
      if (maxCont > cfg.maxContinuousSec) {
        pushDriverConflict({
          type: 'assumption_continuous',
          driverId: drv.id,
          ids: drv.trips.map((t) => t.id).slice(0, 2),
          message: 'Planning assumption exceeded on ' + drv.id + ': continuous work ' + Math.round(maxCont / 60) + ' min > ' + Math.round(cfg.maxContinuousSec / 60) + ' min (not a legal compliance check).',
          key: 'cont|' + drv.id,
        });
      }

      duties.push(drv);
    }

    // Driver relief / handovers on the same vehicle block.
    const handovers = [];
    for (const v of (dayInfo && dayInfo.vehicles) || []) {
      const sorted = [...(v.runs || [])].filter((r) => !r.mate).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      for (let i = 0; i < sorted.length - 1; i++) {
        const a = sorted[i], b = sorted[i + 1];
        const da = a.ghost ? 'PREV_DAY' : (seenTripOwner.get(a.id) || '');
        const db = b.ghost ? 'PREV_DAY' : (seenTripOwner.get(b.id) || '');
        if (!da || !db || da === db || (a.ghost && b.ghost)) continue;
        const gap = b.start - a.end;
        const dh = deadheadOf(a.lastStopId, b.firstStopId, cfg.deadheads);
        let status = 'ok';
        if (gap < 0) status = 'overlap';
        else if (!dh.known) status = 'unknown_transfer';
        else if (gap < dh.seconds) status = 'infeasible_transfer';
        else if (gap < dh.seconds + cfg.minHandoverSec) status = 'short_handover';
        handovers.push({
          blockId: v.block,
          fromDriver: da,
          toDriver: db,
          fromTripId: a.id,
          toTripId: b.id,
          time: a.end,
          nextTime: b.start,
          fromStopId: a.lastStopId,
          toStopId: b.firstStopId,
          sameStop: a.lastStopId === b.firstStopId,
          gap,
          deadhead: dh.known ? dh.seconds : null,
          status,
          overnightFromPrevDay: Boolean(a.ghost),
        });
      }
    }

    const hardConflicts = conflicts.filter((c) => c.type !== 'unknown_transfer' && c.type !== 'assumption_span' && c.type !== 'assumption_continuous');
    const unknownTransfers = conflicts.filter((c) => c.type === 'unknown_transfer');
    const assumptions = conflicts.filter((c) => c.type === 'assumption_span' || c.type === 'assumption_continuous');
    const coveredCount = seenTripOwner.size;
    const totalEligible = eligible.length;

    return {
      day: dayInfo ? dayInfo.day : st.day,
      config: cfg,
      assumptionsList: planningAssumptions(cfg),
      duties,
      unassigned,
      contextRuns: context,
      handovers,
      vehicleChanges,
      conflicts,
      hardConflicts,
      unknownTransfers,
      assumptionNotices: assumptions,
      byDriver,
      byTrip,
      byId,
      stats: {
        driverCount: duties.filter((d) => d.trips.length || d.breaks.length).length,
        totalDrivers: duties.length,
        eligibleTrips: totalEligible,
        coveredTrips: coveredCount,
        unassignedTrips: unassigned.length,
        coveragePct: totalEligible ? Math.round((100 * coveredCount) / totalEligible) : 100,
        breakCount: duties.reduce((s, d) => s + d.breaks.length, 0),
        handoverCount: handovers.length,
        vehicleChangeCount: vehicleChanges.length,
        conflictCount: hardConflicts.length,
        unknownTransferCount: unknownTransfers.length,
        assumptionNoticeCount: assumptions.length,
        overnightCount: eligible.filter((r) => r.rawEnd >= DAY).length + context.filter((r) => r.ghost).length,
        coverageInvariantOk: coveredCount + unassigned.length === totalEligible && !conflicts.some((c) => c.type === 'duplicate_assignment'),
      },
    };
  }

  /* ---------- validated mutations (prevent invalid & duplicate assignments) ---------- */
  function assignTrip(state, tripId, targetDriverId, dayInfo, rawCfg = {}) {
    const cfg = normalizeConfig(rawCfg);
    const { byId } = extractRuns(dayInfo);
    const trip = byId.get(tripId);
    if (!trip) return { ok: false, code: 'unknown_trip', error: 'Trip ' + tripId + ' is not eligible on the selected date.' };
    if (trip.frequency) return { ok: false, code: 'frequency_trip', error: 'Frequency trip ' + tripId + ' cannot be assigned to a duty.' };

    const next = cloneState(state);
    if (!targetDriverId) {
      delete next.assignments[tripId];
      next.unassignedReasons[tripId] = 'manually_unassigned';
      return { ok: true, state: next };
    }

    const bad = validateDriverId(targetDriverId);
    if (bad) return { ok: false, code: 'invalid_driver', error: bad };

    // Ensure driver exists.
    if (!next.drivers.some((d) => d.id === targetDriverId)) {
      next.drivers.push({ id: targetDriverId, label: 'Driver ' + targetDriverId.replace(/^\D+/, '') || targetDriverId });
    }

    // Reject if already on the same driver (no-op duplicate guard).
    if (next.assignments[tripId] === targetDriverId) {
      return { ok: false, code: 'duplicate', error: 'Trip ' + tripId + ' is already assigned to ' + targetDriverId + '.' };
    }

    // Reject hard overlaps on target driver (trips or breaks).
    for (const [otherId, owner] of Object.entries(next.assignments)) {
      if (owner !== targetDriverId || otherId === tripId) continue;
      const other = byId.get(otherId);
      if (!other) continue;
      if (trip.start < other.end && other.start < trip.end) {
        return {
          ok: false,
          code: 'overlap',
          error: 'Cannot assign trip ' + tripId + ' (' + hm(trip.start) + '–' + hm(trip.end) + ') to ' + targetDriverId + ': overlaps trip ' + otherId + ' (' + hm(other.start) + '–' + hm(other.end) + ').',
        };
      }
    }
    for (const b of next.breaks) {
      if (b.driverId !== targetDriverId) continue;
      if (trip.start < b.end && b.start < trip.end) {
        return {
          ok: false,
          code: 'break_overlap',
          error: 'Cannot assign trip ' + tripId + ' to ' + targetDriverId + ': overlaps break ' + b.id + ' (' + hm(b.start) + '–' + hm(b.end) + '). Move or remove the break first.',
        };
      }
    }

    // Move atomically so a trip can never exist in two duties at once.
    next.assignments[tripId] = targetDriverId;
    delete next.unassignedReasons[tripId];
    return { ok: true, state: next, config: cfg };
  }

  function addDriver(state, customId = '') {
    const next = cloneState(state);
    const used = new Set(next.drivers.map((d) => d.id));
    let id = customId ? String(customId).trim() : nextId(used, DEFAULT_CONFIG.prefix);
    const bad = validateDriverId(id);
    if (bad) return { ok: false, code: 'invalid_driver', error: bad };
    if (next.drivers.some((d) => d.id === id)) return { ok: false, code: 'duplicate_driver', error: 'Driver ' + id + ' already exists.' };
    next.drivers.push({ id, label: 'Driver ' + id.replace(/^\D+/, '') || id });
    return { ok: true, state: next, driverId: id };
  }

  function validateBreakPlacement(next, driverId, start, end, ignoreBreakId, byId) {
    if (!Number.isFinite(start) || !Number.isFinite(end)) return 'Break times must be valid numbers.';
    if (start < 0) return 'Break start cannot be before 00:00.';
    if (end <= start) return 'Break duration must be at least 1 minute.';
    if (end - start > 12 * 3600) return 'Break duration cannot exceed 12 hours.';
    if (end > 48 * 3600) return 'Break cannot end after 48:00.';
    for (const [tid, owner] of Object.entries(next.assignments)) {
      if (owner !== driverId) continue;
      const t = byId.get(tid);
      if (!t) continue;
      if (start < t.end && t.start < end) {
        return 'Break (' + hm(start) + '–' + hm(end) + ') overlaps trip ' + tid + ' (' + hm(t.start) + '–' + hm(t.end) + ') on ' + driverId + '.';
      }
    }
    for (const b of next.breaks) {
      if (b.driverId !== driverId || b.id === ignoreBreakId) continue;
      if (start < b.end && b.start < end) {
        return 'Break overlaps existing break ' + b.id + ' (' + hm(b.start) + '–' + hm(b.end) + ') on ' + driverId + '.';
      }
    }
    return '';
  }

  function addBreak(state, driverId, start, durationSec, stopId, label, dayInfo) {
    const { byId } = extractRuns(dayInfo);
    const badId = validateDriverId(driverId);
    if (badId) return { ok: false, code: 'invalid_driver', error: badId };
    const next = cloneState(state);
    if (!next.drivers.some((d) => d.id === driverId)) return { ok: false, code: 'unknown_driver', error: 'Driver ' + driverId + ' does not exist.' };
    const dur = Math.round(Number(durationSec));
    const st = Math.round(Number(start));
    const err = validateBreakPlacement(next, driverId, st, st + dur, '', byId);
    if (err) return { ok: false, code: 'invalid_break', error: err };
    const id = 'BRK-' + (next.nextBreakSeq++);
    next.breaks.push({
      id,
      driverId,
      start: st,
      end: st + dur,
      stopId: String(stopId || '').trim(),
      blockId: '',
      label: String(label || 'Break').trim().slice(0, 48) || 'Break',
      auto: false,
    });
    return { ok: true, state: next, breakId: id };
  }

  function moveBreak(state, breakId, targetDriverId, nextStart, nextDurationSec, stopId, label, dayInfo) {
    const { byId } = extractRuns(dayInfo);
    const next = cloneState(state);
    const idx = next.breaks.findIndex((b) => b.id === breakId);
    if (idx < 0) return { ok: false, code: 'unknown_break', error: 'Break ' + breakId + ' was not found.' };
    const cur = next.breaks[idx];
    const driverId = targetDriverId || cur.driverId;
    if (!next.drivers.some((d) => d.id === driverId)) return { ok: false, code: 'unknown_driver', error: 'Driver ' + driverId + ' does not exist.' };
    const st = nextStart !== undefined && nextStart !== null ? Math.round(Number(nextStart)) : cur.start;
    const dur = nextDurationSec !== undefined && nextDurationSec !== null ? Math.round(Number(nextDurationSec)) : (cur.end - cur.start);
    const err = validateBreakPlacement(next, driverId, st, st + dur, breakId, byId);
    if (err) return { ok: false, code: 'invalid_break', error: err };
    next.breaks[idx] = {
      ...cur,
      driverId,
      start: st,
      end: st + dur,
      stopId: stopId !== undefined ? String(stopId || '').trim() : cur.stopId,
      label: label !== undefined ? (String(label || 'Break').trim().slice(0, 48) || 'Break') : cur.label,
    };
    return { ok: true, state: next };
  }

  function removeBreak(state, breakId) {
    const next = cloneState(state);
    const before = next.breaks.length;
    next.breaks = next.breaks.filter((b) => b.id !== breakId);
    if (next.breaks.length === before) return { ok: false, code: 'unknown_break', error: 'Break ' + breakId + ' was not found.' };
    return { ok: true, state: next };
  }

  /* ---------- calendar exceptions summary for selected date ---------- */
  function calendarExceptionsForDay(day, services, calendarExceptions) {
    if (!Array.isArray(calendarExceptions) || !calendarExceptions.length) return [];
    const filter = services ? new Set(services) : null;
    return calendarExceptions.filter((ex) => ex.day === day && (!filter || filter.has(ex.service)));
  }

  return Object.freeze({
    DAY,
    DEFAULT_CONFIG,
    hm,
    compareId,
    normalizeConfig,
    planningAssumptions,
    validateDriverId,
    deadheadOf,
    emptyState,
    cloneState,
    extractRuns,
    reasonText,
    generateDuties,
    evaluate,
    assignTrip,
    addDriver,
    addBreak,
    moveBreak,
    removeBreak,
    calendarExceptionsForDay,
  });
}));
