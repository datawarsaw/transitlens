'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DC = require('./duties-core.js');
const CO = require('./crew-optimizer.js');

const H = 3600, M = 60;

function makeRun(id, block, start, end, fromStop = 'A', toStop = 'B', opts = {}) {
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

test('CrewOptimizer default rate is explicitly labeled EUR 45/paid hour test scenario and separate from vehicle costs', () => {
  const lc = CO.normalizeLaborConfig({}, {});
  assert.equal(lc.currency, 'EUR');
  assert.equal(lc.hourlyRate, 45);
  assert.equal(lc.isTestScenario, true);
  assert.match(lc.rateLabel, /€45\/paid hour test scenario/i);

  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B')] },
  ]);
  const st = DC.generateDuties(dayInfo);
  const ev = DC.evaluate(st, dayInfo);
  const cost = CO.computeLaborCost(ev, {}, {});
  assert.equal(cost.totalCost, 90);
  assert.equal(cost.basePaidCost, 90);
  assert.equal(cost.overtimePremium, 0);
  assert.match(cost.separationNote, /vehicle operating costs/i);
  assert.match(cost.separationNote, /excluded/i);
  assert.equal(CO.verifyArithmetic(ev, cost, {}, {}).ok, true);
});

test('CrewOptimizer overtime arithmetic avoids double counting and checks independently', () => {
  // 10h continuous driving split with unpaid 30m break in middle -> 10h paid work (8h regular + 2h overtime)
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 11 * H, 'A', 'B'), // 5h = 300m
        makeRun('T2', 'B1', 11 * H + 30 * M, 16 * H + 30 * M, 'B', 'A'), // 5h = 300m
      ],
    },
  ]);
  const cfg = { maxContinuousSec: 360 * M, maxWorkingTimeSec: 720 * M, maxDutySpanSec: 720 * M, breakDurationSec: 30 * M, breakAfterSec: 180 * M, breaksPaid: false };
  const state = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }],
    assignments: { T1: 'D1', T2: 'D1' },
    breaks: [{ id: 'BRK-1', driverId: 'D1', start: 11 * H, end: 11 * H + 30 * M, stopId: 'B', blockId: 'B1', label: 'Break', auto: true }],
    unassignedReasons: {},
    nextBreakSeq: 2,
  };
  const ev = DC.evaluate(state, dayInfo, cfg);
  assert.equal(ev.duties[0].paidWorkSec, 10 * H);

  const lc = { currency: 'EUR', hourlyRate: 40, overtimeThresholdMin: 480, overtimeMultiplier: 1.5, fixedDutyCost: 25, handoverCost: 10 };
  const cost = CO.computeLaborCost(ev, lc, cfg);

  // Hand calculation:
  // Regular: 8h * €40 = €320
  // Overtime: 2h * €40 * 1.5 = €120 (NOT €80 + €120!)
  // Fixed duty: 1 * €25 = €25
  // Handovers: 0 * €10 = €0
  // Total = €465.00
  // Decomposition: base paid = 10h * €40 = €400, OT premium = 2h * €40 * 0.5 = €40, fixed = €25 => €465.00
  assert.equal(cost.totalRegularSec, 8 * H);
  assert.equal(cost.totalOvertimeSec, 2 * H);
  assert.equal(cost.basePaidCost, 400);
  assert.equal(cost.overtimePremium, 40);
  assert.equal(cost.fixedDutyCost, 25);
  assert.equal(cost.handoverCost, 0);
  assert.equal(cost.totalCost, 465);

  const arith = CO.verifyArithmetic(ev, cost, cfg, lc);
  assert.equal(arith.ok, true, arith.errors.join('; '));
});

