/* DutiesUI: interactive Driver Duties & Crew Gantt tab inside Timetable Studio (P15.0 + P15.1).
   Reads vehicle blocks for the selected service date without mutating GTFS trips, block_id, or other dates.
   Supports isolated Undo/Redo, drag/drop, keyboard navigation & moves, and validated form controls. */
window.DutiesUI = (function () {
  'use strict';

  const DC = window.DutiesCore, DV = window.DutiesView;
  const getCO = () => window.CrewOptimizer || null;
  let drag = null;

  const minsText = (sec) => {
    const m = sec / 60;
    return Number.isInteger(m) ? String(m) : (Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'));
  };
  const parseMins = (text) => {
    const m = /^\s*(\d{1,4})(?::([0-5]\d))?\s*$/.exec(String(text || ''));
    if (!m) return null;
    const secs = (+m[1]) * 60 + (+(m[2] || 0));
    return secs <= 1200 * 60 ? secs : null;
  };
  const parseTime = (text) => {
    const m = /^\s*(\d{1,2}):([0-5]\d)(?::([0-5]\d))?\s*$/.exec(String(text || ''));
    if (!m) return null;
    const h = +m[1], mi = +m[2], se = +(m[3] || 0);
    if (h > 48) return null;
    return h * 3600 + mi * 60 + se;
  };
  const many = (n, one, more = one + 's') => n + ' ' + (n === 1 ? one : more);

  function mergedTransfers(M) {
    const u = M.dty || {};
    const manualDeadheads = (M.blk && M.blk.deadheads) ? M.blk.deadheads : {};
    const deadheadMatrix = (M.scn && M.scn.deadheadMatrix) ? M.scn.deadheadMatrix : null;
    const driverTravel = u.driverTravel || {};
    const base = DC.mergeTransfers({ manualDeadheads, deadheadMatrix, driverTravel });
    if (window.TransfersUI && M.trf) {
      const trf = window.TransfersUI.effectiveTransfers(M, base.deadheads);
      const deadheadSources = { ...base.deadheadSources, ...(trf.vehicleSources || {}) };
      const mergedDriver = { ...base.driverTravel, ...(trf.driverTravel || {}) };
      return {
        deadheads: trf.vehicleDeadheads,
        deadheadSources,
        driverTravel: mergedDriver,
        manualCount: base.manualCount,
        matrixCount: base.matrixCount,
        driverTravelCount: Object.keys(mergedDriver).length,
      };
    }
    return base;
  }

  function cfgFromUi(M) {
    const u = M.dty;
    const tr = mergedTransfers(M);
    return DC.normalizeConfig({
      preset: u.preset || 'standard',
      maxContinuousSec: u.maxContinuousMin * 60,
      maxWorkingTimeSec: u.maxWorkingTimeMin * 60,
      maxDutySpanSec: u.maxDutySpanMin * 60,
      breakDurationSec: u.breakDurationMin * 60,
      breakAfterSec: u.breakAfterMin * 60,
      minRestSec: u.minRestMin * 60,
      minHandoverSec: u.minHandoverMin * 60,
      breaksPaid: Boolean(u.breaksPaid),
      prefix: u.prefix,
      deadheads: tr.deadheads,
      deadheadSources: tr.deadheadSources,
      driverTravel: tr.driverTravel,
      allowVehicleChanges: u.allowVehicleChanges,
      includeUnblocked: u.includeUnblocked,
    });
  }

  function ensureState(M) {
    if (!M.dty) {
      M.dty = {
        preset: 'standard',
        maxContinuousMin: 270,
        maxWorkingTimeMin: 480,
        maxDutySpanMin: 600,
        breakDurationMin: 30,
        breakAfterMin: 180,
        minRestMin: 660,
        minHandoverMin: 5,
        breaksPaid: false,
        prefix: 'D',
        driverTravel: {},
        allowVehicleChanges: false,
        includeUnblocked: false,
        blockProposal: null,
        planningBlocks: null,
        dtFrom: '',
        dtTo: '',
        dtMin: '10',
        scale: null,
        selKind: '',
        selId: '',
        lastDay: null,
        lastLine: null,
        hist: null, // { list: [], now: 0 }
        msg: '',
        msgErr: false,
        newDriverName: '',
        addBreakDriver: '',
        addBreakStart: '10:00',
        addBreakMin: '30',
        addBreakStop: '',
        addBreakLabel: 'Break',
        editBreakStart: '',
        editBreakMin: '',
        editBreakStop: '',
        editBreakLabel: '',
        editBreakId: '',
        openHandovers: true,
        openChanges: false,
        openUnassigned: true,
        openConflicts: true,
        openBreakdown: true,
        openOptimizer: true,
        openOptAssumptions: false,
        optProposal: null,
        optSig: '',
        optLastApplied: null,
        optAppliedHistIdx: -1,
        optCurrency: 'EUR',
        optRate: '45',
        optRateEdited: false,
        optMinPaidHours: '0',
        optWaitPaid: true,
        optOtMin: '480',
        optOtMinEdited: false,
        optOtMult: '1.5',
        optFixedDuty: '0',
        optHandoverCost: '0',
        optObjective: 'cost_first',
        optAllowVc: false,
        optAllowOt: false,
        optPreserveManual: true,
      };
    }
    const u = M.dty;
    // Reset duty state cleanly when the selected service date or line changes so other dates never bleed in.
    if (u.lastDay !== M.day || u.lastLine !== M.line || !u.hist) {
      u.lastDay = M.day;
      u.lastLine = M.line;
      u.blockProposal = null;
      u.planningBlocks = null;
      u.optProposal = null;
      u.optSig = '';
      u.optLastApplied = null;
      u.optAppliedHistIdx = -1;
      const baseDayInfo = M.blkData && M.blkData.dayInfo
        ? M.blkData.dayInfo
        : { day: M.day, vehicles: [], unassigned: [] };
      const generated = M.blkData && M.blkData.dayInfo
        ? DC.generateDuties(baseDayInfo, cfgFromUi(M))
        : DC.emptyState(M.day);
      u.hist = { list: [generated], now: 0 };
      u.selKind = '';
      u.selId = '';
      u.msg = '';
      u.msgErr = false;
      u.editBreakId = '';
    }
    return u;
  }

  function effectiveDayInfo(M) {
    const u = ensureState(M);
    const raw = (M.blkData && M.blkData.dayInfo) ? M.blkData.dayInfo : { day: M.day, vehicles: [], unassigned: [] };
    if (u.planningBlocks && Object.keys(u.planningBlocks).length && DC.overlayPlanningBlocks) {
      return DC.overlayPlanningBlocks(raw, u.planningBlocks);
    }
    return raw;
  }

  function currentDutyState(M) {
    const u = ensureState(M);
    return u.hist.list[u.hist.now];
  }

  function pushDutyState(M, nextState, msg, isErr = false) {
    const u = ensureState(M);
    u.hist.list = u.hist.list.slice(0, u.hist.now + 1);
    u.hist.list.push(DC.cloneState(nextState));
    if (u.hist.list.length > 80) u.hist.list.shift();
    u.hist.now = u.hist.list.length - 1;
    u.msg = msg || '';
    u.msgErr = Boolean(isErr);
  }

  function stepHistory(M, by, show, focusKey) {
    const u = ensureState(M);
    const to = Math.max(0, Math.min(u.hist.list.length - 1, u.hist.now + by));
    if (to === u.hist.now) return;
    u.hist.now = to;
    u.msg = by < 0 ? 'Duty change undone.' : 'Duty change redone.';
    u.msgErr = false;
    u.editBreakId = '';
    show(focusKey || (by < 0 ? 'dty undo' : 'dty redo'));
  }

  function stopLabel(M, id) {
    if (!id) return '—';
    const s = M.feed.stops.find((x) => x.id === id);
    return s ? s.name + ' [' + id + ']' : id;
  }

  function stopDrag() {
    if (!drag) return;
    const ls = drag.listeners;
    drag = null;
    for (const [type, fn] of ls) window.removeEventListener(type, fn, type === 'keydown');
  }

  function compute(M) {
    const u = ensureState(M);
    const cfg = cfgFromUi(M);
    const dayInfo = effectiveDayInfo(M);
    const st = currentDutyState(M);
    const evalData = DC.evaluate(st, dayInfo, cfg);
    M.dutyEval = evalData;
    return evalData;
  }

  function calendarExceptionsSummary(M) {
    if (!M || !M.feed) return [];
    const ex = M.feed.exceptions || M.feed.calendarExceptions || [];
    if (!Array.isArray(ex) || !ex.length) return [];
    const lineServices = new Set((M.data && M.data.trips ? M.data.trips : []).map((t) => t.service));
    return ex.filter((item) => item && item.day === M.day && (!lineServices.size || lineServices.has(item.service)));
  }

  function panel(ctx) {
    const { M, h, btn, statusText, dateText, show, jumpToTimetable } = ctx;
    const u = ensureState(M);
    const cfg = cfgFromUi(M);
    const rawDayInfo = (M.blkData && M.blkData.dayInfo) ? M.blkData.dayInfo : { day: M.day, vehicles: [], unassigned: [] };
    const dayInfo = effectiveDayInfo(M);
    const evalData = compute(M);
    const st = evalData.stats;
    const state = currentDutyState(M);

    // Ensure selection still exists.
    if (u.selKind === 'trip' && !evalData.byId.has(u.selId)) { u.selKind = ''; u.selId = ''; }
    if (u.selKind === 'break' && !state.breaks.some((b) => b.id === u.selId)) { u.selKind = ''; u.selId = ''; }
    if (!u.selKind) {
      if (evalData.duties.length && evalData.duties[0].trips.length) {
        u.selKind = 'trip'; u.selId = evalData.duties[0].trips[0].id;
      } else if (evalData.unassigned.length) {
        u.selKind = 'trip'; u.selId = evalData.unassigned[0].trip.id;
      }
    }

    const doGenerate = () => {
      const next = DC.generateDuties(dayInfo, cfgFromUi(M));
      const post = DC.evaluate(next, dayInfo, cfgFromUi(M));
      const note = post.stats.conflictCount || post.stats.assumptionNoticeCount
        ? ' (' + post.stats.conflictCount + ' conflict(s), ' + post.stats.assumptionNoticeCount + ' rule notice(s)).'
        : ' (no conflicts or rule notices).';
      pushDutyState(M, next, 'Generated deterministic duties for ' + dateText(M.day) + note + ' GTFS and vehicle blocks are unchanged.');
      u.selKind = ''; u.selId = ''; u.editBreakId = '';
      statusText(u.msg);
      show('dty generate');
    };

    const doProposeBlocks = (allDates = false) => {
      if (!ctx.edit || !ctx.scope) return;
      const tr = mergedTransfers(M);
      const prop = DC.proposeMissingBlocks({
        day: M.day,
        trips: M.data.trips,
        mates: M.data.mates,
        edit: ctx.edit(),
        days: M.data.days,
        scope: ctx.scope(),
        stops: M.feed.stops,
        routes: M.feed.routes,
        allDates,
        cfg: {
          minLayover: (M.blk && M.blk.minLayover) || 300,
          deadheads: tr.deadheads,
          allBlocks: M.data.allBlocks || [],
          prefix: (M.blk && M.blk.prefix) || 'B',
        },
      });
      if (!prop.ok) {
        u.msg = prop.error; u.msgErr = true;
        statusText(u.msg);
        show('dty propose-blocks');
        return;
      }
      u.blockProposal = prop;
      u.msg = prop.noOpReason === 'protected_references'
        ? 'Single-date proposal was a no-op: all ' + prop.skippedProtected.length + ' unblocked trip(s) have protected GTFS references. Choose All-dates or Planning-only below.'
        : 'Prepared ' + (allDates ? 'all-date safe ' : '') + 'missing-blocks proposal: ' + prop.before.unassignedTrips + ' → ' + prop.after.unassignedTrips + ' unblocked trips. Review before applying.';
      u.msgErr = false;
      statusText(u.msg);
      show(prop.feasible ? 'dty apply-blocks' : 'dty propose-all-dates');
    };

    const doProposePlanningBlocks = () => {
      const tr = mergedTransfers(M);
      const prop = DC.proposePlanningOnlyBlocks({
        day: M.day,
        dayInfo: rawDayInfo,
        cfg: {
          minLayover: (M.blk && M.blk.minLayover) || 300,
          deadheads: tr.deadheads,
          prefix: 'PB',
        },
      });
      if (!prop.ok) {
        u.msg = prop.error; u.msgErr = true;
        statusText(u.msg);
        show('dty propose-planning');
        return;
      }
      u.blockProposal = prop;
      u.msg = 'Prepared date-local planning-only block proposal: ' + prop.before.unassignedTrips + ' → ' + prop.after.unassignedTrips + ' unblocked trips in ' + prop.after.vehicleCount + ' planning block(s). GTFS unchanged.';
      u.msgErr = false;
      statusText(u.msg);
      show('dty apply-blocks');
    };

    const doApplyBlocks = (alsoRebuild = false) => {
      const prop = u.blockProposal;
      if (!prop) return;
      u.blockProposal = null;
      if (prop.planningOnly) {
        u.planningBlocks = { ...prop.planningBlocks };
        const eff = effectiveDayInfo(M);
        const msgBase = 'Applied planning-only blocks for ' + dateText(M.day) + ' (' + prop.assignedCount + ' trip(s), ' + prop.createdBlocks.length + ' planning block(s)). GTFS and other dates untouched.';
        if (alsoRebuild) {
          const next = DC.generateDuties(eff, cfgFromUi(M));
          pushDutyState(M, next, msgBase + ' Duties rebuilt.');
          u.selKind = ''; u.selId = ''; u.editBreakId = '';
        } else {
          u.msg = msgBase; u.msgErr = false;
        }
        statusText(u.msg);
        show('dty clear-planning');
        return;
      }
      if (!ctx.change) return;
      u.planningBlocks = null;
      ctx.change(prop.edit, 'Applied proposed missing blocks (' + prop.assignedCount + ' trip(s)' + (prop.scopeMode === 'all_dates' ? ', all dates — refs preserved' : '') + '). Original block IDs and calendars preserved. Undo available.', 'dty generate');
      if (alsoRebuild && M.blkData && M.blkData.dayInfo) {
        const next = DC.generateDuties(effectiveDayInfo(M), cfgFromUi(M));
        pushDutyState(M, next, 'Applied proposed missing blocks and rebuilt duties for ' + dateText(M.day) + '.');
        u.selKind = ''; u.selId = ''; u.editBreakId = '';
        statusText(u.msg);
        show('dty generate');
      }
    };

    const doClearPlanningBlocks = () => {
      u.planningBlocks = null;
      const next = DC.generateDuties(rawDayInfo, cfgFromUi(M));
      pushDutyState(M, next, 'Cleared planning-only blocks for ' + dateText(M.day) + ' and reverted duties to GTFS blocks.');
      u.selKind = ''; u.selId = ''; u.editBreakId = '';
      statusText(u.msg);
      show('dty propose-planning');
    };

    const doDiscardProposal = () => {
      u.blockProposal = null;
      u.msg = 'Discarded missing-blocks proposal. No changes made.';
      u.msgErr = false;
      statusText(u.msg);
      show('dty propose-blocks');
    };

    const applyPreset = (presetId) => {
      const p = DC.PLANNING_PRESETS[presetId];
      if (!p) { u.preset = 'custom'; show('dty preset'); return; }
      u.preset = presetId;
      u.maxContinuousMin = Math.round(p.maxContinuousSec / 60);
      u.maxWorkingTimeMin = Math.round(p.maxWorkingTimeSec / 60);
      u.maxDutySpanMin = Math.round(p.maxDutySpanSec / 60);
      u.breakDurationMin = Math.round(p.breakDurationSec / 60);
      u.breakAfterMin = Math.round(p.breakAfterSec / 60);
      u.minRestMin = Math.round(p.minRestSec / 60);
      u.minHandoverMin = Math.round(p.minHandoverSec / 60);
      u.breaksPaid = Boolean(p.breaksPaid);
      u.msg = 'Applied preset "' + p.label + '". Rebuild duties to re-split shifts under the new assumptions.';
      u.msgErr = false;
      statusText(u.msg);
      show('dty preset');
    };

    const doAddDriver = () => {
      const res = DC.addDriver(state, u.newDriverName);
      if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(res.error); show('dty new-driver-id'); return; }
      u.newDriverName = '';
      pushDutyState(M, res.state, 'Added driver ' + res.driverId + '.');
      statusText(u.msg);
      show('dty add-driver');
    };

    const postEditSummary = (nextState, driverId) => {
      const ev = DC.evaluate(nextState, dayInfo, cfgFromUi(M));
      const drv = ev.duties.find((d) => d.id === driverId);
      if (!drv) return '';
      const flagged = (drv.ruleChecks || []).filter((c) => c.status === 'exceeded');
      if (!flagged.length) return '';
      return ' Warning on ' + driverId + ': ' + flagged.map((c) => c.label + ' ' + Math.round(c.actualSec / 60) + '/' + Math.round(c.limitSec / 60) + 'm').join(', ') + '.';
    };

    const doAssignTrip = (tripId, targetDriverId, focusKey) => {
      const res = DC.assignTrip(state, tripId, targetDriverId, dayInfo, cfg);
      if (!res.ok) {
        u.msg = res.error; u.msgErr = true;
        statusText(res.error);
        show(focusKey || ('dty trip ' + tripId));
        return;
      }
      u.selKind = 'trip'; u.selId = tripId;
      const warn = targetDriverId ? postEditSummary(res.state, targetDriverId) : '';
      pushDutyState(M, res.state, (targetDriverId ? 'Trip ' + tripId + ' assigned to ' + targetDriverId + '.' : 'Trip ' + tripId + ' moved to Unassigned.') + warn);
      statusText(u.msg);
      show(focusKey || ('dty trip ' + tripId));
    };

    const doAddBreak = () => {
      const driverId = u.addBreakDriver || (evalData.duties[0] ? evalData.duties[0].id : '');
      const stSec = parseTime(u.addBreakStart);
      const durSec = parseMins(u.addBreakMin);
      if (stSec === null) { u.msg = 'Write break start time as HH:MM (00:00 to 48:00).'; u.msgErr = true; statusText(u.msg); show('dty brk-start'); return; }
      if (!durSec || durSec < 60) { u.msg = 'Write break duration in minutes (1 to 720).'; u.msgErr = true; statusText(u.msg); show('dty brk-dur'); return; }
      const res = DC.addBreak(state, driverId, stSec, durSec, u.addBreakStop, u.addBreakLabel, dayInfo);
      if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(res.error); show('dty brk-add'); return; }
      u.selKind = 'break'; u.selId = res.breakId;
      pushDutyState(M, res.state, 'Added break ' + res.breakId + ' on ' + driverId + ' (' + DC.hm(stSec) + '–' + DC.hm(stSec + durSec) + ').' + postEditSummary(res.state, driverId));
      statusText(u.msg);
      show('dty break ' + res.breakId);
    };

    const doSaveBreak = (brk, targetDriverId) => {
      const stSec = parseTime(u.editBreakStart);
      const durSec = parseMins(u.editBreakMin);
      if (stSec === null) { u.msg = 'Write break start time as HH:MM (00:00 to 48:00).'; u.msgErr = true; statusText(u.msg); show('dty edit-brk-start'); return; }
      if (!durSec || durSec < 60) { u.msg = 'Write break duration in minutes (1 to 720).'; u.msgErr = true; statusText(u.msg); show('dty edit-brk-dur'); return; }
      const res = DC.moveBreak(state, brk.id, targetDriverId || brk.driverId, stSec, durSec, u.editBreakStop, u.editBreakLabel, dayInfo);
      if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(res.error); show('dty edit-brk-save'); return; }
      u.editBreakId = '';
      pushDutyState(M, res.state, 'Updated break ' + brk.id + ' on ' + (targetDriverId || brk.driverId) + '.');
      statusText(u.msg);
      show('dty break ' + brk.id);
    };

    const doRemoveBreak = (breakId) => {
      const res = DC.removeBreak(state, breakId);
      if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(res.error); show(); return; }
      u.selKind = ''; u.selId = ''; u.editBreakId = '';
      pushDutyState(M, res.state, 'Removed break ' + breakId + '.');
      statusText(u.msg);
      show('dty generate');
    };

    // Selected item inspector & accessible form controls
    const driverOptions = evalData.duties.map((d) => d.id);
    if (!u.addBreakDriver && driverOptions.length) u.addBreakDriver = driverOptions[0];

    const selectedPanel = () => {
      if (u.selKind === 'break') {
        const brk = state.breaks.find((b) => b.id === u.selId);
        if (!brk) return null;
        if (u.editBreakId !== brk.id) {
          u.editBreakId = brk.id;
          u.editBreakStart = DC.hm(brk.start);
          u.editBreakMin = minsText(brk.end - brk.start);
          u.editBreakStop = brk.stopId || '';
          u.editBreakLabel = brk.label || 'Break';
        }
        let targetDrv = brk.driverId;
        return h('section', { id: 'duties-one', class: 'dty-one', 'aria-labelledby': 'duties-one-title' },
          h('h4', { id: 'duties-one-title' }, 'Break ' + brk.id + ' · ' + brk.driverId + ' · ' + DC.hm(brk.start) + '–' + DC.hm(brk.end)),
          h('p', {}, (brk.auto ? 'Auto-inserted (planning assumption)' : 'Manual break') + (brk.stopId ? ' · Stop: ' + stopLabel(M, brk.stopId) : '')),
          h('div', { class: 'studio-row' },
            h('label', {}, 'Driver',
              h('select', { 'data-key': 'dty edit-brk-drv', onchange: (e) => { targetDrv = e.target.value; } },
                driverOptions.map((did) => h('option', { value: did, selected: did === brk.driverId }, did))
              )
            ),
            h('label', {}, 'Start (HH:MM)',
              h('input', { type: 'text', value: u.editBreakStart, 'data-key': 'dty edit-brk-start', oninput: (e) => { u.editBreakStart = e.target.value; } })
            ),
            h('label', {}, 'Duration (min)',
              h('input', { type: 'text', inputmode: 'numeric', value: u.editBreakMin, 'data-key': 'dty edit-brk-dur', oninput: (e) => { u.editBreakMin = e.target.value; } })
            ),
            h('label', {}, 'Label',
              h('input', { type: 'text', value: u.editBreakLabel, maxlength: '48', 'data-key': 'dty edit-brk-label', oninput: (e) => { u.editBreakLabel = e.target.value; } })
            )
          ),
          h('div', { class: 'pdf-actions' },
            btn('Save break', () => {
              const drvSel = ctx.find('dty edit-brk-drv');
              doSaveBreak(brk, drvSel ? drvSel.value : targetDrv);
            }, { class: 'primary', 'data-key': 'dty edit-brk-save' }),
            btn('−5 min', () => {
              const res = DC.moveBreak(state, brk.id, brk.driverId, Math.max(0, brk.start - 300), brk.end - brk.start, brk.stopId, brk.label, dayInfo);
              if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(res.error); show('dty edit-brk-prev'); return; }
              u.editBreakId = '';
              pushDutyState(M, res.state, 'Moved break ' + brk.id + ' 5 min earlier.');
              show('dty edit-brk-prev');
            }, { 'data-key': 'dty edit-brk-prev' }),
            btn('+5 min', () => {
              const res = DC.moveBreak(state, brk.id, brk.driverId, brk.start + 300, brk.end - brk.start, brk.stopId, brk.label, dayInfo);
              if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(res.error); show('dty edit-brk-next'); return; }
              u.editBreakId = '';
              pushDutyState(M, res.state, 'Moved break ' + brk.id + ' 5 min later.');
              show('dty edit-brk-next');
            }, { 'data-key': 'dty edit-brk-next' }),
            btn('Remove break', () => doRemoveBreak(brk.id), { 'data-key': 'dty edit-brk-del' })
          )
        );
      }

      if (u.selKind === 'trip') {
        const trip = evalData.byId.get(u.selId);
        if (!trip) return null;
        const owner = state.assignments[trip.id] || '';
        const tConflicts = evalData.byTrip.get(trip.id) || [];
        const allLanes = [...driverOptions, ''];
        const curIdx = allLanes.indexOf(owner);
        const moveLane = (delta, key) => {
          const idx = curIdx < 0 ? allLanes.length - 1 : curIdx;
          const nextIdx = Math.max(0, Math.min(allLanes.length - 1, idx + delta));
          if (nextIdx !== idx) doAssignTrip(trip.id, allLanes[nextIdx], key);
        };
        const unassignedItem = evalData.unassigned.find((x) => x.trip.id === trip.id);
        return h('section', { id: 'duties-one', class: 'dty-one', 'aria-labelledby': 'duties-one-title' },
          h('h4', { id: 'duties-one-title' }, 'Trip ' + trip.id + ' · ' + (trip.routeShort || trip.routeId) + ' · ' + DC.hm(trip.start) + '–' + DC.hm(trip.end)),
          h('p', {}, [
            'Vehicle: ' + (trip.block || 'None'),
            'Stops: ' + stopLabel(M, trip.firstStopId) + ' → ' + stopLabel(M, trip.lastStopId),
            'Service ' + trip.service,
            trip.rawEnd >= DC.DAY ? 'Overnight (ends ' + DC.hm(trip.rawEnd) + ')' : '',
            trip.frequency ? 'Frequency trip (excluded)' : '',
            unassignedItem ? 'Reason: ' + unassignedItem.text : '',
          ].filter(Boolean).join(' · ')),
          tConflicts.length > 0 && h('ul', { class: 'match-note', style: 'margin:6px 0;padding-left:18px' },
            tConflicts.slice(0, 6).map((c) => h('li', {}, c.message + (c.suggestion ? ' ' + c.suggestion : '')))
          ),
          h('div', { class: 'studio-row' },
            h('label', {}, 'Assign to driver',
              h('select', { 'data-key': 'dty assign-select', disabled: trip.frequency, onchange: (e) => {
                const val = e.target.value;
                if (val === '__NEW__') {
                  const res = DC.addDriver(state);
                  if (!res.ok) { u.msg = res.error; u.msgErr = true; show('dty assign-select'); return; }
                  const ass = DC.assignTrip(res.state, trip.id, res.driverId, dayInfo, cfg);
                  if (!ass.ok) { u.msg = ass.error; u.msgErr = true; show('dty assign-select'); return; }
                  u.selKind = 'trip'; u.selId = trip.id;
                  pushDutyState(M, ass.state, 'Created ' + res.driverId + ' and assigned trip ' + trip.id + '.');
                  show('dty assign-select');
                } else {
                  doAssignTrip(trip.id, val, 'dty assign-select');
                }
              } },
                h('option', { value: '', selected: !owner }, 'Unassigned'),
                driverOptions.map((did) => h('option', { value: did, selected: owner === did }, did)),
                h('option', { value: '__NEW__' }, '+ New driver')
              )
            )
          ),
          h('div', { class: 'pdf-actions' },
            btn('Move up a driver', () => moveLane(-1, 'dty move-up'), { 'data-key': 'dty move-up', disabled: trip.frequency || curIdx <= 0 }),
            btn('Move down a driver', () => moveLane(1, 'dty move-down'), { 'data-key': 'dty move-down', disabled: trip.frequency || !owner }),
            btn('Unassign', () => doAssignTrip(trip.id, '', 'dty unassign'), { 'data-key': 'dty unassign', disabled: trip.frequency || !owner }),
            !trip.mate && btn('Open in Timetable', () => jumpToTimetable(trip), { 'data-key': 'dty to-timetable' })
          )
        );
      }

      return h('section', { id: 'duties-one', class: 'dty-one' }, h('p', {}, 'Select a trip or break bar on the Gantt chart to inspect or move it.'));
    };

    const zoomTool = (sign, label, onclick) => btn(sign, onclick, { 'data-key': 'dty-zoom ' + label, 'aria-label': label, title: label });
    const zoomBy = (factor) => {
      if (!M.dutyDraw) return;
      const box = document.getElementById('duties-scroll');
      const midT = factor ? M.dutyDraw.timeAtX(box.scrollLeft + box.clientWidth / 2) : null;
      u.scale = factor ? Math.max(M.dutyDraw.fit, M.dutyDraw.scale * factor) : null;
      show();
      if (midT !== null && M.dutyDraw) {
        const next = document.getElementById('duties-scroll');
        if (next) next.scrollLeft = M.dutyDraw.x(midT) - next.clientWidth / 2;
      }
    };
    const pan = (by) => { const box = document.getElementById('duties-scroll'); if (box) box.scrollLeft += by * box.clientWidth * 0.7; };

    const exList = calendarExceptionsSummary(M);
    const hasOvernight = evalData.contextRuns.some((r) => r.ghost);
    const trInfo = mergedTransfers(M);
    const hasPlanningBlocks = Boolean(u.planningBlocks && Object.keys(u.planningBlocks).length);
    const unblockedCount = dayInfo.stats ? dayInfo.stats.unassignedTrips : (dayInfo.unassigned ? dayInfo.unassigned.length : 0);
    const rawUnblockedCount = rawDayInfo.stats ? rawDayInfo.stats.unassignedTrips : (rawDayInfo.unassigned ? rawDayInfo.unassigned.length : 0);
    const fmtMinTotal = (sec) => Math.round((sec || 0) / 60) + ' min';
    const lineStops = [...new Set((M.data && M.data.trips ? M.data.trips : []).flatMap((t) => t.stops || []))]
      .map((i) => M.feed.stops[i]).filter(Boolean).sort((a, b) => DC.compareId(a.id, b.id));
    if (!u.dtFrom && lineStops.length) u.dtFrom = lineStops[0].id;
    if (!u.dtTo && lineStops.length > 1) u.dtTo = lineStops[1].id;
    const doSetDriverTravel = () => {
      const secs = parseMins(u.dtMin);
      if (!u.dtFrom || !u.dtTo || u.dtFrom === u.dtTo) { u.msg = 'Choose two different stops for driver travel time.'; u.msgErr = true; show('dty dt-from'); return; }
      if (secs === null) { u.msg = 'Write driver travel time in minutes (0 to 1200).'; u.msgErr = true; show('dty dt-min'); return; }
      u.driverTravel = { ...(u.driverTravel || {}), [u.dtFrom + '\n' + u.dtTo]: secs };
      u.msg = 'Driver travel override set: ' + u.dtFrom + ' → ' + u.dtTo + ' = ' + minsText(secs) + ' min (distinct from vehicle deadhead).';
      u.msgErr = false;
      statusText(u.msg);
      show('dty dt-add');
    };
    const doRemoveDriverTravel = (key) => {
      const next = { ...(u.driverTravel || {}) };
      delete next[key];
      u.driverTravel = next;
      u.msg = 'Removed driver travel override ' + key.replace('\n', ' → ') + '.';
      u.msgErr = false;
      statusText(u.msg);
      show();
    };

  function laborCfgFromUi(M) {
    const CO = getCO();
    const u = ensureState(M);
    const cfg = cfgFromUi(M);
    if (!CO) return null;
    const rateNum = Number(String(u.optRate || '').replace(',', '.'));
    const hasCustomRate = u.optRateEdited && String(u.optRate || '').trim() !== '' && Number.isFinite(rateNum) && rateNum >= 0;
    const isDefault45 = (u.optCurrency || 'EUR') === 'EUR' && (!hasCustomRate || Math.abs(rateNum - 45) < 1e-9);
    const minPaidNum = Number(String(u.optMinPaidHours || '0').replace(',', '.'));
    const waitPaid = u.optWaitPaid !== false;
    const otMinVal = u.optOtMinEdited ? Number(String(u.optOtMin || '').replace(',', '.')) : Math.round(cfg.maxWorkingTimeSec / 60);
    const otMultVal = Number(String(u.optOtMult || '1.5').replace(',', '.'));
    const fixVal = Number(String(u.optFixedDuty || '0').replace(',', '.'));
    const hoVal = Number(String(u.optHandoverCost || '0').replace(',', '.'));
    return CO.normalizeLaborConfig({
      currency: u.optCurrency || 'EUR',
      hourlyRate: hasCustomRate ? rateNum : 45,
      minPaidHoursPerDuty: Number.isFinite(minPaidNum) ? minPaidNum : 0,
      waitPaid,
      isTestScenario: isDefault45,
      overtimeThresholdMin: Number.isFinite(otMinVal) ? otMinVal : Math.round(cfg.maxWorkingTimeSec / 60),
      overtimeMultiplier: Number.isFinite(otMultVal) ? otMultVal : 1.5,
      fixedDutyCost: Number.isFinite(fixVal) ? fixVal : 0,
      handoverCost: Number.isFinite(hoVal) ? hoVal : 0,
      allowVehicleChanges: Boolean(u.optAllowVc),
      allowOvertime: Boolean(u.optAllowOt),
      preserveManualBreaks: u.optPreserveManual !== false,
      objective: u.optObjective || 'cost_first',
    }, cfg);
  }

  function optSignature(M, cfg, lc) {
    const u = ensureState(M);
    const pbKeys = u.planningBlocks ? Object.keys(u.planningBlocks).sort().map((k) => k + '=' + u.planningBlocks[k]).join(',') : '';
    const dhKeys = Object.keys(cfg.deadheads || {}).sort().map((k) => k + ':' + cfg.deadheads[k]).join(',');
    const dtKeys = Object.keys(cfg.driverTravel || {}).sort().map((k) => k + ':' + cfg.driverTravel[k]).join(',');
    return [
      M.day,
      M.line,
      u.hist.now,
      cfg.maxContinuousSec,
      cfg.maxWorkingTimeSec,
      cfg.maxDutySpanSec,
      cfg.breakDurationSec,
      cfg.breakAfterSec,
      cfg.minRestSec,
      cfg.minHandoverSec,
      cfg.breaksPaid ? 1 : 0,
      cfg.includeUnblocked ? 1 : 0,
      pbKeys,
      dhKeys,
      dtKeys,
      lc ? [lc.currency, lc.hourlyRate, lc.minPaidHoursPerDuty, lc.waitPaid ? 1 : 0, lc.overtimeThresholdMin, lc.overtimeMultiplier, lc.fixedDutyCost, lc.handoverCost, lc.allowVehicleChanges ? 1 : 0, lc.allowOvertime ? 1 : 0, lc.preserveManualBreaks ? 1 : 0, lc.objective].join('|') : '',
    ].join('||');
  }

  function formatDelta(d, unit, betterWhen) {
    if (d === null || d === undefined || !Number.isFinite(d)) return '—';
    const sign = d > 0 ? '+' : '';
    const text = sign + (Number.isInteger(d) ? String(d) : d.toFixed(2)) + (unit && unit !== '%' ? ' ' + unit : unit === '%' ? ' pp' : '');
    if (Math.abs(d) < 1e-9) return { text: '0', cls: 'dty-opt-delta-flat' };
    const good = betterWhen === 'lower' ? d < 0 : betterWhen === 'higher' ? d > 0 : false;
    const bad = betterWhen === 'lower' ? d > 0 : betterWhen === 'higher' ? d < 0 : false;
    return { text, cls: good ? 'dty-opt-delta-good' : bad ? 'dty-opt-delta-bad' : 'dty-opt-delta-flat' };
  }

  function formatPct(p) {
    if (p === null || p === undefined || !Number.isFinite(p)) return '—';
    return (p > 0 ? '+' : '') + p.toFixed(1) + '%';
  }

  function formatVal(v, unit) {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    if (unit === 'EUR' || unit === 'PLN' || unit === 'USD' || unit === 'GBP' || unit === 'SEK' || unit === 'NOK' || unit === 'CHF') {
      return unit + ' ' + v.toFixed(2);
    }
    if (unit === 'h') return v.toFixed(2) + ' h';
    if (unit === 'min') return (Number.isInteger(v) ? String(v) : v.toFixed(1)) + ' min';
    if (unit === '%') return v + '%';
    return String(v);
  }

  function crewOptimizerSection(ctx, evalData, cfg, dayInfo, state) {
    const { M, h, btn, statusText, show } = ctx;
    const CO = getCO();
    if (!CO) return null;
    const u = ensureState(M);
    const lc = laborCfgFromUi(M);
    const curSig = optSignature(M, cfg, lc);
    if (u.optProposal && u.optSig && u.optSig !== curSig) {
      u.optProposal = null;
      u.optSig = '';
    }
    const baseCost = CO.computeLaborCost(evalData, lc, { ...cfg, allowVehicleChanges: lc.allowVehicleChanges });
    const baseAudit = CO.auditPlan(evalData);
    const baseArith = CO.verifyArithmetic(evalData, baseCost, { ...cfg, allowVehicleChanges: lc.allowVehicleChanges }, lc);
    const prop = u.optProposal;
    const canUndoApplied = u.optAppliedHistIdx === u.hist.now && u.hist.now > 0;

    const doRunOpt = () => {
      const latestCfg = cfgFromUi(M);
      const latestLc = laborCfgFromUi(M);
      const res = CO.optimizeDuties({
        dayInfo,
        baselineState: currentDutyState(M),
        dutyConfig: latestCfg,
        laborConfig: latestLc,
        options: {
          allowVehicleChanges: latestLc.allowVehicleChanges,
          allowOvertime: latestLc.allowOvertime,
          preserveManualBreaks: latestLc.preserveManualBreaks,
        },
      });
      u.optProposal = res;
      u.optSig = optSignature(M, latestCfg, latestLc);
      u.openOptimizer = true;
      u.msg = res.improved
        ? 'Crew Optimizer found a feasible proposal (' + res.strategy + ', ' + res.baselineEval.stats.driverCount + ' → ' + res.proposalEval.stats.driverCount + ' duties, ' + latestLc.currency + ' ' + res.comparison.costBefore.totalCost.toFixed(2) + ' → ' + res.comparison.costAfter.totalCost.toFixed(2) + '). Review before applying — nothing changed yet.'
        : 'Crew Optimizer kept the existing plan: no feasible improvement found under active rules and transfers.';
      u.msgErr = false;
      statusText(u.msg);
      show(res.feasibleToApply ? 'dty opt-apply' : 'dty opt-run');
    };

    const doApplyOpt = () => {
      if (!u.optProposal || !u.optProposal.feasibleToApply) return;
      const p = u.optProposal;
      const msg = 'Applied Crew Optimizer proposal (' + p.strategy + '): '
        + p.baselineEval.stats.driverCount + ' → ' + p.proposalEval.stats.driverCount + ' duties, '
        + p.comparison.laborConfig.currency + ' ' + p.comparison.costBefore.totalCost.toFixed(2) + ' → ' + p.comparison.costAfter.totalCost.toFixed(2)
        + '. Vehicle blocks and GTFS unchanged. Use Undo to revert.';
      u.optLastApplied = {
        strategy: p.strategy,
        comparison: p.comparison,
        notes: p.notes,
        durationMs: p.durationMs,
      };
      u.optProposal = null;
      u.optSig = '';
      u.selKind = '';
      u.selId = '';
      u.editBreakId = '';
      pushDutyState(M, p.proposalState, msg);
      u.optAppliedHistIdx = u.hist.now;
      statusText(msg);
      show('dty opt-undo');
    };

    const doDiscardOpt = () => {
      u.optProposal = null;
      u.optSig = '';
      u.msg = 'Discarded Crew Optimizer proposal. Existing plan kept unchanged.';
      u.msgErr = false;
      statusText(u.msg);
      show('dty opt-run');
    };

    const doUndoOpt = () => {
      if (!canUndoApplied) return;
      u.optLastApplied = null;
      u.optAppliedHistIdx = -1;
      stepHistory(M, -1, show, 'dty opt-run');
    };

    const optInput = (key, labelText, val, onChange, props = {}) =>
      h('label', {}, labelText,
        h('input', {
          type: 'text',
          inputmode: 'decimal',
          value: String(val),
          'data-key': key,
          oninput: (e) => { onChange(e.target.value); },
          onchange: () => { u.optProposal = null; u.optSig = ''; show(key); },
          ...props,
        })
      );

    const activeComp = prop ? prop.comparison : (u.optLastApplied && canUndoApplied ? u.optLastApplied.comparison : null);

    return h('section', { class: 'dty-opt', id: 'dty-optimizer', 'aria-labelledby': 'dty-opt-title' },
      h('h4', { id: 'dty-opt-title' }, 'Crew Optimizer (deterministic · preview before applying)'),
      h('div', { class: 'dty-opt-meta' },
        h('span', { class: 'dty-opt-chip' + (lc.isTestScenario ? ' test' : '') }, lc.rateLabel),
        h('span', { class: 'dty-opt-chip' }, 'Formula: separate from vehicle costs'),
        h('span', { class: 'dty-opt-chip ' + (baseArith.ok ? 'ok' : 'bad'), id: 'dty-opt-arith-badge' },
          baseArith.ok ? 'Arithmetic check: OK' : 'Arithmetic check: FAIL (' + baseArith.errors.length + ')'),
        h('span', { class: 'dty-opt-chip ' + (baseAudit.valid ? 'ok' : 'bad'), id: 'dty-opt-baseline-badge' },
          baseAudit.valid ? 'Baseline: valid under assumptions' : 'Baseline: flagged')
      ),
      !baseAudit.valid && h('div', { class: 'dty-opt-invalid', id: 'dty-opt-baseline-flags', role: 'note' },
        h('b', {}, 'Baseline flagged: '),
        baseAudit.reasons.join(' '),
        baseAudit.warnings.length > 0 ? ' ' + baseAudit.warnings.join(' ') : ''
      ),
      baseAudit.valid && baseAudit.hasUnknownRest && h('p', { class: 'update-hint', style: 'margin:4px 0' },
        'Note: ' + baseAudit.warnings.join(' ')
      ),
      h('div', { class: 'dty-opt-formula', id: 'dty-opt-formula' }, baseCost.formulaText),
      h('p', { class: 'dty-opt-sep' }, baseCost.separationNote),
      baseCost.staleAssumptions && baseCost.staleAssumptions.length > 0 && h('div', { class: 'dty-opt-note', id: 'dty-opt-assumptions-notes', role: 'note' },
        baseCost.staleAssumptions.map((w) => h('div', {}, 'Assumption note: ' + w))
      ),
      h('details', { style: 'margin:8px 0', open: Boolean(u.openOptAssumptions), ontoggle: (e) => { u.openOptAssumptions = e.target.open; } },
        h('summary', { 'data-key': 'dty opt-assumptions-summary' }, 'Editable labor cost & optimizer assumptions (simulation)'),
        h('div', { class: 'studio-row' },
          h('label', {}, 'Currency',
            h('select', { 'data-key': 'dty opt-currency', onchange: (e) => { u.optCurrency = e.target.value; u.optProposal = null; u.optSig = ''; show('dty opt-currency'); } },
              CO.ALLOWED_CURRENCIES.map((cur) => h('option', { value: cur, selected: u.optCurrency === cur }, cur))
            )
          ),
          optInput('dty opt-rate', 'Rate / paid hour', u.optRate, (v) => { u.optRate = v; u.optRateEdited = true; }),
          optInput('dty opt-min-paid', 'Min paid hours / duty', u.optMinPaidHours, (v) => { u.optMinPaidHours = v; }),
          optInput('dty opt-fixed-duty', 'Fixed cost / duty', u.optFixedDuty, (v) => { u.optFixedDuty = v; }),
          optInput('dty opt-ot-min', 'Overtime after (min/duty)', u.optOtMinEdited ? u.optOtMin : String(Math.round(cfg.maxWorkingTimeSec / 60)), (v) => { u.optOtMin = v; u.optOtMinEdited = true; }),
          optInput('dty opt-ot-mult', 'Overtime multiplier (total ×)', u.optOtMult, (v) => { u.optOtMult = v; }),
          optInput('dty opt-ho-cost', 'Cost / handover', u.optHandoverCost, (v) => { u.optHandoverCost = v; }),
          h('label', {}, 'Priority objective',
            h('select', { 'data-key': 'dty opt-objective', onchange: (e) => { u.optObjective = e.target.value; u.optProposal = null; u.optSig = ''; show('dty opt-objective'); } },
              Object.values(CO.OBJECTIVES).map((o) => h('option', { value: o.id, selected: u.optObjective === o.id }, o.label))
            )
          )
        ),
        h('div', { class: 'dty-opt-checks' },
          h('label', { class: 'pdf-check' },
            h('input', { type: 'checkbox', checked: u.optWaitPaid !== false, 'data-key': 'dty opt-wait-paid', onchange: (e) => { u.optWaitPaid = e.target.checked; u.optProposal = null; u.optSig = ''; show('dty opt-wait-paid'); } }),
            'Count waiting / layover as paid time in labor cost (simulation)'
          ),
          h('label', { class: 'pdf-check' },
            h('input', { type: 'checkbox', checked: u.optAllowVc, 'data-key': 'dty opt-allow-vc', onchange: (e) => { u.optAllowVc = e.target.checked; u.optProposal = null; u.optSig = ''; show('dty opt-allow-vc'); } }),
            'Allow cross-block vehicle changes (known driver travel / transfers only)'
          ),
          h('label', { class: 'pdf-check' },
            h('input', { type: 'checkbox', checked: u.optAllowOt, 'data-key': 'dty opt-allow-ot', onchange: (e) => { u.optAllowOt = e.target.checked; u.optProposal = null; u.optSig = ''; show('dty opt-allow-ot'); } }),
            'Allow overtime above max working time (priced at overtime multiplier)'
          ),
          h('label', { class: 'pdf-check' },
            h('input', { type: 'checkbox', checked: u.optPreserveManual, 'data-key': 'dty opt-preserve-manual', onchange: (e) => { u.optPreserveManual = e.target.checked; u.optProposal = null; u.optSig = ''; show('dty opt-preserve-manual'); } }),
            'Preserve manual breaks'
          )
        )
      ),
      h('div', { class: 'pdf-actions' },
        btn('Run Crew Optimizer (preview)', doRunOpt, { 'data-key': 'dty opt-run', class: 'primary', disabled: !evalData.stats.eligibleTrips }),
        prop && btn('Apply proposal', doApplyOpt, { 'data-key': 'dty opt-apply', class: 'primary', disabled: !prop.feasibleToApply }),
        prop && btn('Discard proposal', doDiscardOpt, { 'data-key': 'dty opt-discard' }),
        canUndoApplied && btn('Undo applied optimization', doUndoOpt, { 'data-key': 'dty opt-undo' })
      ),
      !prop && !canUndoApplied && h('p', { class: 'update-hint', style: 'margin:6px 0 0' },
        'Baseline modeled labor cost (simulation): ', h('b', { id: 'dty-opt-base-cost' }, lc.currency + ' ' + baseCost.totalCost.toFixed(2)),
        ' (driving ' + lc.currency + ' ' + baseCost.drivingCost.toFixed(2)
        + ', veh DH ' + lc.currency + ' ' + baseCost.vehicleDeadheadCost.toFixed(2)
        + ', drv travel ' + lc.currency + ' ' + baseCost.driverTravelCost.toFixed(2)
        + ', wait ' + lc.currency + ' ' + baseCost.paidWaitCost.toFixed(2) + (lc.waitPaid ? '' : ' [unpaid]')
        + (baseCost.paidBreakCost > 0 ? ', paid breaks ' + lc.currency + ' ' + baseCost.paidBreakCost.toFixed(2) : '')
        + (baseCost.guaranteeTopUpCost > 0 ? ', guarantee top-up ' + lc.currency + ' ' + baseCost.guaranteeTopUpCost.toFixed(2) : '')
        + ', OT prem ' + lc.currency + ' ' + baseCost.overtimePremium.toFixed(2)
        + (baseCost.fixedDutyCost > 0 ? ', fixed ' + lc.currency + ' ' + baseCost.fixedDutyCost.toFixed(2) : '')
        + (baseCost.handoverCost > 0 ? ', handovers ' + lc.currency + ' ' + baseCost.handoverCost.toFixed(2) : '')
        + '). Click Run Crew Optimizer to preview a proposal; nothing is applied automatically.'
      ),
      activeComp && h('div', { id: 'dty-opt-comparison', style: 'margin-top:8px' },
        h('div', { class: 'dty-opt-kind ' + activeComp.improvementKind, id: 'dty-opt-kind', role: 'status' },
          activeComp.improvementLabel
        ),
        h('p', { style: 'margin:4px 0', id: 'dty-opt-status' },
          prop
            ? h('b', {}, prop.improved
              ? 'Proposal ready (' + prop.strategy + ', ' + prop.durationMs + ' ms) — review before applying.'
              : 'No cheaper feasible improvement found (' + prop.durationMs + ' ms) — existing plan kept.')
            : h('b', {}, 'Applied optimization (' + u.optLastApplied.strategy + ', ' + u.optLastApplied.durationMs + ' ms) — Gantt refreshed. Undo available.')
        ),
        h('div', { class: 'pdf-scroll' },
          h('table', { class: 'dty-table', id: 'dty-opt-table' },
            h('thead', {}, h('tr', {},
              h('th', { scope: 'col' }, 'Metric'),
              h('th', { scope: 'col' }, 'Baseline'),
              h('th', { scope: 'col' }, prop ? (prop.improved ? 'Proposal' : 'Kept plan') : 'Applied'),
              h('th', { scope: 'col' }, 'Change'),
              h('th', { scope: 'col' }, 'Change %')
            )),
            h('tbody', {}, activeComp.rows.map((r) => {
              const dFmt = formatDelta(r.delta, r.unit === lc.currency ? lc.currency : r.unit === 'trips' || r.unit === 'duties' || r.unit === 'breaks' || r.unit === 'handovers' || r.unit === 'swaps' || r.unit === 'conflicts' || r.unit === 'unknown' || r.unit === 'warnings' ? '' : r.unit, r.betterWhen);
              return h('tr', { 'data-metric': r.key },
                h('td', {}, r.label),
                h('td', {}, formatVal(r.before, r.unit)),
                h('td', {}, formatVal(r.after, r.unit)),
                h('td', { class: typeof dFmt === 'object' ? dFmt.cls : '' }, typeof dFmt === 'object' ? dFmt.text : dFmt),
                h('td', { class: typeof dFmt === 'object' ? dFmt.cls : '' }, formatPct(r.deltaPct))
              );
            }))
          )
        ),
        h('p', { class: 'update-hint', style: 'margin:4px 0', id: 'dty-opt-cost-breakdown' },
          'Component breakdown (no double counting) — Baseline: base worked ' + lc.currency + ' ' + activeComp.costBefore.basePaidCost.toFixed(2)
          + ' [drv ' + activeComp.costBefore.drivingCost.toFixed(2)
          + ' + vDH ' + activeComp.costBefore.vehicleDeadheadCost.toFixed(2)
          + ' + dTr ' + activeComp.costBefore.driverTravelCost.toFixed(2)
          + ' + wait ' + activeComp.costBefore.paidWaitCost.toFixed(2)
          + (activeComp.costBefore.paidBreakCost > 0 ? ' + brk ' + activeComp.costBefore.paidBreakCost.toFixed(2) : '')
          + '] + guarantee ' + lc.currency + ' ' + activeComp.costBefore.guaranteeTopUpCost.toFixed(2)
          + ' + OT prem ' + lc.currency + ' ' + activeComp.costBefore.overtimePremium.toFixed(2)
          + ' + fixed ' + lc.currency + ' ' + activeComp.costBefore.fixedDutyCost.toFixed(2)
          + ' + handovers ' + lc.currency + ' ' + activeComp.costBefore.handoverCost.toFixed(2)
          + ' = ' + lc.currency + ' ' + activeComp.costBefore.totalCost.toFixed(2)
          + ' | ' + (prop && prop.improved ? 'Proposal' : prop ? 'Kept' : 'Applied') + ': base worked ' + lc.currency + ' ' + activeComp.costAfter.basePaidCost.toFixed(2)
          + ' [drv ' + activeComp.costAfter.drivingCost.toFixed(2)
          + ' + vDH ' + activeComp.costAfter.vehicleDeadheadCost.toFixed(2)
          + ' + dTr ' + activeComp.costAfter.driverTravelCost.toFixed(2)
          + ' + wait ' + activeComp.costAfter.paidWaitCost.toFixed(2)
          + (activeComp.costAfter.paidBreakCost > 0 ? ' + brk ' + activeComp.costAfter.paidBreakCost.toFixed(2) : '')
          + '] + guarantee ' + lc.currency + ' ' + activeComp.costAfter.guaranteeTopUpCost.toFixed(2)
          + ' + OT prem ' + lc.currency + ' ' + activeComp.costAfter.overtimePremium.toFixed(2)
          + ' + fixed ' + lc.currency + ' ' + activeComp.costAfter.fixedDutyCost.toFixed(2)
          + ' + handovers ' + lc.currency + ' ' + activeComp.costAfter.handoverCost.toFixed(2)
          + ' = ' + lc.currency + ' ' + activeComp.costAfter.totalCost.toFixed(2)
          + ' | Independent arithmetic: ' + (activeComp.arithmeticOk ? 'PASS' : 'FAIL') + '.'
        ),
        (prop ? prop.notes : u.optLastApplied.notes).length > 0 && h('ul', { style: 'margin:4px 0 0;padding-left:18px;font-size:12px' },
          (prop ? prop.notes : u.optLastApplied.notes).map((n) => h('li', {}, n))
        )
      )
    );
  }

  return [
      h('h3', {}, 'Driver Duties & Crew Gantt'),
      h('div', { class: 'dty-banner', role: 'note' },
        h('b', {}, 'Planning assumptions only — not a legal compliance check: '),
        'Duties are built deterministically for ', h('b', {}, dateText(M.day)),
        ' only. GTFS files, original vehicle blocks (', h('code', {}, 'block_id'), '), calendars, and all other dates are preserved unchanged. ',
        'No named Finnish or EU statutory presets are claimed. ',
        h('ul', { class: 'dty-assumptions' },
          evalData.assumptionsList.slice(0, 7).map((a) => h('li', {}, a.label.replace(' (planning assumption)', '') + ': ' + a.value))
        )
      ),
      h('p', { class: 'update-hint', id: 'dty-transfer-info' },
        'Transfers: ' + trInfo.manualCount + ' manual override(s), ' + trInfo.matrixCount + ' P14.2 directed matrix entry/entries, ' + trInfo.driverTravelCount + ' separate driver-travel entry/entries. ',
        'Missing different-stop transfers are flagged unknown (never silently zero). Opt-in privacy preserved; no external calls made.'
      ),
      h('div', { class: 'update-counts dty-stats', role: 'region', 'aria-label': 'Driver duties summary' },
        h('div', { class: 'ok' }, h('b', { id: 'dty-stat-drivers' }, String(st.driverCount)), h('span', {}, 'Active drivers')),
        h('div', { class: st.coveragePct === 100 ? 'ok' : 'unk' }, h('b', { id: 'dty-stat-coverage' }, st.coveredTrips + '/' + st.eligibleTrips + ' (' + st.coveragePct + '%)'), h('span', {}, 'Trip coverage')),
        h('div', { class: st.unassignedTrips ? 'unk' : 'ok' }, h('b', { id: 'dty-stat-unassigned' }, String(st.unassignedTrips)), h('span', {}, 'Unassigned')),
        h('div', {}, h('b', { id: 'dty-stat-breaks' }, String(st.breakCount)), h('span', {}, 'Breaks')),
        h('div', {}, h('b', { id: 'dty-stat-handovers' }, String(st.handoverCount)), h('span', {}, 'Handovers')),
        h('div', { class: st.conflictCount ? 'bad' : 'ok' }, h('b', { id: 'dty-stat-conflicts' }, String(st.conflictCount)), h('span', {}, 'Conflicts')),
        h('div', { class: st.unknownTransferCount ? 'unk' : 'ok' }, h('b', { id: 'dty-stat-unknown' }, String(st.unknownTransferCount)), h('span', {}, 'Unknown transfers')),
        h('div', { class: st.assumptionNoticeCount ? 'unk' : 'ok' }, h('b', { id: 'dty-stat-rules' }, String(st.assumptionNoticeCount)), h('span', {}, 'Rule warnings'))
      ),
      h('ul', { class: 'dty-breakdown', 'aria-label': 'Duty time breakdown totals' },
        h('li', {}, h('b', {}, 'Driving: '), fmtMinTotal(st.totalDrivingSec)),
        h('li', {}, h('b', {}, 'Paid work: '), fmtMinTotal(st.totalPaidWorkSec)),
        h('li', {}, h('b', {}, 'Waits/layover: '), fmtMinTotal(st.totalWaitSec)),
        h('li', {}, h('b', {}, 'Breaks: '), fmtMinTotal(st.totalBreakSec) + (cfg.breaksPaid ? ' (paid)' : ' (unpaid)')),
        h('li', {}, h('b', {}, 'Vehicle deadhead: '), fmtMinTotal(st.totalVehicleDeadheadSec)),
        h('li', {}, h('b', {}, 'Driver travel: '), fmtMinTotal(st.totalDriverTravelSec))
      ),
      st.isNaiveOnePerTrip && h('div', { class: 'dty-warn-box', role: 'note', id: 'dty-naive-warning' },
        h('b', {}, 'Not an optimized plan: '),
        st.singleTripDutyCount + ' of ' + st.driverCount + ' active duties contain only 1 trip. ',
        unblockedCount > 0 ? 'Propose missing vehicle blocks below before regenerating duties.' : 'Review transfer times or enable cross-block chaining where appropriate.'
      ),
      (unblockedCount > 0 || rawUnblockedCount > 0 || u.blockProposal || hasPlanningBlocks || (ctx.canUndoBlock && ctx.canUndoBlock())) && h('section', { class: 'dty-proposal', id: 'dty-block-proposal', 'aria-labelledby': 'dty-proposal-title' },
        h('h4', { id: 'dty-proposal-title' }, hasPlanningBlocks
          ? 'Planning-only blocks active on ' + dateText(M.day) + ' (' + Object.keys(u.planningBlocks).length + ' trip(s) — NOT saved to GTFS)'
          : 'Missing vehicle blocks (' + rawUnblockedCount + ' unblocked trip(s) on ' + dateText(M.day) + ')'),
        hasPlanningBlocks && !u.blockProposal
          ? [
            h('p', {}, 'Date-local reversible planning overlay is active for ' + dateText(M.day) + '. Original GTFS block_id values, referenced trips, and all other dates are untouched.'),
            h('div', { class: 'pdf-actions' },
              btn('Clear planning blocks', doClearPlanningBlocks, { 'data-key': 'dty clear-planning' }),
              btn('Propose on all dates (safe, preserves refs)', () => doProposeBlocks(true), { 'data-key': 'dty propose-all-dates' })
            ),
          ]
          : !u.blockProposal
            ? [
              h('p', {}, 'Propose feasible missing vehicle blocks using the existing deterministic solver. Original block IDs and GTFS references are preserved. Review before applying.'),
              h('div', { class: 'pdf-actions' },
                rawUnblockedCount > 0 && btn('Propose missing blocks (current scope)', () => doProposeBlocks(false), { 'data-key': 'dty propose-blocks' }),
                rawUnblockedCount > 0 && btn('Propose on all dates (safe, preserves refs)', () => doProposeBlocks(true), { 'data-key': 'dty propose-all-dates' }),
                rawUnblockedCount > 0 && btn('Propose planning-only blocks (date-local)', doProposePlanningBlocks, { 'data-key': 'dty propose-planning' }),
                ctx.canUndoBlock && ctx.canUndoBlock() && btn('Undo block edit', () => {
                  ctx.undoBlock();
                  const next = DC.generateDuties(effectiveDayInfo(M), cfgFromUi(M));
                  pushDutyState(M, next, 'Block edit undone and duties refreshed for ' + dateText(M.day) + '.');
                  u.selKind = ''; u.selId = ''; u.editBreakId = '';
                  statusText(u.msg);
                  show('dty generate');
                }, { 'data-key': 'dty undo-block' })
              ),
            ]
            : [
              h('p', {}, h('b', {}, u.blockProposal.planningOnly ? 'Mode: Date-local planning-only overlay (never written to GTFS)' : u.blockProposal.scopeMode === 'all_dates' ? 'Mode: All-date safe GTFS proposal (preserves refs, affects ' + u.blockProposal.affectedDatesCount + ' date(s))' : 'Mode: Current scope GTFS proposal')),
              h('table', { class: 'dty-table', id: 'dty-proposal-table' },
                h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Metric'), h('th', { scope: 'col' }, 'Before'), h('th', { scope: 'col' }, 'After proposal'))),
                h('tbody', {},
                  h('tr', {}, h('td', {}, 'Unblocked trips'), h('td', {}, String(u.blockProposal.before.unassignedTrips)), h('td', {}, String(u.blockProposal.after.unassignedTrips))),
                  h('tr', {}, h('td', {}, 'Vehicle blocks'), h('td', {}, String(u.blockProposal.before.vehicleCount)), h('td', {}, String(u.blockProposal.after.vehicleCount))),
                  h('tr', {}, h('td', {}, 'Unknown transfers'), h('td', {}, String(u.blockProposal.before.unknownTransferCount)), h('td', {}, String(u.blockProposal.after.unknownTransferCount))),
                  h('tr', {}, h('td', {}, 'Conflicts'), h('td', {}, String(u.blockProposal.before.conflictCount)), h('td', {}, String(u.blockProposal.after.conflictCount)))
                )
              ),
              u.blockProposal.notes.length > 0 && h('ul', { style: 'margin:6px 0;padding-left:18px' }, u.blockProposal.notes.map((n) => h('li', {}, n))),
              h('div', { class: 'pdf-actions' },
                btn(u.blockProposal.planningOnly ? 'Apply planning-only blocks' : 'Apply proposed blocks', () => doApplyBlocks(false), { 'data-key': 'dty apply-blocks', class: 'primary', disabled: !u.blockProposal.feasible }),
                btn('Apply & rebuild duties', () => doApplyBlocks(true), { 'data-key': 'dty apply-rebuild', disabled: !u.blockProposal.feasible }),
                !u.blockProposal.feasible && u.blockProposal.noOpReason === 'protected_references' && btn('Propose on all dates (safe, preserves refs)', () => doProposeBlocks(true), { 'data-key': 'dty propose-all-dates' }),
                !u.blockProposal.feasible && u.blockProposal.noOpReason === 'protected_references' && btn('Propose planning-only blocks (date-local)', doProposePlanningBlocks, { 'data-key': 'dty propose-planning' }),
                btn('Discard proposal', doDiscardProposal, { 'data-key': 'dty discard-blocks' })
              ),
            ]
      ),
      (exList.length > 0 || hasOvernight) && h('p', { class: 'update-hint' },
        exList.length > 0 ? 'Calendar exceptions on ' + dateText(M.day) + ': ' + exList.length + ' service exception(s) applied from feed.' : '',
        exList.length > 0 && hasOvernight ? ' · ' : '',
        hasOvernight ? 'Includes overnight continuation(s) from the previous service day as read-only context.' : ''
      ),
      u.msg && h('div', { id: 'dty-msg', class: 'dty-status-msg' + (u.msgErr ? ' err' : ''), role: u.msgErr ? 'alert' : 'status' }, u.msg),
      h('div', { class: 'pdf-actions' },
        btn('Undo duty edit', () => stepHistory(M, -1, show, 'dty undo'), { 'data-key': 'dty undo', disabled: !u.hist.now, 'aria-keyshortcuts': 'Control+Z' }),
        btn('Redo duty edit', () => stepHistory(M, 1, show, 'dty redo'), { 'data-key': 'dty redo', disabled: u.hist.now >= u.hist.list.length - 1, 'aria-keyshortcuts': 'Control+Y' }),
        btn('Rebuild duties from blocks', doGenerate, { 'data-key': 'dty generate', class: 'primary' })
      ),
      crewOptimizerSection(ctx, evalData, cfg, dayInfo, state),
      h('details', { class: 'dty-controls' },
        h('summary', { 'data-key': 'dty cfg-summary' }, 'Planning assumption rules (editable, not legal compliance)'),
        h('div', { class: 'studio-row' },
          h('label', {}, 'Preset (generic planning assumption)',
            h('select', { 'data-key': 'dty preset', value: u.preset || 'standard', onchange: (e) => applyPreset(e.target.value) },
              Object.values(DC.PLANNING_PRESETS).map((p) => h('option', { value: p.id, selected: u.preset === p.id }, p.label)),
              h('option', { value: 'custom', selected: u.preset === 'custom' }, 'Custom')
            )
          )
        ),
        h('div', { class: 'studio-row' },
          h('label', {}, 'Max continuous driving (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.maxContinuousMin), 'data-key': 'dty max-cont', onchange: (e) => { const s = parseMins(e.target.value); if (s && s >= 30 * 60) { u.preset = 'custom'; u.maxContinuousMin = Math.round(s / 60); show('dty max-cont'); } } })),
          h('label', {}, 'Max working time (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.maxWorkingTimeMin), 'data-key': 'dty max-work', onchange: (e) => { const s = parseMins(e.target.value); if (s && s >= 60 * 60) { u.preset = 'custom'; u.maxWorkingTimeMin = Math.round(s / 60); show('dty max-work'); } } })),
          h('label', {}, 'Max span (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.maxDutySpanMin), 'data-key': 'dty max-span', onchange: (e) => { const s = parseMins(e.target.value); if (s && s >= 60 * 60) { u.preset = 'custom'; u.maxDutySpanMin = Math.round(s / 60); show('dty max-span'); } } })),
          h('label', {}, 'Break duration (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.breakDurationMin), 'data-key': 'dty brk-def', onchange: (e) => { const s = parseMins(e.target.value); if (s && s >= 5 * 60) { u.preset = 'custom'; u.breakDurationMin = Math.round(s / 60); show('dty brk-def'); } } })),
          h('label', {}, 'Auto-break after (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.breakAfterMin), 'data-key': 'dty brk-after', onchange: (e) => { const s = parseMins(e.target.value); if (s && s >= 15 * 60) { u.preset = 'custom'; u.breakAfterMin = Math.round(s / 60); show('dty brk-after'); } } })),
          h('label', {}, 'Min daily rest (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.minRestMin), 'data-key': 'dty min-rest', onchange: (e) => { const s = parseMins(e.target.value); if (s !== null) { u.preset = 'custom'; u.minRestMin = Math.round(s / 60); show('dty min-rest'); } } })),
          h('label', {}, 'Min handover (min)', h('input', { type: 'text', inputmode: 'numeric', value: String(u.minHandoverMin), 'data-key': 'dty min-ho', onchange: (e) => { const s = parseMins(e.target.value); if (s !== null) { u.preset = 'custom'; u.minHandoverMin = Math.round(s / 60); show('dty min-ho'); } } })),
          h('label', {}, 'Prefix', h('input', { type: 'text', value: u.prefix, maxlength: '12', 'data-key': 'dty prefix', oninput: (e) => { u.prefix = e.target.value; } }))
        ),
        h('div', { class: 'studio-row' },
          h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: u.breaksPaid, 'data-key': 'dty breaks-paid', onchange: (e) => { u.preset = 'custom'; u.breaksPaid = e.target.checked; show('dty breaks-paid'); } }), 'Count breaks toward paid working time'),
          h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: u.allowVehicleChanges, 'data-key': 'dty allow-vc', onchange: (e) => { u.allowVehicleChanges = e.target.checked; } }), 'Allow deterministic vehicle changes across blocks (known transfers only)'),
          h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: u.includeUnblocked, 'data-key': 'dty inc-unblk', onchange: (e) => { u.includeUnblocked = e.target.checked; } }), 'Include unblocked trips in auto-generation')
        )
      ),
      h('section', { 'aria-labelledby': 'duties-gantt-title' },
        h('h4', { id: 'duties-gantt-title' }, 'Per-driver Gantt · ' + dateText(M.day)),
        h('div', { class: 'pdf-actions route-tools' },
          zoomTool('+', 'Zoom in', () => zoomBy(1.6)),
          zoomTool('−', 'Zoom out', () => zoomBy(1 / 1.6)),
          btn('Whole day', () => zoomBy(0), { 'data-key': 'dty-zoom whole' }),
          zoomTool('←', 'Earlier', () => pan(-1)),
          zoomTool('→', 'Later', () => pan(1))
        ),
        h('div', { id: 'duties-gantt', class: 'dty-gantt-wrap' }),
        h('ul', { class: 'update-key', 'aria-label': 'Duties legend' },
          h('li', {}, h('span', { class: 'dty-legend-chip trip0', 'aria-hidden': 'true' }), 'Trip dir 0 [vehicle]'),
          h('li', {}, h('span', { class: 'dty-legend-chip trip1', 'aria-hidden': 'true' }), 'Trip dir 1 [vehicle]'),
          h('li', {}, h('span', { class: 'dty-legend-chip brk', 'aria-hidden': 'true' }), 'Break'),
          h('li', {}, h('span', { class: 'dty-legend-chip vchg', 'aria-hidden': 'true' }), 'Vehicle change'),
          h('li', {}, h('span', { class: 'dty-legend-chip ho', 'aria-hidden': 'true' }), 'Driver handover'),
          h('li', {}, h('span', { class: 'dty-legend-chip unk', 'aria-hidden': 'true' }), 'Unknown transfer (?)'),
          h('li', {}, h('span', { class: 'dty-legend-chip bad', 'aria-hidden': 'true' }), 'Conflict (!)')
        ),
        h('p', { class: 'update-hint', id: 'duties-gantt-help' }, 'Drag a trip up/down across drivers, or drag a break left/right (Shift snaps 5 min) and up/down. Keyboard: Arrow keys navigate, Shift+↑/↓ reassigns across drivers, Shift+←/→ nudges a break by 5 min, Enter focuses the form panel below. Invalid or duplicate moves are rejected.')
      ),
      selectedPanel(),
      h('div', { class: 'dty-controls' },
        h('h4', { style: 'margin:0 0 6px' }, 'Add driver or break'),
        h('div', { class: 'studio-row' },
          h('label', {}, 'New driver ID', h('input', { type: 'text', value: u.newDriverName, placeholder: 'D' + (evalData.duties.length + 1), 'data-key': 'dty new-driver-id', oninput: (e) => { u.newDriverName = e.target.value; } })),
          btn('Add driver', doAddDriver, { 'data-key': 'dty add-driver' })
        ),
        h('div', { class: 'studio-row' },
          h('label', {}, 'Driver',
            h('select', { 'data-key': 'dty brk-drv', onchange: (e) => { u.addBreakDriver = e.target.value; } },
              driverOptions.map((did) => h('option', { value: did, selected: u.addBreakDriver === did }, did))
            )
          ),
          h('label', {}, 'Start (HH:MM)', h('input', { type: 'text', value: u.addBreakStart, placeholder: '10:00', 'data-key': 'dty brk-start', oninput: (e) => { u.addBreakStart = e.target.value; } })),
          h('label', {}, 'Minutes', h('input', { type: 'text', inputmode: 'numeric', value: u.addBreakMin, 'data-key': 'dty brk-dur', oninput: (e) => { u.addBreakMin = e.target.value; } })),
          h('label', {}, 'Label', h('input', { type: 'text', value: u.addBreakLabel, maxlength: '48', 'data-key': 'dty brk-label', oninput: (e) => { u.addBreakLabel = e.target.value; } })),
          btn('Add break', doAddBreak, { 'data-key': 'dty brk-add', disabled: !driverOptions.length })
        )
      ),
      evalData.unassigned.length > 0 && h('details', { class: 'dty-controls', open: u.openUnassigned, ontoggle: (e) => { u.openUnassigned = e.target.open; } },
        h('summary', { 'data-key': 'dty unassigned-summary' }, 'Unassigned work (' + many(evalData.unassigned.length, 'trip') + ')'),
        h('div', { class: 'pdf-scroll' },
          h('table', { class: 'dty-table', id: 'dty-unassigned-table' },
            h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Trip'), h('th', { scope: 'col' }, 'Time'), h('th', { scope: 'col' }, 'Vehicle'), h('th', { scope: 'col' }, 'Explanation'))),
            h('tbody', {}, evalData.unassigned.slice(0, 80).map((item) => h('tr', {},
              h('td', {}, item.trip.id),
              h('td', {}, DC.hm(item.trip.start) + '–' + DC.hm(item.trip.end)),
              h('td', {}, item.trip.block || '—'),
              h('td', {}, item.text)
            )))
          )
        )
      ),
      evalData.handovers.length > 0 && h('details', { class: 'dty-controls', open: u.openHandovers, ontoggle: (e) => { u.openHandovers = e.target.open; } },
        h('summary', { 'data-key': 'dty handovers-summary' }, 'Driver handovers & relief (' + evalData.handovers.length + ')'),
        h('div', { class: 'pdf-scroll' },
          h('table', { class: 'dty-table', id: 'dty-handovers-table' },
            h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Vehicle'), h('th', { scope: 'col' }, 'From → To'), h('th', { scope: 'col' }, 'Time'), h('th', { scope: 'col' }, 'Location'), h('th', { scope: 'col' }, 'Gap / status'))),
            h('tbody', {}, evalData.handovers.map((ho) => h('tr', {},
              h('td', {}, ho.blockId),
              h('td', {}, ho.fromDriver + ' → ' + ho.toDriver + (ho.overnightFromPrevDay ? ' (overnight)' : '')),
              h('td', {}, DC.hm(ho.time) + ' → ' + DC.hm(ho.nextTime)),
              h('td', {}, stopLabel(M, ho.fromStopId) + (ho.sameStop ? '' : ' → ' + stopLabel(M, ho.toStopId))),
              h('td', {}, DV.mins(ho.gap) + ' · ' + ho.status)
            )))
          )
        )
      ),
      lineStops.length > 1 && h('details', { class: 'dty-controls' },
        h('summary', { 'data-key': 'dty dt-summary' }, 'Driver travel overrides (distinct from vehicle deadhead: ' + trInfo.driverTravelCount + ')'),
        h('p', { class: 'update-hint' }, 'Set explicit driver repositioning times between stops without a vehicle. When unset, vehicle changes fall back to vehicle deadhead labeled explicitly as a proxy (never silently zero).'),
        h('div', { class: 'studio-row' },
          h('label', {}, 'From stop', h('select', { 'data-key': 'dty dt-from', onchange: (e) => { u.dtFrom = e.target.value; } }, lineStops.map((s) => h('option', { value: s.id, selected: u.dtFrom === s.id }, s.name + ' [' + s.id + ']')))),
          h('label', {}, 'To stop', h('select', { 'data-key': 'dty dt-to', onchange: (e) => { u.dtTo = e.target.value; } }, lineStops.map((s) => h('option', { value: s.id, selected: u.dtTo === s.id }, s.name + ' [' + s.id + ']')))),
          h('label', {}, 'Minutes', h('input', { type: 'text', inputmode: 'numeric', value: u.dtMin, 'data-key': 'dty dt-min', oninput: (e) => { u.dtMin = e.target.value; } })),
          btn('Set driver travel', doSetDriverTravel, { 'data-key': 'dty dt-add' })
        ),
        Object.keys(u.driverTravel || {}).length > 0 && h('ul', { style: 'margin:6px 0;padding-left:18px' },
          Object.entries(u.driverTravel).map(([k, secs]) => h('li', {}, k.replace('\n', ' → ') + ': ' + minsText(secs) + ' min ', btn('Remove', () => doRemoveDriverTravel(k), { 'data-key': 'dty dt-del ' + k.replace('\n', '|') })))
        )
      ),
      evalData.vehicleChanges.length > 0 && h('details', { class: 'dty-controls', open: u.openChanges, ontoggle: (e) => { u.openChanges = e.target.open; } },
        h('summary', { 'data-key': 'dty changes-summary' }, 'Vehicle changes within duties (' + evalData.vehicleChanges.length + ')'),
        h('div', { class: 'pdf-scroll' },
          h('table', { class: 'dty-table', id: 'dty-changes-table' },
            h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Driver'), h('th', { scope: 'col' }, 'Vehicles'), h('th', { scope: 'col' }, 'Time'), h('th', { scope: 'col' }, 'Stops'), h('th', { scope: 'col' }, 'Travel kind / source'), h('th', { scope: 'col' }, 'Gap / status'))),
            h('tbody', {}, evalData.vehicleChanges.map((vc) => h('tr', {},
              h('td', {}, vc.driverId),
              h('td', {}, vc.fromBlock + ' → ' + vc.toBlock),
              h('td', {}, DC.hm(vc.time) + ' → ' + DC.hm(vc.nextTime)),
              h('td', {}, stopLabel(M, vc.fromStopId) + (vc.fromStopId === vc.toStopId ? '' : ' → ' + stopLabel(M, vc.toStopId))),
              h('td', {}, vc.transferLabel || vc.transferSource || 'unknown'),
              h('td', {}, DV.mins(vc.gap) + ' · ' + vc.status)
            )))
          )
        )
      ),
      evalData.duties.length > 0 && h('details', { class: 'dty-controls', open: u.openBreakdown, ontoggle: (e) => { u.openBreakdown = e.target.open; } },
        h('summary', { 'data-key': 'dty breakdown-summary' }, 'Per-driver time breakdown & actual vs limit (' + evalData.duties.length + ' driver(s))'),
        h('div', { class: 'pdf-scroll' },
          h('table', { class: 'dty-table', id: 'dty-breakdown-table' },
            h('thead', {}, h('tr', {},
              h('th', { scope: 'col' }, 'Driver'),
              h('th', { scope: 'col' }, 'Driving'),
              h('th', { scope: 'col' }, 'Paid work'),
              h('th', { scope: 'col' }, 'Wait'),
              h('th', { scope: 'col' }, 'Break'),
              h('th', { scope: 'col' }, 'Veh DH'),
              h('th', { scope: 'col' }, 'Drv travel'),
              h('th', { scope: 'col' }, 'Span'),
              h('th', { scope: 'col' }, 'Rules (actual / limit)')
            )),
            h('tbody', {}, evalData.duties.slice(0, 100).map((d) => {
              const flagged = (d.ruleChecks || []).filter((c) => c.status !== 'ok');
              return h('tr', {},
                h('td', {}, d.id),
                h('td', {}, DV.mins(d.drivingSec)),
                h('td', {}, DV.mins(d.paidWorkSec)),
                h('td', {}, DV.mins(d.waitSec)),
                h('td', {}, DV.mins(d.breakSec)),
                h('td', {}, DV.mins(d.vehicleDeadheadSec)),
                h('td', {}, DV.mins(d.driverTravelSec)),
                h('td', {}, DV.mins(d.spanSec)),
                h('td', {}, flagged.length === 0
                  ? h('span', { class: 'match-tag yes' }, 'All within assumptions')
                  : flagged.map((c) => h('div', {},
                    h('span', { class: 'match-tag ' + (c.status === 'exceeded' ? 'open' : 'yes') }, c.label + ': ' + (c.actualSec === null ? 'unknown' : Math.round(c.actualSec / 60) + 'm') + ' / ' + Math.round(c.limitSec / 60) + 'm')
                  ))
                )
              );
            }))
          )
        )
      ),
      h('details', { class: 'dty-controls', open: u.openConflicts, ontoggle: (e) => { u.openConflicts = e.target.open; } },
        h('summary', { 'data-key': 'dty conflicts-summary' }, 'Conflicts, unknown data & actionable warnings (' + evalData.conflicts.length + ')'),
        evalData.conflicts.length === 0
          ? h('p', {}, 'No duty conflicts, unknown data, or planning warnings on ' + dateText(M.day) + '.')
          : h('ul', { class: 'studio-clashes', id: 'dty-conflicts-list' },
            evalData.conflicts.slice(0, 100).map((c) => h('li', { 'data-type': c.type },
              h('span', { class: 'match-tag ' + (c.type.startsWith('assumption_') ? 'yes' : 'open') },
                c.type.startsWith('assumption_') ? 'Assumption' : c.type.startsWith('unknown_') ? 'Unknown' : 'Conflict'
              ), ' ', c.message,
              c.suggestion && h('span', { class: 'dty-suggestion' }, 'Action: ' + c.suggestion)
            ))
          )
      ),
    ];
  }

  function drawGantt(ctx) {
    const { M, show, statusText } = ctx;
    const host = document.getElementById('duties-gantt');
    if (!host || !M.dutyEval) return;
    stopDrag();
    const u = ensureState(M);
    const cfg = cfgFromUi(M);
    const dayInfo = effectiveDayInfo(M);
    const oldScroll = document.getElementById('duties-scroll');
    const prevLeft = oldScroll ? oldScroll.scrollLeft : 0;
    const wide = Math.max(260, (host.parentElement ? host.parentElement.clientWidth : innerWidth - 48));
    const m = {
      evalData: M.dutyEval,
      selKind: u.selKind,
      selId: u.selId,
      width: wide,
      scale: u.scale,
      narrow: innerWidth <= 820,
    };
    const { labels, plot } = DV.gantt(m);
    M.dutyDraw = m;
    const scrollBox = document.createElement('div');
    scrollBox.id = 'duties-scroll';
    scrollBox.className = 'dty-scroll';
    scrollBox.append(plot);
    host.replaceChildren(labels, scrollBox);
    scrollBox.scrollLeft = prevLeft;

    const selectItem = (kind, id) => {
      u.selKind = kind;
      u.selId = id;
      show('dty ' + kind + ' ' + id);
    };

    const moveTrip = (tripId, targetDriverId) => {
      const state = currentDutyState(M);
      const res = DC.assignTrip(state, tripId, targetDriverId, dayInfo, cfg);
      if (!res.ok) {
        u.msg = res.error; u.msgErr = true;
        statusText(res.error);
        show('dty trip ' + tripId);
        return;
      }
      u.selKind = 'trip'; u.selId = tripId;
      pushDutyState(M, res.state, targetDriverId ? 'Trip ' + tripId + ' moved to ' + targetDriverId + '.' : 'Trip ' + tripId + ' unassigned.');
      statusText(u.msg);
      show('dty trip ' + tripId);
    };

    const moveBreak = (breakId, targetDriverId, nextStart) => {
      const state = currentDutyState(M);
      const brk = state.breaks.find((b) => b.id === breakId);
      if (!brk) return;
      const res = DC.moveBreak(state, breakId, targetDriverId, nextStart, brk.end - brk.start, brk.stopId, brk.label, dayInfo);
      if (!res.ok) {
        u.msg = res.error; u.msgErr = true;
        statusText(res.error);
        show('dty break ' + breakId);
        return;
      }
      u.selKind = 'break'; u.selId = breakId; u.editBreakId = '';
      pushDutyState(M, res.state, 'Break ' + breakId + ' moved to ' + targetDriverId + ' at ' + DC.hm(nextStart) + '.');
      statusText(u.msg);
      show('dty break ' + breakId);
    };

    plot.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      const bar = e.target.closest('.dty-bar[data-item-id]');
      if (!bar) return;
      const kind = bar.dataset.kind;
      const itemId = bar.dataset.itemId;
      const origIdx = +bar.dataset.rowIdx;
      const origDriver = m.rows[origIdx].id;
      const touch = e.pointerType === 'touch';
      if (touch && !(u.selKind === kind && u.selId === itemId)) {
        const sx = e.clientX, sy = e.clientY;
        const onUp = (uEv) => {
          window.removeEventListener('pointerup', onUp);
          if (Math.hypot(uEv.clientX - sx, uEv.clientY - sy) < 10) selectItem(kind, itemId);
        };
        window.addEventListener('pointerup', onUp);
        return;
      }
      e.preventDefault();
      const dropLayer = plot.querySelector('.dty-drop-layer');
      const startX = e.clientX, startY = e.clientY;
      const curState = currentDutyState(M);
      const brkObj = kind === 'break' ? curState.breaks.find((b) => b.id === itemId) : null;
      let targetIdx = origIdx, targetStart = brkObj ? brkObj.start : 0, moved = false;

      const drawPreview = (idx, startSec) => {
        if (!dropLayer) return;
        const row = m.rows[idx];
        const y = m.rowY(idx);
        if (kind === 'break' && brkObj) {
          const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
          r.setAttribute('x', String(m.x(startSec)));
          r.setAttribute('y', String(y + 10));
          r.setAttribute('width', String(Math.max(10, m.x(startSec + (brkObj.end - brkObj.start)) - m.x(startSec))));
          r.setAttribute('height', '28');
          r.setAttribute('rx', '5');
          r.setAttribute('class', 'dty-drop-target');
          dropLayer.replaceChildren(r);
          statusText('Release to move break ' + itemId + ' to ' + row.label + ' at ' + DC.hm(startSec) + '. Escape cancels.');
        } else {
          const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
          r.setAttribute('x', '0');
          r.setAttribute('y', String(y));
          r.setAttribute('width', String(m.wide));
          r.setAttribute('height', '48');
          r.setAttribute('class', 'dty-drop-target');
          dropLayer.replaceChildren(r);
          statusText('Release to assign trip ' + itemId + ' to ' + row.label + '. Escape cancels.');
        }
      };

      const onMove = (ev) => {
        if (!drag || ev.pointerId !== drag.pointer) return;
        if (!moved && Math.hypot(ev.clientX - startX, ev.clientY - startY) < 6) return;
        moved = true;
        const rect = plot.getBoundingClientRect();
        const nextIdx = m.rowAtY(ev.clientY - rect.top);
        if (kind === 'break' && brkObj) {
          const unit = ev.shiftKey ? 300 : 60;
          const dxSec = ((ev.clientX - startX) / m.scale) * 60;
          const rawStart = brkObj.start + Math.round(dxSec / unit) * unit;
          targetStart = Math.max(0, rawStart);
          // Breaks cannot go into the Unassigned lane.
          if (nextIdx >= 0 && !m.rows[nextIdx].unassigned) targetIdx = nextIdx;
          drawPreview(targetIdx, targetStart);
        } else if (nextIdx >= 0) {
          targetIdx = nextIdx;
          drawPreview(targetIdx, 0);
        }
      };

      const onUp = (ev) => {
        if (!drag || ev.pointerId !== drag.pointer) return;
        const didMove = moved, toIdx = targetIdx, toStart = targetStart;
        stopDrag();
        if (!didMove) { selectItem(kind, itemId); return; }
        const targetDrv = m.rows[toIdx] ? m.rows[toIdx].id : origDriver;
        if (kind === 'break' && brkObj) {
          if (targetDrv !== origDriver || toStart !== brkObj.start) moveBreak(itemId, targetDrv, toStart);
          else { if (dropLayer) dropLayer.replaceChildren(); }
        } else if (targetDrv !== origDriver) {
          moveTrip(itemId, targetDrv);
        } else if (dropLayer) {
          dropLayer.replaceChildren();
        }
      };

      const onCancel = (ev) => {
        if (!drag) return;
        if (ev.type === 'keydown' && ev.key !== 'Escape') return;
        if (ev.type === 'pointercancel' && ev.pointerId !== drag.pointer) return;
        if (ev.type === 'keydown') { ev.preventDefault(); ev.stopPropagation(); }
        stopDrag();
        if (dropLayer) dropLayer.replaceChildren();
        statusText('Move cancelled. Nothing changed.');
      };

      const listeners = [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onCancel], ['keydown', onCancel]];
      drag = { pointer: e.pointerId, listeners };
      plot.setPointerCapture(e.pointerId);
      for (const [type, fn] of listeners) window.addEventListener(type, fn, type === 'keydown');
    });

    plot.addEventListener('keydown', (e) => {
      const bar = e.target.closest('.dty-bar[data-item-id]');
      if (!bar || drag || e.ctrlKey || e.metaKey || e.altKey) return;
      const kind = bar.dataset.kind;
      const itemId = bar.dataset.itemId;
      const rowIdx = +bar.dataset.rowIdx;
      const row = m.rows[rowIdx];
      if (!row) return;
      const pos = row.items.findIndex((it) => it.kind === kind && it.id === itemId);

      if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const toIdx = Math.max(0, Math.min(m.rows.length - 1, rowIdx + (e.key === 'ArrowUp' ? -1 : 1)));
        if (toIdx !== rowIdx) {
          const dest = m.rows[toIdx];
          if (kind === 'break') {
            if (!dest.unassigned) {
              const brk = currentDutyState(M).breaks.find((b) => b.id === itemId);
              if (brk) moveBreak(itemId, dest.id, brk.start);
            }
          } else {
            moveTrip(itemId, dest.id);
          }
        }
        return;
      }
      if (e.shiftKey && kind === 'break' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        const brk = currentDutyState(M).breaks.find((b) => b.id === itemId);
        if (brk) moveBreak(itemId, row.id, Math.max(0, brk.start + (e.key === 'ArrowLeft' ? -300 : 300)));
        return;
      }
      if (e.key === 'ArrowLeft' && pos > 0) {
        e.preventDefault();
        selectItem(row.items[pos - 1].kind, row.items[pos - 1].id);
      } else if (e.key === 'ArrowRight' && pos >= 0 && pos < row.items.length - 1) {
        e.preventDefault();
        selectItem(row.items[pos + 1].kind, row.items[pos + 1].id);
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey) {
        e.preventDefault();
        const step = e.key === 'ArrowUp' ? -1 : 1;
        const cur = row.items[pos];
        for (let i = rowIdx + step; i >= 0 && i < m.rows.length; i += step) {
          const list = m.rows[i].items;
          if (list.length) {
            const best = list.reduce((a, b) => (Math.abs(b.start - cur.start) < Math.abs(a.start - cur.start) ? b : a));
            selectItem(best.kind, best.id);
            break;
          }
        }
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const focusTarget = kind === 'break' ? ctx.find('dty edit-brk-start') : ctx.find('dty assign-select');
        if (focusTarget) focusTarget.focus();
      }
    });
  }

  return { ensureState, compute, panel, drawGantt, stopDrag, stepHistory };
}());
