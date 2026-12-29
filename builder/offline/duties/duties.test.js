'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DC = require('./duties-core.js');

const H = 3600, M = 60;

function makeRun(id, block, start, end, fromStop = 'S1', toStop = 'S2', opts = {}) {
  return {
    id,
    feedTripId: opts.feedTripId || id,
    route: 0,
    routeId: opts.routeId || 'R1',
    routeShort: opts.routeShort || '1',
    direction: opts.direction || '0',
    headsign: opts.headsign || 'Centre',
    service: opts.service || 'WD',
    block,
    start,
    end,
    rawStart: opts.rawStart ?? start,
    rawEnd: opts.rawEnd ?? end,
    firstStopId: fromStop,
    lastStopId: toStop,
    made: Boolean(opts.made),
    mate: Boolean(opts.mate),
    ghost: Boolean(opts.ghost),
    frequency: Boolean(opts.frequency),
  };
}

function makeDayInfo(day, vehicles, unassigned = []) {
  return { day, vehicles, unassigned, conflicts: [], unknownTransfers: [], stats: {} };
}

test('determinism: repeated generation yields identical duties and breaks', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B'),
        makeRun('T2', 'B1', 8 * H + 10 * M, 10 * H + 10 * M, 'B', 'A'),
        makeRun('T3', 'B1', 10 * H + 45 * M, 12 * H + 30 * M, 'A', 'B'),
        makeRun('T4', 'B1', 12 * H + 40 * M, 15 * H, 'B', 'A'),
      ],
    },
  ]);
  const a = DC.generateDuties(dayInfo, { breakAfterSec: 180 * M, breakDurationSec: 30 * M, maxContinuousSec: 270 * M });
  const b = DC.generateDuties(dayInfo, { breakAfterSec: 180 * M, breakDurationSec: 30 * M, maxContinuousSec: 270 * M });
  assert.deepEqual(a, b);
});

test('single coverage invariant, auto-break insertion, and GTFS/block immutability', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B'),
        makeRun('T2', 'B1', 8 * H + 5 * M, 10 * H, 'B', 'A'),
        makeRun('T3', 'B1', 10 * H + 40 * M, 12 * H, 'A', 'B'),
      ],
    },
  ]);
  const before = JSON.stringify(dayInfo);
  const state = DC.generateDuties(dayInfo, { breakAfterSec: 180 * M, breakDurationSec: 30 * M, maxContinuousSec: 270 * M });
  const ev = DC.evaluate(state, dayInfo, { breakAfterSec: 180 * M, breakDurationSec: 30 * M, maxContinuousSec: 270 * M });

  assert.equal(JSON.stringify(dayInfo), before, 'dayInfo must never be mutated');
  assert.equal(ev.stats.eligibleTrips, 3);
  assert.equal(ev.stats.coveredTrips, 3);
  assert.equal(ev.stats.unassignedTrips, 0);
  assert.equal(ev.stats.coveragePct, 100);
  assert.equal(ev.stats.coverageInvariantOk, true);
  assert.equal(ev.stats.driverCount, 1);
  assert.equal(ev.stats.breakCount, 1);
  assert.equal(ev.stats.conflictCount, 0);
  assert.equal(ev.duties[0].breaks[0].start, 10 * H);
  assert.equal(ev.duties[0].breaks[0].end, 10 * H + 30 * M);
  assert.equal(ev.duties[0].breaks[0].auto, true);
});

test('duty split creates driver relief handover with time, location and gap', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 9 * H, 'A', 'B'),
        makeRun('T2', 'B1', 9 * H + 10 * M, 12 * H, 'B', 'A'),
      ],
    },
  ]);
  const cfg = { maxContinuousSec: 240 * M, breakDurationSec: 30 * M, minHandoverSec: 5 * M };
  const state = DC.generateDuties(dayInfo, cfg);
  const ev = DC.evaluate(state, dayInfo, cfg);

  assert.equal(ev.stats.driverCount, 2);
  assert.equal(ev.stats.handoverCount, 1);
  const ho = ev.handovers[0];
  assert.equal(ho.blockId, 'B1');
  assert.equal(ho.fromDriver, 'D1');
  assert.equal(ho.toDriver, 'D2');
  assert.equal(ho.fromStopId, 'B');
  assert.equal(ho.sameStop, true);
  assert.equal(ho.gap, 10 * M);
  assert.equal(ho.status, 'ok');
});

