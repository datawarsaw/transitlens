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
  assert.ok(assumptions.some((a) => a.key === 'scope_note' && a.value.includes('Regulatory')));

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
  assert.equal(ev.stats.assumptionNoticeCount, 2);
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