test('CrewOptimizer is strictly deterministic and never mutates input dayInfo or baseline state', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B'),
        makeRun('T2', 'B1', 8 * H + 10 * M, 10 * H, 'B', 'A'),
        makeRun('T3', 'B1', 10 * H + 40 * M, 12 * H + 40 * M, 'A', 'B'),
        makeRun('T4', 'B1', 12 * H + 50 * M, 14 * H + 50 * M, 'B', 'A'),
      ],
    },
    {
      block: 'B2',
      runs: [
        makeRun('T5', 'B2', 11 * H, 13 * H, 'A', 'B'),
        makeRun('T6', 'B2', 13 * H + 10 * M, 15 * H, 'B', 'A'),
      ],
    },
  ]);
  const base = DC.generateDuties(dayInfo, { allowVehicleChanges: false });
  const snapDay = JSON.stringify(dayInfo);
  const snapBase = JSON.stringify(base);

  const r1 = CO.optimizeDuties({ dayInfo, baselineState: base, laborConfig: { allowVehicleChanges: true } });
  const r2 = CO.optimizeDuties({ dayInfo, baselineState: base, laborConfig: { allowVehicleChanges: true } });

  assert.equal(JSON.stringify(dayInfo), snapDay, 'dayInfo must remain immutable');
  assert.equal(JSON.stringify(base), snapBase, 'baselineState must remain immutable');
  assert.deepEqual(r1.proposalState, r2.proposalState);
  assert.equal(r1.comparison.costAfter.totalCost, r2.comparison.costAfter.totalCost);
  assert.equal(r1.comparison.arithmeticOk, true);
});

test('CrewOptimizer cross-block consolidation reduces duties, idle time, and cost under known transfers only', () => {
  // Two short morning/afternoon blocks at same stop A/B -> greedy without vehicle changes creates 2 duties;
  // with allowVehicleChanges=true, optimizer merges them into 1 legal duty with 1 break!
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 8 * H + 30 * M, 'A', 'B'), // 2h30m
      ],
    },
    {
      block: 'B2',
      runs: [
        makeRun('T2', 'B2', 9 * H + 10 * M, 11 * H + 40 * M, 'B', 'A'), // 2h30m (40m same-stop gap >= 30m break)
      ],
    },
  ]);
  const cfg = { maxContinuousSec: 270 * M, maxWorkingTimeSec: 480 * M, maxDutySpanSec: 600 * M, breakDurationSec: 30 * M, breakAfterSec: 180 * M, minHandoverSec: 5 * M, breaksPaid: false };
  const base = DC.generateDuties(dayInfo, { ...cfg, allowVehicleChanges: false });

  // Without cross-block changes: cannot merge, keeps existing 2 duties
  const noVc = CO.optimizeDuties({ dayInfo, baselineState: base, dutyConfig: cfg, laborConfig: { allowVehicleChanges: false } });
  assert.equal(noVc.improved, false);
  assert.equal(noVc.status, 'no_improvement');
  assert.equal(noVc.proposalEval.stats.driverCount, 2);

  // With cross-block changes (same stop B -> B, 0 travel): merges cleanly to 1 duty!
  const withVc = CO.optimizeDuties({ dayInfo, baselineState: base, dutyConfig: cfg, laborConfig: { allowVehicleChanges: true, fixedDutyCost: 50 } });
  assert.equal(withVc.improved, true);
  assert.equal(withVc.feasibleToApply, true);
  assert.equal(withVc.baselineEval.stats.driverCount, 2);
  assert.equal(withVc.proposalEval.stats.driverCount, 1);
  assert.equal(withVc.proposalEval.stats.coveredTrips, 2);
  assert.equal(withVc.proposalEval.stats.coverageInvariantOk, true);
  assert.equal(withVc.proposalEval.stats.conflictCount, 0);
  assert.equal(withVc.proposalEval.stats.unknownTransferCount, 0);
  assert.equal(withVc.proposalEval.stats.assumptionNoticeCount, 0);
  assert.equal(withVc.proposalEval.stats.breakCount, 1);
  assert.equal(withVc.comparison.arithmeticOk, true);
  assert.ok(withVc.comparison.costAfter.totalCost < withVc.comparison.costBefore.totalCost);
});