test('explains frequency and unblocked trips in unassigned without dropping them', () => {
  const dayInfo = makeDayInfo(
    20000,
    [
      {
        block: 'B1',
        runs: [
          makeRun('T1', 'B1', 7 * H, 8 * H, 'A', 'B'),
          makeRun('TF', 'B1', 8 * H + 10 * M, 9 * H, 'B', 'A', { frequency: true }),
        ],
      },
    ],
    [makeRun('TU', '', 10 * H, 11 * H, 'A', 'B')]
  );
  const state = DC.generateDuties(dayInfo);
  const ev = DC.evaluate(state, dayInfo);

  assert.equal(ev.stats.eligibleTrips, 3);
  assert.equal(ev.stats.coveredTrips, 1);
  assert.equal(ev.stats.unassignedTrips, 2);
  assert.equal(ev.stats.coverageInvariantOk, true);
  const byId = Object.fromEntries(ev.unassigned.map((u) => [u.trip.id, u.reason]));
  assert.equal(byId.TF, 'frequency_trip');
  assert.equal(byId.TU, 'no_vehicle_block');
});

test('different-stop transfer is flagged unknown unless deadhead configured; never assumed zero', () => {
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 7 * H, 8 * H, 'A', 'B')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 8 * H + 10 * M, 9 * H, 'C', 'D')] },
  ]);
  let state = DC.generateDuties(dayInfo);
  // Manually assign T2 to D1 to force a vehicle change from stop B to stop C.
  const moved = DC.assignTrip(state, 'T2', 'D1', dayInfo);
  assert.equal(moved.ok, true);
  state = moved.state;

  const evUnknown = DC.evaluate(state, dayInfo, { deadheads: {} });
  assert.equal(evUnknown.stats.vehicleChangeCount, 1);
  assert.equal(evUnknown.stats.unknownTransferCount, 1);
  assert.equal(evUnknown.vehicleChanges[0].status, 'unknown_transfer');

  const key = 'B\nC';
  const evInfeasible = DC.evaluate(state, dayInfo, { deadheads: { [key]: 15 * M } });
  assert.equal(evInfeasible.stats.unknownTransferCount, 0);
  assert.equal(evInfeasible.stats.conflictCount, 1);
  assert.equal(evInfeasible.vehicleChanges[0].status, 'infeasible_transfer');

  const evOk = DC.evaluate(state, dayInfo, { deadheads: { [key]: 5 * M }, minHandoverSec: 5 * M });
  assert.equal(evOk.stats.unknownTransferCount, 0);
  assert.equal(evOk.stats.conflictCount, 0);
  assert.equal(evOk.vehicleChanges[0].status, 'ok');
});

test('overnight continuation from previous day participates as read-only handover context', () => {
  const dayInfo = makeDayInfo(20001, [
    {
      block: 'B1',
      runs: [
        makeRun('PREV', 'B1', -15 * M, 20 * M, 'Z', 'A', { ghost: true, rawStart: 23 * H + 45 * M, rawEnd: 24 * H + 20 * M }),
        makeRun('TODAY', 'B1', 25 * M, 90 * M, 'A', 'B'),
      ],
    },
  ]);
  const state = DC.generateDuties(dayInfo);
  const ev = DC.evaluate(state, dayInfo);

  assert.equal(ev.stats.eligibleTrips, 1);
  assert.equal(ev.stats.coveredTrips, 1);
  assert.equal(ev.stats.handoverCount, 1);
  assert.equal(ev.handovers[0].overnightFromPrevDay, true);
  assert.equal(ev.handovers[0].fromDriver, 'PREV_DAY');
  assert.equal(ev.handovers[0].toDriver, 'D1');
});

