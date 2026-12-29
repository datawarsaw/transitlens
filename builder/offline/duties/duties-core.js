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

  const PLANNING_PRESETS = Object.freeze({
    conservative: Object.freeze({
      id: 'conservative',
      label: 'Conservative urban (planning assumption)',
      description: 'Shorter shifts and longer breaks for buffer margin. Not a legal compliance preset.',
      maxContinuousSec: 210 * 60,
      maxWorkingTimeSec: 450 * 60,
      maxDutySpanSec: 540 * 60,
      breakDurationSec: 45 * 60,
      breakAfterSec: 150 * 60,
      minRestSec: 720 * 60,
      minHandoverSec: 7 * 60,
      breaksPaid: false,
    }),
    standard: Object.freeze({
      id: 'standard',
      label: 'Standard shift (planning assumption)',
      description: 'Balanced editable planning baseline. Not a legal compliance preset.',
      maxContinuousSec: 270 * 60,
      maxWorkingTimeSec: 480 * 60,
      maxDutySpanSec: 600 * 60,
      breakDurationSec: 30 * 60,
      breakAfterSec: 180 * 60,
      minRestSec: 660 * 60,
      minHandoverSec: 5 * 60,
      breaksPaid: false,
    }),
    extended: Object.freeze({
      id: 'extended',
      label: 'Extended split (planning assumption)',
      description: 'Wider duty span for split-shift planning scenarios. Not a legal compliance preset.',
      maxContinuousSec: 270 * 60,
      maxWorkingTimeSec: 540 * 60,
      maxDutySpanSec: 720 * 60,
      breakDurationSec: 30 * 60,
      breakAfterSec: 210 * 60,
      minRestSec: 600 * 60,
      minHandoverSec: 5 * 60,
      breaksPaid: false,
    }),
  });

  const DEFAULT_CONFIG = Object.freeze({
    preset: 'standard',
    maxContinuousSec: 270 * 60,   // Planning assumption: 4h30 continuous driving before break
    maxWorkingTimeSec: 480 * 60,  // Planning assumption: 8h00 paid working time per duty
    maxDutySpanSec: 600 * 60,     // Planning assumption: 10h00 total duty span (spread)
    breakDurationSec: 30 * 60,    // Planning assumption: 30 min break duration
    breakAfterSec: 180 * 60,      // Planning assumption: insert auto-break after 3h00 work if gap fits
    minRestSec: 660 * 60,         // Planning assumption: 11h00 rest between consecutive duties (requires prior history)
    minHandoverSec: 5 * 60,       // Planning assumption: 5 min driver relief/handover buffer
    breaksPaid: false,            // Planning assumption: whether breaks count toward paid working time
    prefix: 'D',
    deadheads: {},                // Vehicle deadhead times (manual > P14.2 directed matrix)
    deadheadSources: {},          // Source label per directed pair key
    driverTravel: {},             // Optional separate driver travel/positioning times (distinct from vehicle deadhead)
    priorDutyEndByDriver: {},     // Optional prior-day duty end times (seconds from prev day start) for rest checks
    allowVehicleChanges: false,   // Deterministic cross-block chaining disabled by default (manual moves always allowed)
    includeUnblocked: false,      // Explain unblocked trips instead of auto-assigning them
  });

  function normalizeConfig(raw = {}) {
    const num = (v, def, min, max) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def;
    };
    const prefix = String(raw.prefix || DEFAULT_CONFIG.prefix).trim().slice(0, 12) || 'D';
    const preset = raw.preset && Object.prototype.hasOwnProperty.call(PLANNING_PRESETS, raw.preset) ? raw.preset : 'custom';
    return {
      preset,
      maxContinuousSec: num(raw.maxContinuousSec, DEFAULT_CONFIG.maxContinuousSec, 30 * 60, 16 * 3600),
      maxWorkingTimeSec: num(raw.maxWorkingTimeSec, DEFAULT_CONFIG.maxWorkingTimeSec, 60 * 60, 20 * 3600),
      maxDutySpanSec: num(raw.maxDutySpanSec, DEFAULT_CONFIG.maxDutySpanSec, 60 * 60, 24 * 3600),
      breakDurationSec: num(raw.breakDurationSec, DEFAULT_CONFIG.breakDurationSec, 5 * 60, 4 * 3600),
      breakAfterSec: num(raw.breakAfterSec, DEFAULT_CONFIG.breakAfterSec, 15 * 60, 12 * 3600),
      minRestSec: num(raw.minRestSec, DEFAULT_CONFIG.minRestSec, 0, 24 * 3600),
      minHandoverSec: num(raw.minHandoverSec, DEFAULT_CONFIG.minHandoverSec, 0, 120 * 60),
      breaksPaid: Boolean(raw.breaksPaid),
      prefix,
      deadheads: raw.deadheads && typeof raw.deadheads === 'object' ? { ...raw.deadheads } : {},
      deadheadSources: raw.deadheadSources && typeof raw.deadheadSources === 'object' ? { ...raw.deadheadSources } : {},
      driverTravel: raw.driverTravel && typeof raw.driverTravel === 'object' ? { ...raw.driverTravel } : {},
      priorDutyEndByDriver: raw.priorDutyEndByDriver && typeof raw.priorDutyEndByDriver === 'object' ? { ...raw.priorDutyEndByDriver } : {},
      allowVehicleChanges: Boolean(raw.allowVehicleChanges),
      includeUnblocked: Boolean(raw.includeUnblocked),
    };
  }

  function mergeTransfers({ manualDeadheads = {}, deadheadMatrix = null, driverTravel = {} } = {}) {
    const deadheads = {};
    const deadheadSources = {};
    let matrixCount = 0;
    let manualCount = 0;
    if (deadheadMatrix && deadheadMatrix.entries && typeof deadheadMatrix.entries === 'object') {
      for (const [k, rec] of Object.entries(deadheadMatrix.entries)) {
        if (!rec || typeof rec.durationSec !== 'number' || !Number.isFinite(rec.durationSec) || rec.durationSec < 0) continue;
        deadheads[k] = Math.round(rec.durationSec);
        deadheadSources[k] = rec.source || 'p14_matrix';
        matrixCount++;
      }
    }
    // Manual entries ALWAYS take precedence over imported/routed matrix entries.
    if (manualDeadheads && typeof manualDeadheads === 'object') {
      for (const [k, secs] of Object.entries(manualDeadheads)) {
        if (typeof secs !== 'number' || !Number.isFinite(secs) || secs < 0) continue;
        deadheads[k] = Math.round(secs);
        deadheadSources[k] = 'manual';
        manualCount++;
      }
    }
    const cleanDriverTravel = {};
    let driverTravelCount = 0;
    if (driverTravel && typeof driverTravel === 'object') {
      for (const [k, secs] of Object.entries(driverTravel)) {
        if (typeof secs !== 'number' || !Number.isFinite(secs) || secs < 0) continue;
        cleanDriverTravel[k] = Math.round(secs);
        driverTravelCount++;
      }
    }
    return {
      deadheads,
      deadheadSources,
      driverTravel: cleanDriverTravel,
      manualCount,
      matrixCount,
      driverTravelCount,
    };
  }

  function planningAssumptions(cfgRaw) {
    const c = normalizeConfig(cfgRaw);
    return [
      { key: 'max_continuous', label: 'Max continuous driving (planning assumption)', value: Math.round(c.maxContinuousSec / 60) + ' min' },
      { key: 'max_working', label: 'Max working time (planning assumption)', value: Math.round(c.maxWorkingTimeSec / 60) + ' min' },
      { key: 'max_span', label: 'Max duty span (planning assumption)', value: Math.round(c.maxDutySpanSec / 60) + ' min' },
      { key: 'break_duration', label: 'Break duration (planning assumption)', value: Math.round(c.breakDurationSec / 60) + ' min' },
      { key: 'break_after', label: 'Auto-break threshold (planning assumption)', value: Math.round(c.breakAfterSec / 60) + ' min' },
      { key: 'min_rest', label: 'Min daily rest (planning assumption)', value: Math.round(c.minRestSec / 60) + ' min' },
      { key: 'min_handover', label: 'Min handover buffer (planning assumption)', value: Math.round(c.minHandoverSec / 60) + ' min' },
      { key: 'breaks_paid', label: 'Breaks paid', value: c.breaksPaid ? 'Yes (counted in paid work)' : 'No (excluded from paid work)' },
      { key: 'deadhead_rule', label: 'Different-stop transfer rule', value: 'Manual or P14.2 directed matrix only (never assumed zero)' },
      { key: 'scope_note', label: 'Legal compliance disclaimer', value: 'Planning assumptions only — not a legal or labor compliance check; no named EU/Finnish statutory presets' },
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

  function deadheadOf(fromStopId, toStopId, deadheads, sources) {
    const base = BC && BC.deadheadOf ? BC.deadheadOf(fromStopId, toStopId, deadheads) : (() => {
      if (!fromStopId || !toStopId) return { known: false, seconds: null, sameStop: false };
      if (fromStopId === toStopId) return { known: true, seconds: 0, sameStop: true };
      const key = fromStopId + '\n' + toStopId;
      if (deadheads && Object.prototype.hasOwnProperty.call(deadheads, key)) {
        const v = deadheads[key];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return { known: true, seconds: v, sameStop: false };
      }
      return { known: false, seconds: null, sameStop: false };
    })();
    if (base.sameStop) return { ...base, source: 'same_stop' };
    if (base.known) {
      const key = fromStopId + '\n' + toStopId;
      const src = (sources && sources[key]) ? sources[key] : 'configured';
      return { ...base, source: src };
    }
    return { ...base, source: 'unknown' };
  }

  // Distinct lookup for driver repositioning/travel between different vehicle blocks.
  // Uses explicit driverTravel entry first; falls back to vehicle deadhead only as a labeled proxy.
  function driverTravelOf(fromStopId, toStopId, cfg) {
    if (!fromStopId || !toStopId) return { known: false, seconds: null, sameStop: false, kind: 'unknown', source: 'unknown' };
    if (fromStopId === toStopId) return { known: true, seconds: 0, sameStop: true, kind: 'same_stop', source: 'same_stop' };
    const key = fromStopId + '\n' + toStopId;
    if (cfg && cfg.driverTravel && Object.prototype.hasOwnProperty.call(cfg.driverTravel, key)) {
      const v = cfg.driverTravel[key];
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        return { known: true, seconds: v, sameStop: false, kind: 'driver_travel', source: 'driver_travel' };
      }
    }
    const dh = deadheadOf(fromStopId, toStopId, cfg && cfg.deadheads, cfg && cfg.deadheadSources);
    if (dh.known) {
      return { ...dh, kind: 'vehicle_deadhead_proxy', source: dh.source };
    }
    return { known: false, seconds: null, sameStop: false, kind: 'unknown', source: 'unknown' };
  }

  function formatMin(sec) {
    if (!Number.isFinite(sec)) return 'unknown';
    return Math.round(sec / 60) + ' min';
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
          const dh = driverTravelOf(lastTrip.lastStopId, firstTrip.firstStopId, cfg);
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
        vehicleDeadheadSec: 0,
        driverTravelSec: 0,
        waitSec: 0,
        paidWorkSec: 0,
        breakSec: 0,
        maxContinuousDrivingSec: 0,
        ruleChecks: [],
        hasConflict: false,
        hasUnknown: false,
        hasUnknownHistory: false,
        hasAssumptionWarning: false,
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
          if (c.type === 'unknown_transfer' || c.type === 'unknown_rest') {
            drv.hasUnknown = true;
            if (c.type === 'unknown_rest') drv.hasUnknownHistory = true;
          } else if (c.type.startsWith('assumption_')) {
            drv.hasAssumptionWarning = true;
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

      // Check consecutive trips for transfers, vehicle deadhead vs driver travel, waits & vehicle changes.
      let drvVehicleDh = 0;
      let drvTravel = 0;
      for (let i = 0; i < drv.trips.length - 1; i++) {
        const a = drv.trips[i], b = drv.trips[i + 1];
        const gap = b.start - a.end;
        const isVehicleChange = Boolean(a.block && b.block && a.block !== b.block);
        const dh = isVehicleChange
          ? driverTravelOf(a.lastStopId, b.firstStopId, cfg)
          : deadheadOf(a.lastStopId, b.firstStopId, cfg.deadheads, cfg.deadheadSources);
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
            time: a.end,
            gap,
            deadhead: null,
            transferKind: isVehicleChange ? 'driver_travel' : 'vehicle_deadhead',
            suggestion: 'Enter a directed transfer time for ' + a.lastStopId + ' → ' + b.firstStopId + ' (manual or P14.2 matrix), or split the duty here.',
            message: 'Unknown ' + (isVehicleChange ? 'driver travel' : 'vehicle deadhead') + ' on ' + drv.id + ' at ' + hm(a.end) + ': ' + a.lastStopId + ' → ' + b.firstStopId + ' (gap ' + formatMin(gap) + '; never assumed zero).',
            key: ['unk', drv.id, a.id, b.id].join('|'),
          });
        } else {
          if (isVehicleChange) drvTravel += dh.seconds;
          else drvVehicleDh += dh.seconds;
          const isProxy = isVehicleChange && dh.kind === 'vehicle_deadhead_proxy';
          const kindText = isVehicleChange
            ? (isProxy ? 'driver travel (vehicle deadhead proxy)' : 'driver travel')
            : 'vehicle deadhead';
          if (gap < dh.seconds) {
            status = 'infeasible_transfer';
            pushDriverConflict({
              type: 'infeasible_transfer',
              driverId: drv.id,
              ids: [a.id, b.id],
              fromStopId: a.lastStopId,
              toStopId: b.firstStopId,
              time: a.end,
              gap,
              actualSec: gap,
              limitSec: dh.seconds,
              deadhead: dh.seconds,
              transferKind: isVehicleChange ? (dh.kind || 'driver_travel') : 'vehicle_deadhead',
              transferSource: dh.source || 'unknown',
              suggestion: 'Move trip ' + b.id + ' to another driver or add at least ' + formatMin(dh.seconds - gap) + ' between trips.' + (isProxy ? ' (Using vehicle deadhead as proxy; enter separate driver travel if different.)' : ''),
              message: 'Infeasible ' + kindText + ' on ' + drv.id + ' at ' + hm(a.end) + ': ' + a.lastStopId + ' → ' + b.firstStopId + ' (gap ' + formatMin(gap) + ' < required ' + formatMin(dh.seconds) + ').',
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
              time: a.end,
              gap,
              actualSec: gap - dh.seconds,
              limitSec: cfg.minHandoverSec,
              deadhead: dh.seconds,
              transferKind: dh.kind || 'driver_travel',
              transferSource: dh.source || 'unknown',
              suggestion: 'Increase handover buffer by ' + formatMin(dh.seconds + cfg.minHandoverSec - gap) + ' or assign ' + b.id + ' to another driver.' + (isProxy ? ' (Using vehicle deadhead as proxy.)' : ''),
              message: 'Short vehicle-change buffer on ' + drv.id + ' at ' + hm(a.end) + ': ' + a.block + ' → ' + b.block + ' (' + formatMin(gap - dh.seconds) + ' / ' + formatMin(cfg.minHandoverSec) + ' handover buffer after ' + kindText + ').',
              key: ['vc_short', drv.id, a.id, b.id].join('|'),
            });
          }
        }
        if (isVehicleChange) {
          const transferLabel = !dh.known
            ? 'Unknown (not assumed 0)'
            : dh.sameStop
              ? 'Same stop (0 min)'
              : dh.kind === 'driver_travel'
                ? 'Driver travel (manual)'
                : 'Vehicle deadhead proxy (' + (dh.source || 'configured') + ')';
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
            transferKind: dh.kind || 'unknown',
            transferSource: dh.source || 'unknown',
            transferLabel,
            status,
          });
        }
      }

      // Time breakdown: driving, vehicle deadhead, driver travel, wait/layover, break, paid work.
      drv.vehicleDeadheadSec = drvVehicleDh;
      drv.driverTravelSec = drvTravel;
      let totalGapSec = 0;
      for (let i = 0; i < drv.items.length - 1; i++) {
        const g = drv.items[i + 1].start - drv.items[i].end;
        if (g > 0) totalGapSec += g;
      }
      // Wait/layover excludes known vehicle deadhead & driver travel; explicit breaks are separate items.
      drv.waitSec = Math.max(0, totalGapSec - drvVehicleDh - drvTravel);
      drv.paidWorkSec = drv.drivingSec + drv.vehicleDeadheadSec + drv.driverTravelSec + drv.waitSec + (cfg.breaksPaid ? drv.breakSec : 0);

      // Track continuous driving without break and exact breach time.
      let continuous = 0, maxCont = 0, maxContTime = drv.items.length ? drv.items[0].start : 0;
      let curContBreachTime = null;
      for (const it of drv.items) {
        if (it.kind === 'break') { continuous = 0; continue; }
        continuous += Math.max(0, it.end - it.start);
        if (continuous > maxCont) {
          maxCont = continuous;
          maxContTime = it.end;
        }
        if (curContBreachTime === null && continuous > cfg.maxContinuousSec) {
          curContBreachTime = it.start + Math.max(0, cfg.maxContinuousSec - (continuous - (it.end - it.start)));
        }
      }
      drv.maxContinuousDrivingSec = maxCont;

      const firstStart = drv.items.length ? drv.items[0].start : 0;
      const lastEnd = drv.items.length ? drv.items[drv.items.length - 1].end : 0;

      // Actual-vs-limit rule checks (planning assumptions only — never legal compliance).
      const ruleChecks = [];
      const addCheck = (chk) => {
        ruleChecks.push(chk);
        if (chk.status === 'exceeded') {
          pushDriverConflict({
            type: chk.conflictType,
            driverId: drv.id,
            ids: drv.trips.map((t) => t.id).slice(0, 2),
            time: chk.time,
            actualSec: chk.actualSec,
            limitSec: chk.limitSec,
            suggestion: chk.suggestion,
            message: chk.message,
            key: chk.key,
          });
        } else if (chk.status === 'unknown' && chk.conflictType === 'unknown_rest') {
          pushDriverConflict({
            type: 'unknown_rest',
            driverId: drv.id,
            ids: drv.trips.map((t) => t.id).slice(0, 1),
            time: chk.time,
            actualSec: null,
            limitSec: chk.limitSec,
            suggestion: chk.suggestion,
            message: chk.message,
            key: chk.key,
          });
        }
      };

      // 1. Continuous driving
      const contExceeded = maxCont > cfg.maxContinuousSec;
      const contWarn = !contExceeded && maxCont >= cfg.maxContinuousSec * 0.9;
      addCheck({
        key: 'cont|' + drv.id,
        rule: 'continuous_driving',
        conflictType: 'assumption_continuous',
        label: 'Continuous driving',
        driverId: drv.id,
        actualSec: maxCont,
        limitSec: cfg.maxContinuousSec,
        time: curContBreachTime ?? maxContTime,
        status: contExceeded ? 'exceeded' : contWarn ? 'warning' : 'ok',
        suggestion: contExceeded
          ? 'Insert a ' + formatMin(cfg.breakDurationSec) + ' break before ' + hm(curContBreachTime ?? maxContTime) + ' or split duty.'
          : contWarn ? 'Approaching limit (' + formatMin(cfg.maxContinuousSec - maxCont) + ' margin left).' : '',
        message: 'Continuous driving on ' + drv.id + ' at ' + hm(curContBreachTime ?? maxContTime) + ': ' + formatMin(maxCont) + ' / ' + formatMin(cfg.maxContinuousSec) + ' (+' + formatMin(maxCont - cfg.maxContinuousSec) + ', planning assumption).',
      });

      // 2. Working time (paid work)
      const workExceeded = drv.paidWorkSec > cfg.maxWorkingTimeSec;
      const workWarn = !workExceeded && drv.paidWorkSec >= cfg.maxWorkingTimeSec * 0.9;
      addCheck({
        key: 'work|' + drv.id,
        rule: 'working_time',
        conflictType: 'assumption_working',
        label: 'Paid working time',
        driverId: drv.id,
        actualSec: drv.paidWorkSec,
        limitSec: cfg.maxWorkingTimeSec,
        time: lastEnd,
        status: workExceeded ? 'exceeded' : workWarn ? 'warning' : 'ok',
        suggestion: workExceeded
          ? 'Reassign late trips (' + formatMin(drv.paidWorkSec - cfg.maxWorkingTimeSec) + ' over) to another driver.'
          : workWarn ? 'Approaching working-time limit (' + formatMin(cfg.maxWorkingTimeSec - drv.paidWorkSec) + ' margin).' : '',
        message: 'Paid working time on ' + drv.id + ' (ends ' + hm(lastEnd) + '): ' + formatMin(drv.paidWorkSec) + ' / ' + formatMin(cfg.maxWorkingTimeSec) + ' (+' + formatMin(drv.paidWorkSec - cfg.maxWorkingTimeSec) + ', planning assumption).',
      });

      // 3. Duty span (spread)
      const spanExceeded = drv.spanSec > cfg.maxDutySpanSec;
      const spanWarn = !spanExceeded && drv.spanSec >= cfg.maxDutySpanSec * 0.9;
      addCheck({
        key: 'span|' + drv.id,
        rule: 'duty_span',
        conflictType: 'assumption_span',
        label: 'Duty span',
        driverId: drv.id,
        actualSec: drv.spanSec,
        limitSec: cfg.maxDutySpanSec,
        time: firstStart + cfg.maxDutySpanSec,
        status: spanExceeded ? 'exceeded' : spanWarn ? 'warning' : 'ok',
        suggestion: spanExceeded
          ? 'Split duty after ' + hm(firstStart + cfg.maxDutySpanSec) + ' or reassign ' + formatMin(drv.spanSec - cfg.maxDutySpanSec) + ' of span.'
          : spanWarn ? 'Approaching duty span limit.' : '',
        message: 'Duty span on ' + drv.id + ' (' + hm(firstStart) + '–' + hm(lastEnd) + '): ' + formatMin(drv.spanSec) + ' / ' + formatMin(cfg.maxDutySpanSec) + ' (+' + formatMin(drv.spanSec - cfg.maxDutySpanSec) + ', planning assumption).',
      });

      // 4. Breaks check (when driving exceeds breakAfterSec)
      const needsBreak = drv.drivingSec > cfg.breakAfterSec;
      const hasEnoughBreak = !needsBreak || drv.breakSec >= cfg.breakDurationSec;
      addCheck({
        key: 'brk|' + drv.id,
        rule: 'breaks',
        conflictType: 'assumption_break',
        label: 'Break duration',
        driverId: drv.id,
        actualSec: drv.breakSec,
        limitSec: needsBreak ? cfg.breakDurationSec : 0,
        time: firstStart + cfg.breakAfterSec,
        status: hasEnoughBreak ? 'ok' : 'exceeded',
        suggestion: hasEnoughBreak ? '' : 'Add a break of at least ' + formatMin(cfg.breakDurationSec) + ' (currently ' + formatMin(drv.breakSec) + ').',
        message: 'Break check on ' + drv.id + ': ' + formatMin(drv.breakSec) + ' / ' + formatMin(cfg.breakDurationSec) + ' required after ' + formatMin(cfg.breakAfterSec) + ' driving (planning assumption).',
      });

      // 5. Rest check (requires prior-day duty end time; flagged unknown if missing)
      const hasPrior = cfg.priorDutyEndByDriver && Object.prototype.hasOwnProperty.call(cfg.priorDutyEndByDriver, drv.id);
      if (hasPrior && Number.isFinite(Number(cfg.priorDutyEndByDriver[drv.id]))) {
        const priorEnd = Number(cfg.priorDutyEndByDriver[drv.id]);
        const restSec = (firstStart + DAY) - priorEnd;
        const restOk = restSec >= cfg.minRestSec;
        addCheck({
          key: 'rest|' + drv.id,
          rule: 'rest',
          conflictType: 'assumption_rest',
          label: 'Rest before duty',
          driverId: drv.id,
          actualSec: restSec,
          limitSec: cfg.minRestSec,
          time: firstStart,
          status: restOk ? 'ok' : 'exceeded',
          suggestion: restOk ? '' : 'Rest before ' + hm(firstStart) + ' is ' + formatMin(cfg.minRestSec - restSec) + ' short; start later or assign another driver.',
          message: 'Rest before duty on ' + drv.id + ' at ' + hm(firstStart) + ': ' + formatMin(restSec) + ' / ' + formatMin(cfg.minRestSec) + ' (planning assumption).',
        });
      } else if (drv.trips.length > 0) {
        addCheck({
          key: 'rest_unk|' + drv.id,
          rule: 'rest',
          conflictType: 'unknown_rest',
          label: 'Rest before duty',
          driverId: drv.id,
          actualSec: null,
          limitSec: cfg.minRestSec,
          time: firstStart,
          status: 'unknown',
          suggestion: 'Previous-day duty end time is missing. Verify rest against prior roster manually.',
          message: 'Rest before duty on ' + drv.id + ' at ' + hm(firstStart) + ' is unknown (previous-day duty history not loaded).',
        });
      }

      drv.ruleChecks = ruleChecks;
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

    const hardConflicts = conflicts.filter((c) => !c.type.startsWith('unknown_') && !c.type.startsWith('assumption_'));
    const unknownTransfers = conflicts.filter((c) => c.type === 'unknown_transfer');
    const unknownRest = conflicts.filter((c) => c.type === 'unknown_rest');
    const assumptions = conflicts.filter((c) => c.type.startsWith('assumption_'));
    const coveredCount = seenTripOwner.size;
    const totalEligible = eligible.length;
    const activeDuties = duties.filter((d) => d.trips.length || d.breaks.length);
    const singleTripDutyCount = activeDuties.filter((d) => d.trips.length === 1).length;
    const totalDrivingSec = activeDuties.reduce((s, d) => s + d.drivingSec, 0);
    const totalPaidWorkSec = activeDuties.reduce((s, d) => s + d.paidWorkSec, 0);
    const totalWaitSec = activeDuties.reduce((s, d) => s + d.waitSec, 0);
    const totalBreakSec = activeDuties.reduce((s, d) => s + d.breakSec, 0);
    const totalVehicleDeadheadSec = activeDuties.reduce((s, d) => s + d.vehicleDeadheadSec, 0);
    const totalDriverTravelSec = activeDuties.reduce((s, d) => s + d.driverTravelSec, 0);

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
      unknownRest,
      assumptionNotices: assumptions,
      byDriver,
      byTrip,
      byId,
      stats: {
        driverCount: activeDuties.length,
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
        unknownRestCount: unknownRest.length,
        assumptionNoticeCount: assumptions.length,
        singleTripDutyCount,
        isNaiveOnePerTrip: activeDuties.length > 1 && singleTripDutyCount >= Math.ceil(activeDuties.length * 0.7),
        totalDrivingSec,
        totalPaidWorkSec,
        totalWaitSec,
        totalBreakSec,
        totalVehicleDeadheadSec,
        totalDriverTravelSec,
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

  /* ---------- feasible missing-blocks proposal (non-mutating review before apply) ---------- */
  function proposeMissingBlocks({ day, trips, mates, edit, days, scope, stops, routes, cfg = {}, allDates = false }) {
    if (!BC || !BC.generate || !BC.buildDay) {
      return { ok: false, error: 'BlocksCore is unavailable.' };
    }
    const bCfg = {
      minLayover: Math.max(0, cfg.minLayover ?? 300),
      deadheads: cfg.deadheads || {},
      allBlocks: cfg.allBlocks || [],
    };
    const effectiveScope = allDates ? null : scope;
    const beforeDay = BC.buildDay(day, trips, mates, edit, days, effectiveScope, stops, routes, bCfg, false);
    const res = BC.generate(trips, mates, edit, days, effectiveScope, stops, routes, {
      ...bCfg,
      mode: 'unassigned',
      prefix: cfg.prefix || 'B',
    });
    const afterDay = BC.buildDay(day, trips, mates, res.edit, days, effectiveScope, stops, routes, bCfg, false);
    const beforeUnblocked = beforeDay.stats.unassignedTrips;
    const afterUnblocked = afterDay.stats.unassignedTrips;
    const notes = [];
    let noOpReason = '';
    let affectedDatesCount = 1;
    if (allDates) {
      const dSet = new Set();
      for (const t of trips || []) {
        if (Object.prototype.hasOwnProperty.call(res.edit.blocks || {}, t.id)) {
          for (const d of days.get(t.service) || []) dSet.add(d);
        }
      }
      affectedDatesCount = dSet.size || 1;
      notes.push('All-date scope: affects ' + affectedDatesCount + ' active service date(s) across these trips so GTFS references stay intact without splitting.');
    }
    if (res.createdBlocks.length) {
      notes.push('Proposes ' + res.createdBlocks.length + ' new block ID(s): ' + res.createdBlocks.slice(0, 8).join(', ') + (res.createdBlocks.length > 8 ? '…' : '') + '.');
    }
    if (res.skippedFrequency.length) notes.push(res.skippedFrequency.length + ' frequency trip(s) preserved unchanged.');
    if (res.skippedProtected.length) notes.push(res.skippedProtected.length + ' multi-date referenced trip(s) protected (not split across dates).');
    if (res.changedCount === 0 && res.skippedProtected.length > 0 && !allDates) {
      noOpReason = 'protected_references';
      notes.push('No-op: all ' + res.skippedProtected.length + ' unblocked trip(s) are referenced by other GTFS files (e.g. transfers/stop_times) and cannot be split onto one date. Reference protection is preserved. Use "Propose on all dates (safe, preserves refs)" or "Propose planning-only blocks (date-local)" instead.');
    }
    if (afterDay.stats.unknownTransferCount > beforeDay.stats.unknownTransferCount) {
      notes.push('Added ' + (afterDay.stats.unknownTransferCount - beforeDay.stats.unknownTransferCount) + ' unknown transfer(s) — configure deadheads first if needed.');
    }
    if (afterDay.stats.conflictCount > beforeDay.stats.conflictCount) {
      notes.push('Detected ' + (afterDay.stats.conflictCount - beforeDay.stats.conflictCount) + ' new block conflict(s); proposal cannot be applied cleanly.');
    }
    if (afterDay.stats.vehicleCount > 0 && res.assignedCount > 0 && afterDay.stats.vehicleCount === res.assignedCount && beforeDay.stats.vehicleCount === 0) {
      notes.push('No reusable chains found under known transfers (missing deadheads?); proposal creates 1 block per trip and is NOT an optimized plan.');
    }
    return {
      ok: true,
      planningOnly: false,
      scopeMode: allDates ? 'all_dates' : 'scope',
      affectedDatesCount,
      noOpReason,
      day,
      edit: res.edit,
      createdBlocks: res.createdBlocks,
      assignedCount: res.assignedCount,
      changedCount: res.changedCount,
      skippedFrequency: res.skippedFrequency,
      skippedProtected: res.skippedProtected,
      before: {
        vehicleCount: beforeDay.stats.vehicleCount,
        assignedTrips: beforeDay.stats.assignedTrips,
        unassignedTrips: beforeUnblocked,
        conflictCount: beforeDay.stats.conflictCount,
        unknownTransferCount: beforeDay.stats.unknownTransferCount,
      },
      after: {
        vehicleCount: afterDay.stats.vehicleCount,
        assignedTrips: afterDay.stats.assignedTrips,
        unassignedTrips: afterUnblocked,
        conflictCount: afterDay.stats.conflictCount,
        unknownTransferCount: afterDay.stats.unknownTransferCount,
      },
      feasible: afterDay.stats.conflictCount <= beforeDay.stats.conflictCount && res.changedCount > 0,
      preservesOriginalIds: true,
      preservesOtherDates: !allDates,
      notes,
    };
  }

  /* ---------- date-local reversible planning-only block proposal (never writes GTFS or leaks dates) ---------- */
  function proposePlanningOnlyBlocks({ day, dayInfo, cfg = {} }) {
    if (!BC || !BC.transition) {
      return { ok: false, error: 'BlocksCore is unavailable.' };
    }
    const deadheads = cfg.deadheads || {};
    const minLayover = Math.max(0, cfg.minLayover ?? 300);
    const prefix = String(cfg.prefix || 'PB').trim() || 'PB';
    const baseVehicles = (dayInfo && dayInfo.vehicles) || [];
    const baseUnassigned = (dayInfo && dayInfo.unassigned) || [];
    const unblocked = baseUnassigned
      .filter((r) => !r.ghost && !r.mate && !r.frequency && Number.isFinite(r.start) && Number.isFinite(r.end) && r.end >= r.start)
      .sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
    if (!unblocked.length) {
      return {
        ok: true,
        planningOnly: true,
        scopeMode: 'planning_only',
        affectedDatesCount: 1,
        noOpReason: 'none_unblocked',
        day,
        planningBlocks: {},
        createdBlocks: [],
        assignedCount: 0,
        changedCount: 0,
        before: { vehicleCount: baseVehicles.length, assignedTrips: 0, unassignedTrips: 0, conflictCount: 0, unknownTransferCount: 0 },
        after: { vehicleCount: baseVehicles.length, assignedTrips: 0, unassignedTrips: 0, conflictCount: 0, unknownTransferCount: 0 },
        feasible: false,
        preservesOriginalIds: true,
        preservesOtherDates: true,
        notes: ['No unblocked eligible trips remain on this date.'],
      };
    }

    const used = new Set(baseVehicles.map((v) => v.block));
    // Track chains for existing blocks (read-only originals) + new planning-only blocks.
    const chains = new Map();
    for (const v of baseVehicles) {
      const sorted = [...(v.runs || [])].filter((r) => !r.mate).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      chains.set(v.block, sorted);
    }
    const pool = [...chains.keys()].sort(compareId);
    const planningBlocks = {};
    const createdBlocks = [];
    let assignedCount = 0;

    for (const r of unblocked) {
      let best = null;
      for (const bid of pool) {
        const list = chains.get(bid) || [];
        // Must not overlap any existing run and must have a valid known transition from predecessor and to successor.
        let ok = true, prev = null, next = null;
        for (const x of list) {
          if (r.start < x.end && x.start < r.end) { ok = false; break; }
          if (x.end <= r.start && (!prev || x.end > prev.end)) prev = x;
          if (r.end <= x.start && (!next || x.start < next.start)) next = x;
        }
        if (!ok) continue;
        let minGap = Infinity;
        if (prev) {
          const tr = BC.transition({ end: prev.end, lastStopId: prev.lastStopId }, { start: r.start, firstStopId: r.firstStopId }, deadheads, minLayover);
          if (tr.type !== 'ok') continue;
          if (tr.layover < minGap) minGap = tr.layover;
        }
        if (next) {
          const tr = BC.transition({ end: r.end, lastStopId: r.lastStopId }, { start: next.start, firstStopId: next.firstStopId }, deadheads, minLayover);
          if (tr.type !== 'ok') continue;
          if (tr.layover < minGap) minGap = tr.layover;
        }
        if (!best || minGap < best.score || (minGap === best.score && compareId(bid, best.bid) < 0)) {
          best = { bid, score: minGap };
        }
      }
      let chosen;
      if (best) chosen = best.bid;
      else {
        for (let n = 1; ; n++) {
          const cand = prefix + n;
          if (!used.has(cand)) { used.add(cand); chosen = cand; break; }
        }
        pool.push(chosen);
        pool.sort(compareId);
        chains.set(chosen, []);
        createdBlocks.push(chosen);
      }
      chains.get(chosen).push(r);
      planningBlocks[r.id] = chosen;
      assignedCount++;
    }

    const beforeStats = (dayInfo && dayInfo.stats) || {};
    const notes = [
      'Planning-only overlay for this single date: GTFS files, original block_id values, referenced trips, and ALL other dates remain 100% untouched.',
      'Reversible anytime via "Clear planning blocks" or Undo.',
      'Proposed ' + createdBlocks.length + ' planning block(s) for ' + assignedCount + ' trip(s) using known transfers only (never silently zero).',
    ];
    if (createdBlocks.length === assignedCount && baseVehicles.length === 0) {
      notes.push('No reusable chains found under known transfers (missing deadheads?); 1 planning block per trip is NOT an optimized plan.');
    }
    return {
      ok: true,
      planningOnly: true,
      scopeMode: 'planning_only',
      affectedDatesCount: 1,
      noOpReason: '',
      day,
      planningBlocks,
      createdBlocks,
      assignedCount,
      changedCount: assignedCount,
      skippedFrequency: baseUnassigned.filter((r) => r.frequency).map((r) => r.id),
      skippedProtected: [],
      before: {
        vehicleCount: baseVehicles.length,
        assignedTrips: beforeStats.assignedTrips ?? baseVehicles.reduce((s, v) => s + v.runs.filter((r) => !r.ghost && !r.mate).length, 0),
        unassignedTrips: baseUnassigned.filter((r) => !r.ghost && !r.mate).length,
        conflictCount: beforeStats.conflictCount ?? 0,
        unknownTransferCount: beforeStats.unknownTransferCount ?? 0,
      },
      after: {
        vehicleCount: pool.length,
        assignedTrips: (beforeStats.assignedTrips ?? 0) + assignedCount,
        unassignedTrips: baseUnassigned.filter((r) => !r.ghost && !r.mate).length - assignedCount,
        conflictCount: beforeStats.conflictCount ?? 0,
        unknownTransferCount: beforeStats.unknownTransferCount ?? 0,
      },
      feasible: assignedCount > 0,
      preservesOriginalIds: true,
      preservesOtherDates: true,
      notes,
    };
  }

  function overlayPlanningBlocks(dayInfo, planningBlocks) {
    if (!dayInfo || !planningBlocks || !Object.keys(planningBlocks).length) return dayInfo;
    const byBlock = new Map();
    for (const v of dayInfo.vehicles || []) {
      byBlock.set(v.block, { ...v, runs: (v.runs || []).map((r) => ({ ...r })) });
    }
    const stillUnassigned = [];
    for (const r of dayInfo.unassigned || []) {
      const pb = !r.ghost && !r.mate && Object.prototype.hasOwnProperty.call(planningBlocks, r.id) ? planningBlocks[r.id] : '';
      if (!pb) { stillUnassigned.push({ ...r }); continue; }
      if (!byBlock.has(pb)) {
        byBlock.set(pb, { block: pb, runs: [], links: [], hasConflict: false, hasUnknown: false, hasMate: false, hasOvernight: false, planningOnly: true });
      }
      byBlock.get(pb).runs.push({ ...r, block: pb, planningBlock: true });
    }
    const vehicles = [...byBlock.values()].sort((a, b) => compareId(a.block, b.block)).map((v) => ({
      ...v,
      runs: v.runs.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id)),
    }));
    const assignedTrips = vehicles.reduce((s, v) => s + v.runs.filter((r) => !r.ghost && !r.mate).length, 0);
    return {
      ...dayInfo,
      vehicles,
      unassigned: stillUnassigned,
      stats: {
        ...(dayInfo.stats || {}),
        vehicleCount: vehicles.length,
        assignedTrips,
        unassignedTrips: stillUnassigned.filter((r) => !r.ghost && !r.mate).length,
      },
      hasPlanningBlocks: true,
    };
  }

  return Object.freeze({
    DAY,
    PLANNING_PRESETS,
    DEFAULT_CONFIG,
    hm,
    compareId,
    normalizeConfig,
    mergeTransfers,
    planningAssumptions,
    validateDriverId,
    deadheadOf,
    driverTravelOf,
    proposeMissingBlocks,
    proposePlanningOnlyBlocks,
    overlayPlanningBlocks,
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