test('CrewOptimizer NEVER assumes zero for unknown different-stop transfers and keeps existing plan', () => {
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'X1', 'X2')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 9 * H, 11 * H, 'Y1', 'Y2')] },
  ]);
  const base = DC.generateDuties(dayInfo, { allowVehicleChanges: false });

  // No deadhead or driverTravel for X2 -> Y1: optimizer MUST NOT merge them!
  const res = CO.optimizeDuties({ dayInfo, baselineState: base, dutyConfig: { deadheads: {}, driverTravel: {} }, laborConfig: { allowVehicleChanges: true } });
  assert.equal(res.improved, false);
  assert.equal(res.proposalEval.stats.driverCount, 2);
  assert.equal(res.proposalEval.stats.unknownTransferCount, 0);

  // Explicit driverTravel X2 -> Y1 = 15 min: NOW feasible to merge!
  const resKnown = CO.optimizeDuties({
    dayInfo,
    baselineState: base,
    dutyConfig: { deadheads: {}, driverTravel: { 'X2\nY1': 15 * M } },
    laborConfig: { allowVehicleChanges: true, fixedDutyCost: 50 },
  });
  assert.equal(resKnown.improved, true);
  assert.equal(resKnown.proposalEval.stats.driverCount, 1);
  assert.equal(resKnown.proposalEval.duties[0].driverTravelSec, 15 * M);
  assert.equal(resKnown.comparison.arithmeticOk, true);
});

test('CrewOptimizer flags invalid baselines and unresolved transfers honestly', () => {
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 8 * H, 'S1', 'S2'),
        makeRun('T2', 'B1', 8 * H + 10 * M, 10 * H, 'S3', 'S4'), // unknown S2 -> S3
      ],
    },
  ]);
  const badState = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }],
    assignments: { T1: 'D1', T2: 'D1' },
    breaks: [],
    unassignedReasons: {},
    nextBreakSeq: 1,
  };
  const res = CO.optimizeDuties({ dayInfo, baselineState: badState, dutyConfig: { deadheads: {} } });
  assert.equal(res.comparison.auditBefore.valid, false);
  assert.equal(res.comparison.auditBefore.hasUnresolvedTransfers, true);
  assert.equal(res.baselineEval.stats.unknownTransferCount, 1);
  assert.ok(res.notes.some((n) => /unresolved different-stop transfer/i.test(n)));
});