test('mutations reject duplicate assignments, overlapping trips, and invalid/overlapping breaks', () => {
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 7 * H, 8 * H, 'A', 'B'), makeRun('T2', 'B1', 9 * H, 10 * H, 'B', 'A')] },
    { block: 'B2', runs: [makeRun('T3', 'B2', 7 * H + 30 * M, 8 * H + 30 * M, 'A', 'B')] },
  ]);
  const state = DC.generateDuties(dayInfo);

  // Duplicate assignment onto same driver
  const dup = DC.assignTrip(state, 'T1', 'D1', dayInfo);
  assert.equal(dup.ok, false);
  assert.equal(dup.code, 'duplicate');

  // Overlapping trip onto driver D1
  const ov = DC.assignTrip(state, 'T3', 'D1', dayInfo);
  assert.equal(ov.ok, false);
  assert.equal(ov.code, 'overlap');

  // Valid manual break in gap 08:00–09:00
  const okBrk = DC.addBreak(state, 'D1', 8 * H + 10 * M, 30 * M, 'B', 'Coffee', dayInfo);
  assert.equal(okBrk.ok, true);

  // Invalid overlapping break
  const badBrk = DC.addBreak(okBrk.state, 'D1', 7 * H + 45 * M, 30 * M, 'B', 'Bad', dayInfo);
  assert.equal(badBrk.ok, false);
  assert.equal(badBrk.code, 'invalid_break');

  // Move break to collide with T2 rejected
  const badMove = DC.moveBreak(okBrk.state, okBrk.breakId, 'D1', 8 * H + 45 * M, 30 * M, 'B', 'Coffee', dayInfo);
  assert.equal(badMove.ok, false);
  assert.equal(badMove.code, 'invalid_break');

  // Negative start rejected
  const negBrk = DC.addBreak(okBrk.state, 'D1', -300, 30 * M, 'B', 'Neg', dayInfo);
  assert.equal(negBrk.ok, false);

  // Valid move to non-overlapping window
  const goodMove = DC.moveBreak(okBrk.state, okBrk.breakId, 'D1', 8 * H + 20 * M, 20 * M, 'B', 'Short break', dayInfo);
  assert.equal(goodMove.ok, true);

  // Assigning T3 to D1 still rejected while overlapping T1
  // Removing break works cleanly
  const rm = DC.removeBreak(goodMove.state, okBrk.breakId);
  assert.equal(rm.ok, true);
  assert.equal(rm.state.breaks.length, 0);
});

test('planning assumptions are explicitly labeled and distinct from hard conflicts', () => {
  const assumptions = DC.planningAssumptions({ maxContinuousSec: 240 * M, maxDutySpanSec: 480 * M });
  assert.ok(assumptions.some((a) => a.label.includes('planning assumption')));
  assert.ok(assumptions.some((a) => a.key === 'scope_note' && /not a legal.*compliance/i.test(a.value)));

  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 10 * H, 'A', 'B'),
        makeRun('T2', 'B1', 11 * H, 15 * H, 'B', 'A'),
      ],
    },
  ]);
  let state = DC.generateDuties(dayInfo, { maxDutySpanSec: 360 * M });
  // Force both onto D1 to exceed span assumption
  const moved = DC.assignTrip(state, 'T2', 'D1', dayInfo);
  assert.equal(moved.ok, true);
  const ev = DC.evaluate(moved.state, dayInfo, { maxDutySpanSec: 360 * M });
  assert.equal(ev.stats.conflictCount, 0, 'assumption notice must not masquerade as hard conflict');
  assert.ok(ev.stats.assumptionNoticeCount >= 2);
  assert.ok(ev.assumptionNotices.some((n) => n.type === 'assumption_span'));
  assert.ok(ev.assumptionNotices.some((n) => n.type === 'assumption_continuous'));
});

test('calendarExceptionsForDay filters strictly to the selected service date', () => {
  const ex = [
    { service: 'WD', day: 20000, type: 2 },
    { service: 'HOL', day: 20000, type: 1 },
    { service: 'WD', day: 20001, type: 2 },
  ];
  const onDay = DC.calendarExceptionsForDay(20000, ['WD', 'HOL'], ex);
  assert.equal(onDay.length, 2);
  const onlyWd = DC.calendarExceptionsForDay(20000, ['WD'], ex);
  assert.equal(onlyWd.length, 1);
});

test('P15.2 rule boundaries: continuous driving, working time, span, break, and actionable warnings', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 10 * H + 30 * M, 'A', 'B'), // 270 min exact
      ],
    },
  ]);
  const state = DC.generateDuties(dayInfo, { maxContinuousSec: 270 * M, maxWorkingTimeSec: 270 * M, maxDutySpanSec: 270 * M, breakAfterSec: 270 * M });
  const exact = DC.evaluate(state, dayInfo, { maxContinuousSec: 270 * M, maxWorkingTimeSec: 270 * M, maxDutySpanSec: 270 * M, breakAfterSec: 270 * M });
  const byRule = Object.fromEntries(exact.duties[0].ruleChecks.map((c) => [c.rule, c]));
  assert.equal(byRule.continuous_driving.status, 'warning'); // 270/270 >= 90% warning, not exceeded
  assert.equal(byRule.working_time.status, 'warning');
  assert.equal(byRule.duty_span.status, 'warning');
  assert.equal(exact.stats.assumptionNoticeCount, 0);

  // One minute over triggers exceeded with actual vs limit, driver, time, and suggestion.
  const over = DC.evaluate(state, dayInfo, { maxContinuousSec: 269 * M, maxWorkingTimeSec: 269 * M, maxDutySpanSec: 269 * M, breakAfterSec: 180 * M, breakDurationSec: 30 * M });
  const overByRule = Object.fromEntries(over.duties[0].ruleChecks.map((c) => [c.rule, c]));
  assert.equal(overByRule.continuous_driving.status, 'exceeded');
  assert.equal(overByRule.continuous_driving.actualSec, 270 * M);
  assert.equal(overByRule.continuous_driving.limitSec, 269 * M);
  assert.equal(overByRule.continuous_driving.driverId, 'D1');
  assert.ok(overByRule.continuous_driving.suggestion.length > 0);
  assert.equal(overByRule.working_time.status, 'exceeded');
  assert.equal(overByRule.duty_span.status, 'exceeded');
  assert.equal(overByRule.breaks.status, 'exceeded');
});

test('P15.2 rest check: missing prior duty history is flagged unknown; provided history evaluated deterministically', () => {
  const dayInfo = makeDayInfo(20001, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B')] },
  ]);
  const state = DC.generateDuties(dayInfo);

  // Missing prior-day duty history -> explicitly unknown (never silently ok).
  const evUnk = DC.evaluate(state, dayInfo, { minRestSec: 660 * M });
  const restUnk = evUnk.duties[0].ruleChecks.find((c) => c.rule === 'rest');
  assert.equal(restUnk.status, 'unknown');
  assert.equal(evUnk.stats.unknownRestCount, 1);
  assert.equal(evUnk.duties[0].hasUnknownHistory, true);

  // Prior day ended at 20:00 -> rest = (06:00 + 24:00) - 20:00 = 10h00 (600 min < 660 min) -> exceeded.
  const evShort = DC.evaluate(state, dayInfo, { minRestSec: 660 * M, priorDutyEndByDriver: { D1: 20 * H } });
  const restShort = evShort.duties[0].ruleChecks.find((c) => c.rule === 'rest');
  assert.equal(restShort.status, 'exceeded');
  assert.equal(restShort.actualSec, 600 * M);

  // Prior day ended at 19:00 -> rest = 11h00 (660 min == 660 min) -> ok.
  const evOk = DC.evaluate(state, dayInfo, { minRestSec: 660 * M, priorDutyEndByDriver: { D1: 19 * H } });
  const restOk = evOk.duties[0].ruleChecks.find((c) => c.rule === 'rest');
  assert.equal(restOk.status, 'ok');
  assert.equal(evOk.stats.unknownRestCount, 0);
});