test('CrewOptimizer preserves within-block DP break optimization and eliminates avoidable stub duties', () => {
  // Single block where greedy inserts break early after T2 (gap 35m), leaving work unbalanced and forcing 2 duties?
  // Here T1 (2h), gap 10m, T2 (2h), gap 35m, T3 (2h), gap 10m, T4 (2h) — fits in 1 duty? 8h driving + 55m gaps = 8h55m > 8h span? Wait: 8h25m paid > 8h.
  // Use slightly shorter trips so greedy's suboptimal break placement forces an extra duty, while DP keeps fewer duties or less paid idle!
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 9 * H + 10 * M, 'A', 'B'),             // 3h10m (190m > breakAfter 180m)
        makeRun('T2', 'B1', 9 * H + 40 * M, 10 * H + 30 * M, 'B', 'A'),   // 50m (gap 30m: greedy inserts break -> 4h total)
        makeRun('T3', 'B1', 11 * H, 13 * H, 'A', 'B'),                    // 2h (gap 30m)
        makeRun('T4', 'B1', 13 * H + 10 * M, 14 * H + 10 * M, 'B', 'A'),  // 1h (gap 10m)
      ],
    },
  ]);
  const cfg = { maxContinuousSec: 270 * M, maxWorkingTimeSec: 480 * M, maxDutySpanSec: 600 * M, breakDurationSec: 30 * M, breakAfterSec: 180 * M, minHandoverSec: 5 * M, breaksPaid: false };
  // Manual baseline with 2 inefficient duties (split after T1, paying extra idle & handover)
  const ineff = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }, { id: 'D2', label: 'Driver 2' }],
    assignments: { T1: 'D1', T2: 'D2', T3: 'D2', T4: 'D2' },
    breaks: [{ id: 'BRK-1', driverId: 'D2', start: 10 * H + 30 * M, end: 11 * H, stopId: 'A', blockId: 'B1', label: 'Break', auto: true }],
    unassignedReasons: {},
    nextBreakSeq: 2,
  };
  const resCost = CO.optimizeDuties({ dayInfo, baselineState: ineff, dutyConfig: cfg, laborConfig: { allowVehicleChanges: false, objective: 'cost_first', fixedDutyCost: 0 } });
  assert.equal(resCost.improved, true);
  assert.equal(resCost.proposalEval.stats.assumptionNoticeCount, 0);
  assert.equal(resCost.proposalEval.stats.coveredTrips, 4);
  assert.equal(resCost.proposalEval.stats.conflictCount, 0);
  assert.equal(resCost.comparison.arithmeticOk, true);
  // Eliminates the break warning & reduces duties 2->1 and handovers 1->0 (paying the 30m gap = +€22.50 vs illegal baseline).
  assert.equal(resCost.proposalEval.stats.driverCount, 1);
  assert.equal(resCost.proposalEval.stats.handoverCount, 0);
  assert.equal(resCost.comparison.costDelta, 22.5);

  // Under duties_first (or with fixedDutyCost: 50), DP merges all 4 trips into 1 legal duty with 0 handovers!
  const resDuty = CO.optimizeDuties({ dayInfo, baselineState: ineff, dutyConfig: cfg, laborConfig: { allowVehicleChanges: false, objective: 'duties_first' } });
  assert.equal(resDuty.improved, true);
  assert.equal(resDuty.proposalEval.stats.driverCount, 1);
  assert.equal(resDuty.proposalEval.stats.handoverCount, 0);
  assert.equal(resDuty.proposalEval.stats.coveredTrips, 4);
  assert.equal(resDuty.proposalEval.stats.conflictCount, 0);
  assert.equal(resDuty.proposalEval.stats.assumptionNoticeCount, 0);
  assert.equal(resDuty.comparison.arithmeticOk, true);
});

test('CrewOptimizer preserves manual breaks and respects prior-day rest constraints', () => {
  const dayInfo = makeDayInfo(20001, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 9 * H, 11 * H, 'B', 'A')] },
  ]);
  // Manual break on D1 at 08:10-08:30
  const baseWithManual = {
    day: 20001,
    drivers: [{ id: 'D1', label: 'Driver 1' }, { id: 'D2', label: 'Driver 2' }],
    assignments: { T1: 'D1', T2: 'D2' },
    breaks: [{ id: 'BRK-99', driverId: 'D1', start: 8 * H + 10 * M, end: 8 * H + 30 * M, stopId: 'B', blockId: 'B1', label: 'Manual coffee', auto: false }],
    unassignedReasons: {},
    nextBreakSeq: 100,
  };
  const res = CO.optimizeDuties({ dayInfo, baselineState: baseWithManual, laborConfig: { allowVehicleChanges: true, preserveManualBreaks: true } });
  // D1 is locked with its manual break, so it stays untouched.
  assert.ok(res.proposalState.breaks.some((b) => b.id === 'BRK-99' && b.label === 'Manual coffee' && b.auto === false));
  assert.equal(res.proposalState.assignments.T1, 'D1');

  // Prior-day rest: D1 ended prev day at 22:00 (only 8h rest before 06:00 < 11h required).
  // D2 ended prev day at 18:00 (12h rest before 06:00 >= 11h required).
  const restDay = makeDayInfo(20001, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 11 * H, 13 * H, 'B', 'A')] },
  ]);
  const restCfg = { minRestSec: 660 * M, priorDutyEndByDriver: { D1: 22 * H, D2: 18 * H } };
  const restBase = {
    day: 20001,
    drivers: [{ id: 'D1', label: 'Driver 1' }, { id: 'D2', label: 'Driver 2' }],
    assignments: { T1: 'D1', T2: 'D2' },
    breaks: [],
    unassignedReasons: {},
    nextBreakSeq: 1,
  };
  const restRes = CO.optimizeDuties({ dayInfo: restDay, baselineState: restBase, dutyConfig: restCfg, laborConfig: { allowVehicleChanges: true, objective: 'duties_first' } });
  assert.equal(restRes.improved, true);
  // Assigns merged duty to D2 (12h rest OK), avoiding D1 (8h rest breach)!
  assert.equal(restRes.proposalEval.stats.assumptionNoticeCount, 0);
  assert.equal(restRes.proposalEval.stats.driverCount, 1);
  assert.equal(restRes.proposalEval.duties[0].id, 'D2');

  // Even under cost_first (fixedDutyCost = 0), optimizer reassigns T1->D2 and T2->D1 to eliminate the rest breach!
  const restSwap = CO.optimizeDuties({ dayInfo: restDay, baselineState: restBase, dutyConfig: restCfg, laborConfig: { allowVehicleChanges: true, objective: 'cost_first' } });
  assert.equal(restSwap.improved, true);
  assert.equal(restSwap.proposalEval.stats.assumptionNoticeCount, 0);
  assert.equal(restSwap.proposalState.assignments.T1, 'D2');
  assert.equal(restSwap.proposalState.assignments.T2, 'D1');
});

test('CrewOptimizer preserves frequency and unblocked trips in unassigned with exact reasons', () => {
  const dayInfo = makeDayInfo(
    20000,
    [
      {
        block: 'B1',
        runs: [
          makeRun('T1', 'B1', 6 * H, 7 * H, 'A', 'B'),
          makeRun('TF', 'B1', 7 * H + 10 * M, 8 * H, 'B', 'A', { frequency: true }),
        ],
      },
    ],
    [makeRun('TU', '', 9 * H, 10 * H, 'A', 'B')]
  );
  const base = DC.generateDuties(dayInfo);
  const res = CO.optimizeDuties({ dayInfo, baselineState: base });
  assert.equal(res.proposalEval.stats.eligibleTrips, 3);
  assert.equal(res.proposalEval.stats.coveredTrips, 1);
  assert.equal(res.proposalEval.stats.unassignedTrips, 2);
  assert.equal(res.proposalEval.stats.coverageInvariantOk, true);
  const reasons = Object.fromEntries(res.proposalEval.unassigned.map((u) => [u.trip.id, u.reason]));
  assert.equal(reasons.TF, 'frequency_trip');
  assert.equal(reasons.TU, 'no_vehicle_block');
});

test('CrewOptimizer comparison reports absolute and percentage changes cleanly across all required metrics', () => {
  // Two trips totaling 175 min driving (<= 180 min breakAfterSec) with 15m same-stop gap -> legal as 1 duty!
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 7 * H + 30 * M, 'A', 'B'), makeRun('T2', 'B1', 7 * H + 45 * M, 9 * H + 10 * M, 'B', 'A')] },
  ]);
  const base = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }, { id: 'D2', label: 'Driver 2' }],
    assignments: { T1: 'D1', T2: 'D2' },
    breaks: [],
    unassignedReasons: {},
    nextBreakSeq: 1,
  };
  const res = CO.optimizeDuties({ dayInfo, baselineState: base, laborConfig: { hourlyRate: 45, objective: 'duties_first', fixedDutyCost: 0, handoverCost: 0 } });
  assert.equal(res.improved, true);
  const keys = res.comparison.rows.map((r) => r.key);
  for (const required of ['duties', 'coverage', 'paid_hours', 'idle_min', 'break_min', 'handovers', 'overtime_hours', 'conflicts', 'unknown_transfers', 'labor_cost']) {
    assert.ok(keys.includes(required), 'missing comparison metric: ' + required);
  }
  const dutiesRow = res.comparison.rows.find((r) => r.key === 'duties');
  assert.equal(dutiesRow.before, 2);
  assert.equal(dutiesRow.after, 1);
  assert.equal(dutiesRow.delta, -1);
  assert.equal(dutiesRow.deltaPct, -50);
  const hoRow = res.comparison.rows.find((r) => r.key === 'handovers');
  assert.equal(hoRow.before, 1);
  assert.equal(hoRow.after, 0);
  assert.equal(hoRow.deltaPct, -100);
  assert.equal(res.comparison.arithmeticOk, true);
});