test('P15.2 time breakdown distinguishes driving, paid work, waits, breaks, vehicle deadhead and driver travel', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 8 * H, 9 * H, 'A', 'B'),
        makeRun('T2', 'B1', 9 * H + 20 * M, 10 * H + 20 * M, 'C', 'D'),
      ],
    },
    {
      block: 'B2',
      runs: [
        makeRun('T3', 'B2', 11 * H, 12 * H, 'E', 'F'),
      ],
    },
  ]);
  let state = DC.generateDuties(dayInfo);
  state = DC.assignTrip(state, 'T3', 'D1', dayInfo).state;
  state = DC.addBreak(state, 'D1', 10 * H + 25 * M, 20 * M, 'D', 'Lunch', dayInfo).state;

  const cfgBase = {
    deadheads: { 'B\nC': 12 * M, 'D\nE': 30 * M }, // vehicle DH B->C = 12m, proxy D->E = 30m
    driverTravel: { 'D\nE': 8 * M },               // driver positioning D->E = 8m (distinct from vehicle DH!)
    breaksPaid: false,
  };
  const evUnpaid = DC.evaluate(state, dayInfo, cfgBase);
  const d = evUnpaid.duties[0];
  assert.equal(d.drivingSec, 180 * M);
  assert.equal(d.vehicleDeadheadSec, 12 * M);
  assert.equal(d.driverTravelSec, 8 * M); // used driverTravel 8m, NOT vehicle DH 30m!
  assert.equal(d.breakSec, 20 * M);
  // Total gaps between consecutive items: (T1->T2)=20m + (T2->BRK)=5m + (BRK->T3)=15m = 40m; minus 12m vehDH - 8m drvTravel = 20m wait.
  assert.equal(d.waitSec, 20 * M);
  assert.equal(d.paidWorkSec, (180 + 12 + 8 + 20) * M);

  const evPaid = DC.evaluate(state, dayInfo, { ...cfgBase, breaksPaid: true });
  assert.equal(evPaid.duties[0].paidWorkSec, (180 + 12 + 8 + 20 + 20) * M);
});

test('P15.2 mergeTransfers: manual entries always override P14.2 directed matrix and keep inputs immutable', () => {
  const manual = { 'A\nB': 300 };
  const matrix = {
    entries: {
      'A\nB': { fromStopId: 'A', toStopId: 'B', durationSec: 900, distanceKm: 5.2, source: 'osrm_public' },
      'B\nC': { fromStopId: 'B', toStopId: 'C', durationSec: 420, distanceKm: 2.8, source: 'osrm_public' },
    },
  };
  const drv = { 'B\nC': 600 };
  const merged = DC.mergeTransfers({ manualDeadheads: manual, deadheadMatrix: matrix, driverTravel: drv });
  assert.equal(merged.deadheads['A\nB'], 300, 'manual must override matrix');
  assert.equal(merged.deadheadSources['A\nB'], 'manual');
  assert.equal(merged.deadheads['B\nC'], 420, 'matrix fills missing directed pair');
  assert.equal(merged.deadheadSources['B\nC'], 'osrm_public');
  assert.equal(merged.deadheads['C\nB'], undefined, 'reverse direction must NOT be guessed');
  assert.equal(merged.driverTravel['B\nC'], 600);
  assert.equal(merged.manualCount, 1);
  assert.equal(merged.matrixCount, 2);
  assert.equal(merged.driverTravelCount, 1);
});

test('P15.2 proposeMissingBlocks: feasible chaining vs infeasible unknown transfers, preserving original IDs and dates', () => {
  const stops = [{ id: 'A', name: 'A' }, { id: 'B', name: 'B' }];
  const routes = [{ id: 'R1', short: '1' }];
  const days = new Map([['WD', new Set([20000, 20001])]]);
  const trips = [
    { id: 'T1', route: 0, service: 'WD', block: 'ORIG1', stops: [0, 1], arr: [6 * H, 7 * H], dep: [6 * H, 7 * H], refs: [] },
    { id: 'T2', route: 0, service: 'WD', block: '', stops: [1, 0], arr: [7 * H + 10 * M, 8 * H], dep: [7 * H + 10 * M, 8 * H], refs: [] },
    { id: 'T3', route: 0, service: 'WD', block: '', stops: [0, 1], arr: [8 * H + 10 * M, 9 * H], dep: [8 * H + 10 * M, 9 * H], refs: [] },
  ];
  const edit = { trips: {}, blocks: {}, made: [] };
  const prop = DC.proposeMissingBlocks({
    day: 20000, trips, mates: [], edit, days, scope: new Set([20000]), stops, routes,
    cfg: { minLayover: 300, deadheads: {}, prefix: 'P' },
  });
  assert.equal(prop.ok, true);
  assert.equal(prop.feasible, true);
  assert.equal(prop.before.unassignedTrips, 2);
  assert.equal(prop.after.unassignedTrips, 0);
  assert.equal(prop.after.vehicleCount, 1, 'T2 and T3 chain onto ORIG1 via same-stop transitions');
  assert.equal(prop.preservesOriginalIds, true);
  assert.equal(edit.blocks.T2, undefined, 'input edit must not be mutated');

  // Different-stop unblocked trips with no deadhead matrix -> creates 1 block per trip and warns honestly!
  const tripsDiff = [
    { id: 'U1', route: 0, service: 'WD', block: '', stops: [0, 1], arr: [6 * H, 7 * H], dep: [6 * H, 7 * H], refs: [] },
    { id: 'U2', route: 0, service: 'WD', block: '', stops: [0, 1], arr: [8 * H, 9 * H], dep: [8 * H, 9 * H], refs: [] },
  ];
  const propNoDh = DC.proposeMissingBlocks({
    day: 20000, trips: tripsDiff, mates: [], edit: { trips: {}, blocks: {}, made: [] },
    days, scope: new Set([20000]), stops, routes,
    cfg: { minLayover: 300, deadheads: {}, prefix: 'P' },
  });
  assert.equal(propNoDh.after.vehicleCount, 2, 'must NOT silently assume 0 deadhead between B and A');
  assert.ok(propNoDh.notes.some((n) => n.includes('NOT an optimized plan')));
});

test('P15.2 flags single-trip naive duty plans and avoids claiming Finnish/EU statutory compliance', () => {
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 7 * H, 'A', 'B')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 6 * H, 7 * H, 'A', 'B')] },
    { block: 'B3', runs: [makeRun('T3', 'B3', 6 * H, 7 * H, 'A', 'B')] },
  ]);
  const state = DC.generateDuties(dayInfo);
  const ev = DC.evaluate(state, dayInfo);
  assert.equal(ev.stats.singleTripDutyCount, 3);
  assert.equal(ev.stats.isNaiveOnePerTrip, true);

  for (const p of Object.values(DC.PLANNING_PRESETS)) {
    assert.ok(!/finnish|finland|\beu\b|561\/2006|tes\b/i.test(p.label), 'must not invent named statutory presets without official source');
    assert.ok(p.label.includes('planning assumption'));
  }
});

test('P15.2 protected multi-date references explain single-date no-op and offer safe all-dates & planning-only alternatives', () => {
  const stops = [{ id: 'T1', name: 'Telakkakatu' }, { id: 'P1', name: 'Pohjolanaukio' }];
  const routes = [{ id: '1001', short: '1001' }];
  const days = new Map([['S1', new Set([20825, 20826])]]); // Thu & Fri
  const trips = [
    { id: 'H1', route: 0, service: 'S1', block: '', stops: [0, 1], arr: [6 * H, 7 * H], dep: [6 * H, 7 * H], refs: ['trips2.txt'] },
    { id: 'H2', route: 0, service: 'S1', block: '', stops: [1, 0], arr: [7 * H + 10 * M, 8 * H], dep: [7 * H + 10 * M, 8 * H], refs: ['trips2.txt'] },
    { id: 'H3', route: 0, service: 'S1', block: '', stops: [0, 1], arr: [8 * H + 10 * M, 9 * H], dep: [8 * H + 10 * M, 9 * H], refs: ['trips2.txt'] },
  ];
  const edit = { trips: {}, blocks: {}, made: [] };

  // 1. Single-date scope MUST preserve protection -> explains no-op cleanly!
  const scoped = DC.proposeMissingBlocks({
    day: 20825, trips, mates: [], edit, days, scope: new Set([20825]), stops, routes,
    cfg: { minLayover: 300, deadheads: {}, prefix: 'B' },
  });
  assert.equal(scoped.feasible, false);
  assert.equal(scoped.noOpReason, 'protected_references');
  assert.equal(scoped.skippedProtected.length, 3);
  assert.equal(scoped.after.unassignedTrips, 3);
  assert.ok(scoped.notes.some((n) => n.includes('No-op') && /referenced/i.test(n) && /protection/i.test(n)));

  // 2. Explicit all-date safe proposal chains all 3 trips into 1 block preserving refs!
  const allDates = DC.proposeMissingBlocks({
    day: 20825, trips, mates: [], edit, days, scope: new Set([20825]), stops, routes, allDates: true,
    cfg: { minLayover: 300, deadheads: {}, prefix: 'B' },
  });
  assert.equal(allDates.feasible, true);
  assert.equal(allDates.scopeMode, 'all_dates');
  assert.equal(allDates.affectedDatesCount, 2);
  assert.equal(allDates.after.unassignedTrips, 0);
  assert.equal(allDates.after.vehicleCount, 1);

  // 3. Date-local planning-only overlay chains on 20825 without mutating edit() or leaking to 20826!
  const dayInfo = makeDayInfo(20825, [], [
    makeRun('H1', '', 6 * H, 7 * H, 'T1', 'P1'),
    makeRun('H2', '', 7 * H + 10 * M, 8 * H, 'P1', 'T1'),
    makeRun('H3', '', 8 * H + 10 * M, 9 * H, 'T1', 'P1'),
  ]);
  const planOnly = DC.proposePlanningOnlyBlocks({ day: 20825, dayInfo, cfg: { minLayover: 300, deadheads: {}, prefix: 'PB' } });
  assert.equal(planOnly.planningOnly, true);
  assert.equal(planOnly.feasible, true);
  assert.equal(planOnly.after.unassignedTrips, 0);
  assert.equal(planOnly.after.vehicleCount, 1);
  assert.equal(Object.keys(edit.blocks).length, 0, 'planning-only must never touch edit()');

  const overlaid = DC.overlayPlanningBlocks(dayInfo, planOnly.planningBlocks);
  assert.equal(overlaid.hasPlanningBlocks, true);
  assert.equal(overlaid.stats.vehicleCount, 1);
  assert.equal(overlaid.stats.unassignedTrips, 0);
  const dutState = DC.generateDuties(overlaid);
  const dutEval = DC.evaluate(dutState, overlaid);
  assert.equal(dutEval.stats.coveredTrips, 3);
  assert.equal(dutEval.stats.driverCount, 1);
});