test('P15.5 preserves default labor config settings and models guarantee top-up + fixed duty + paid/unpaid waiting without double counting', () => {
  const def = CO.normalizeLaborConfig({}, {});
  assert.equal(def.currency, 'EUR');
  assert.equal(def.hourlyRate, 45);
  assert.equal(def.minPaidHoursPerDuty, 0);
  assert.equal(def.waitPaid, true);
  assert.equal(def.fixedDutyCost, 0);
  assert.equal(def.handoverCost, 0);
  assert.equal(def.overtimeThresholdMin, 480);
  assert.equal(def.overtimeMultiplier, 1.5);
  assert.equal(def.allowVehicleChanges, false);
  assert.equal(def.objective, 'cost_first');

  // One duty: 2h driving + 30m wait + 30m unpaid break = 2.5h worked paid (with waitPaid=true).
  // Under 4h min guarantee, €20 fixed, €45/h:
  //   driving = 2h * 45 = €90
  //   paid wait = 0.5h * 45 = €22.50
  //   guarantee top-up = (4 - 2.5) = 1.5h * 45 = €67.50
  //   fixed = €20
  //   total = €200.00 exactly!
  const dayInfo = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 7 * H, 'A', 'B'),
        makeRun('T2', 'B1', 8 * H, 9 * H, 'B', 'A'), // 60m gap: 30m break + 30m wait
      ],
    },
  ]);
  const state = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }],
    assignments: { T1: 'D1', T2: 'D1' },
    breaks: [{ id: 'BRK-1', driverId: 'D1', start: 7 * H, end: 7 * H + 30 * M, stopId: 'B', blockId: 'B1', label: 'Break', auto: true }],
    unassignedReasons: {},
    nextBreakSeq: 2,
  };
  const ev = DC.evaluate(state, dayInfo);
  const lcPaid = { currency: 'EUR', hourlyRate: 45, minPaidHoursPerDuty: 4, fixedDutyCost: 20, waitPaid: true };
  const costPaid = CO.computeLaborCost(ev, lcPaid);
  assert.equal(costPaid.drivingCost, 90);
  assert.equal(costPaid.paidWaitCost, 22.5);
  assert.equal(costPaid.guaranteeTopUpCost, 67.5);
  assert.equal(costPaid.fixedDutyCost, 20);
  assert.equal(costPaid.totalCost, 200);
  assert.equal(costPaid.totalWorkedPaidSec, 2.5 * H);
  assert.equal(costPaid.totalGuaranteeTopUpSec, 1.5 * H);
  assert.equal(costPaid.totalBilledPaidSec, 4 * H);
  assert.equal(CO.verifyArithmetic(ev, costPaid, {}, lcPaid).ok, true);

  // With waitPaid=false: worked paid = 2h driving (€90), unpaid wait = 30m (€0), top-up = 2h (€90), fixed = €20 => still €200!
  const lcUnpaid = { ...lcPaid, waitPaid: false };
  const costUnpaid = CO.computeLaborCost(ev, lcUnpaid);
  assert.equal(costUnpaid.paidWaitCost, 0);
  assert.equal(costUnpaid.totalUnpaidWaitSec, 30 * M);
  assert.equal(costUnpaid.drivingCost, 90);
  assert.equal(costUnpaid.guaranteeTopUpCost, 90);
  assert.equal(costUnpaid.totalCost, 200);
  assert.ok(costUnpaid.staleAssumptions.some((w) => /unpaid/i.test(w)));
  assert.equal(CO.verifyArithmetic(ev, costUnpaid, {}, lcUnpaid).ok, true);
});