test('P15.2 driver proxy labeling distinguishes vehicle deadhead proxy from manual driver travel and directed matrix pairs', () => {
  // Real Nysse 109 directed terminal pair IDs (4078 Kaukajärvi <-> 3521 Hervanta)
  const dayInfo = makeDayInfo(20801, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 7 * H, 8 * H, '3521', '4078')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 8 * H + 20 * M, 9 * H, '3521', '4078')] },
  ]);
  let state = DC.generateDuties(dayInfo);
  state = DC.assignTrip(state, 'T2', 'D1', dayInfo).state;

  // Vehicle deadhead matrix only (forward 4078->3521 only; reverse unknown!)
  const trMatrix = DC.mergeTransfers({
    manualDeadheads: {},
    deadheadMatrix: {
      entries: {
        '4078\n3521': { fromStopId: '4078', toStopId: '3521', durationSec: 10 * M, distanceKm: 6.2, source: 'osrm_public' },
      },
    },
    driverTravel: {},
  });
  assert.equal(trMatrix.deadheads['3521\n4078'], undefined, 'directed matrix must not guess reverse');
  const evProxy = DC.evaluate(state, dayInfo, { deadheads: trMatrix.deadheads, deadheadSources: trMatrix.deadheadSources });
  assert.equal(evProxy.vehicleChanges[0].transferKind, 'vehicle_deadhead_proxy');
  assert.ok(evProxy.vehicleChanges[0].transferLabel.includes('Vehicle deadhead proxy'));
  assert.ok(evProxy.vehicleChanges[0].transferLabel.includes('osrm_public'));

  // With explicit manual driver travel override, label switches to Driver travel (manual) and beats vehicle DH proxy!
  const trDrv = DC.mergeTransfers({
    manualDeadheads: { '4078\n3521': 12 * M },
    deadheadMatrix: {
      entries: {
        '4078\n3521': { fromStopId: '4078', toStopId: '3521', durationSec: 10 * M, distanceKm: 6.2, source: 'osrm_public' },
      },
    },
    driverTravel: { '4078\n3521': 25 * M },
  });
  assert.equal(trDrv.deadheads['4078\n3521'], 12 * M, 'manual deadhead beats matrix');
  const evDrv = DC.evaluate(state, dayInfo, { deadheads: trDrv.deadheads, deadheadSources: trDrv.deadheadSources, driverTravel: trDrv.driverTravel });
  assert.equal(evDrv.vehicleChanges[0].transferKind, 'driver_travel');
  assert.equal(evDrv.vehicleChanges[0].transferLabel, 'Driver travel (manual)');
  assert.equal(evDrv.stats.conflictCount, 1, 'gap 20m < driver travel 25m must trigger conflict');
  assert.ok(evDrv.hardConflicts[0].message.includes('driver travel'));
});