test('P15.5 edge cases and stale assumptions: guarantee above OT threshold, zero rate, 1x multiplier', () => {
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B')] }, // 2h worked
  ]);
  const state = DC.generateDuties(dayInfo);
  const ev = DC.evaluate(state, dayInfo);

  // Guarantee (10h) > overtime threshold (8h): top-up (8h) is billed at BASE rate ONLY, never OT premium!
  const lcEdge = { currency: 'EUR', hourlyRate: 40, minPaidHoursPerDuty: 10, overtimeThresholdMin: 480, overtimeMultiplier: 1.5, fixedDutyCost: 15 };
  const costEdge = CO.computeLaborCost(ev, lcEdge);
  assert.equal(costEdge.totalWorkedPaidSec, 2 * H);
  assert.equal(costEdge.totalOvertimeSec, 0);
  assert.equal(costEdge.overtimePremium, 0);
  assert.equal(costEdge.guaranteeTopUpCost, 8 * 40);
  assert.equal(costEdge.totalCost, 2 * 40 + 8 * 40 + 15);
  assert.ok(costEdge.staleAssumptions.some((w) => /exceeds overtime threshold/i.test(w)));
  assert.ok(costEdge.staleAssumptions.some((w) => /exceeds max working time/i.test(w)));
  assert.equal(CO.verifyArithmetic(ev, costEdge, {}, lcEdge).ok, true);

  // Zero hourly rate + 1x OT multiplier
  const lcZero = { currency: 'EUR', hourlyRate: 0, fixedDutyCost: 30, handoverCost: 5, overtimeThresholdMin: 60, overtimeMultiplier: 1 };
  const costZero = CO.computeLaborCost(ev, lcZero);
  assert.equal(costZero.totalCost, 30);
  assert.ok(costZero.staleAssumptions.some((w) => /Hourly rate is 0/i.test(w)));
  assert.ok(costZero.staleAssumptions.some((w) => /multiplier is 1/i.test(w)));
  assert.equal(CO.verifyArithmetic(ev, costZero, {}, lcZero).ok, true);
});

test('P15.5 distinguishes invalid baseline corrections from true feasible cost savings and keeps feasible baseline when no cheaper plan exists', () => {
  // 1. Invalid baseline (missing break on 4h continuous driving) repaired at HIGHER cost -> invalid_baseline_correction, NOT cost_saving!
  const invDay = makeDayInfo(20000, [
    {
      block: 'B1',
      runs: [
        makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B'),
        makeRun('T2', 'B1', 8 * H + 40 * M, 10 * H + 40 * M, 'B', 'A'),
      ],
    },
  ]);
  const invState = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }, { id: 'D2', label: 'Driver 2' }],
    assignments: { T1: 'D1', T2: 'D2' },
    breaks: [],
    unassignedReasons: {},
    nextBreakSeq: 1,
  };
  // Force a single-duty invalid baseline with missing break: driving = 4h > 3h breakAfterSec!
  const invStateSingle = {
    day: 20000,
    drivers: [{ id: 'D1', label: 'Driver 1' }],
    assignments: { T1: 'D1', T2: 'D1' },
    breaks: [],
    unassignedReasons: {},
    nextBreakSeq: 1,
  };
  const cfgInv = { maxContinuousSec: 270 * M, maxWorkingTimeSec: 480 * M, maxDutySpanSec: 600 * M, breakDurationSec: 30 * M, breakAfterSec: 180 * M, breaksPaid: false };
  const repairRes = CO.optimizeDuties({ dayInfo: invDay, baselineState: invStateSingle, dutyConfig: cfgInv, laborConfig: { hourlyRate: 45, minPaidHoursPerDuty: 0, fixedDutyCost: 0 } });
  assert.equal(repairRes.improved, true);
  assert.equal(repairRes.improvementKind, 'invalid_baseline_correction');
  assert.equal(repairRes.isCostSaving, false);
  assert.equal(repairRes.proposalEval.stats.assumptionNoticeCount, 0);
  assert.equal(repairRes.proposalEval.stats.breakCount, 1);
  assert.equal(repairRes.comparison.arithmeticOk, true);

  // 2. Valid 2-duty baseline (4h min + €20 fixed) merged into 1 valid duty -> TRUE cost_saving!
  const savDay = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H + 30 * M, 'A', 'B')] },
    { block: 'B2', runs: [makeRun('T2', 'B2', 9 * H + 5 * M, 11 * H + 35 * M, 'B', 'A')] },
  ]);
  const validTwo = DC.generateDuties(savDay, { ...cfgInv, allowVehicleChanges: false });
  const savRes = CO.optimizeDuties({ dayInfo: savDay, baselineState: validTwo, dutyConfig: cfgInv, laborConfig: { hourlyRate: 45, minPaidHoursPerDuty: 4, fixedDutyCost: 20, allowVehicleChanges: true } });
  assert.equal(savRes.improved, true);
  assert.equal(savRes.improvementKind, 'cost_saving');
  assert.equal(savRes.isCostSaving, true);
  assert.equal(savRes.proposalEval.stats.driverCount, 1);
  assert.ok(savRes.comparison.costAfter.totalCost < savRes.comparison.costBefore.totalCost);
  assert.equal(savRes.comparison.arithmeticOk, true);

  // 3. Re-optimizing the already optimal 1-duty feasible plan keeps baseline unchanged!
  const reopt = CO.optimizeDuties({ dayInfo: savDay, baselineState: savRes.proposalState, dutyConfig: cfgInv, laborConfig: { hourlyRate: 45, minPaidHoursPerDuty: 4, fixedDutyCost: 20, allowVehicleChanges: true } });
  assert.equal(reopt.improved, false);
  assert.equal(reopt.improvementKind, 'kept_baseline');
  assert.equal(reopt.isCostSaving, false);
  assert.equal(reopt.comparison.costDelta, 0);

  // 4. Valid 2-duty plan with 30m+ gap under €45/h, 0h min, €0 fixed (wait costs €2.25 more than keeping separate)
  const keepRes = CO.optimizeDuties({ dayInfo: savDay, baselineState: validTwo, dutyConfig: cfgInv, laborConfig: { hourlyRate: 45, minPaidHoursPerDuty: 0, fixedDutyCost: 0, allowVehicleChanges: true, objective: 'cost_first' } });
  assert.equal(keepRes.improved, false);
  assert.equal(keepRes.improvementKind, 'kept_baseline');
  assert.equal(keepRes.proposalEval.stats.driverCount, 2);
});

test('P15.5 comparison table includes guarantee top-up, billed hours, and stale assumption notes', () => {
  const dayInfo = makeDayInfo(20000, [
    { block: 'B1', runs: [makeRun('T1', 'B1', 6 * H, 8 * H, 'A', 'B')] },
  ]);
  const base = DC.generateDuties(dayInfo);
  const res = CO.optimizeDuties({ dayInfo, baselineState: base, laborConfig: { hourlyRate: 45, minPaidHoursPerDuty: 4, fixedDutyCost: 20 } });
  const keys = res.comparison.rows.map((r) => r.key);
  assert.ok(keys.includes('guarantee_topup_hours'));
  assert.ok(keys.includes('billed_hours'));
  assert.equal(res.comparison.rows.find((r) => r.key === 'guarantee_topup_hours').before, 2);
  assert.equal(res.comparison.rows.find((r) => r.key === 'billed_hours').before, 4);
  assert.equal(res.comparison.costBefore.guaranteeTopUpCost, 90);
  assert.equal(res.comparison.costBefore.fixedDutyCost, 20);
  assert.equal(res.comparison.costBefore.totalCost, 200);
  assert.equal(res.comparison.arithmeticOk, true);
});
