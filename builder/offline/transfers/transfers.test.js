'use strict';
// Deterministic regression tests for P15.3.0 (clustering), P15.3.1 (classification & semantics),
// and P15.3.2 (Transfer Review Center state, rules, overrides, impact simulation and round-trip).
const test = require('node:test');
const assert = require('node:assert/strict');
const TC = require('./transfers-core.js');
const BC = require('../blocks/blocks-core.js');
const DC = require('../duties/duties-core.js');
const SC = require('../scenarios/scenarios-core.js');

const H = 3600, M = 60;

/* ---------- P15.3.0: Stop clustering ---------- */
test('P15.3.0: clusters close paired stops using name, platform, distance, direction & mode while preserving leading zeros', () => {
  const stops = [
    { id: '0872', name: 'Alpha Terminal A', lat: '61.52917', lon: '23.70434', platform: '', parent: '', type: '0' },
    { id: '0873', name: 'Alpha Terminal B', lat: '61.52907', lon: '23.70435', platform: '', parent: '', type: '0' },
    { id: '0099', name: 'Far Depot', lat: '61.50000', lon: '23.70000', platform: '', parent: '', type: '0' },
  ];
  const routes = [{ id: 'R1', short: '1', type: '0' }];
  const trips = [
    { id: 't1', route: 0, direction: '0', stops: [2, 0] },
    { id: 't2', route: 0, direction: '1', stops: [1, 2] },
  ];
  const res = TC.suggestClusters({ stops, trips, routes });
  assert.equal(res.clusters.length, 1);
  const cl = res.clusters[0];
  assert.deepEqual(cl.stopIds, ['0872', '0873']); // Leading zeros strictly preserved
  assert.equal(cl.confidence, 'high');
  assert.equal(cl.requiresReview, true);
  assert.ok(cl.reasons.some((r) => r.includes('same base name')));
  assert.ok(cl.reasons.some((r) => r.includes('distinct platform')));
  assert.ok(cl.reasons.some((r) => r.includes('opposite/complementary directions')));
  assert.ok(cl.reasons.some((r) => r.includes('same mode (tram)')));
  assert.ok(cl.ambiguities.some((a) => a.includes('no parent_station')));
});

test('P15.3.0: parent_station links platforms even with different names; mixed modes lower confidence and explain ambiguity', () => {
  const stops = [
    { id: 'P1', name: 'West Concourse', lat: '60.18794', lon: '24.96320', platform: '13', parent: 'STA1', type: '0' },
    { id: 'P2', name: 'East Concourse', lat: '60.18765', lon: '24.96064', platform: '11', parent: 'STA1', type: '0' },
    { id: 'S1', name: 'Station Hub', lat: '60.18780', lon: '24.96200', platform: '', parent: '', type: '1' },
  ];
  const routes = [{ id: 'T1', type: '0' }, { id: 'B1', type: '3' }];
  const trips = [
    { id: 't1', route: 0, direction: '0', stops: [0] },
    { id: 't2', route: 1, direction: '0', stops: [1] },
  ];
  const res = TC.suggestClusters({ stops, trips, routes });
  assert.equal(res.clusters.length, 1);
  const cl = res.clusters[0];
  assert.deepEqual(cl.stopIds, ['P1', 'P2']); // Station location_type=1 excluded from boarding clusters
  assert.notEqual(cl.confidence, 'high');
  assert.ok(cl.reasons.some((r) => r.includes('same parent_station "STA1"')));
  assert.ok(cl.ambiguities.some((a) => a.includes('mixed modes')));
});

test('P15.3.0: determinism across repeated runs and input ordering', () => {
  const stopsA = [
    { id: '002', name: 'Plaza B', lat: '61.5001', lon: '23.7001', platform: 'B', parent: '', type: '0' },
    { id: '001', name: 'Plaza A', lat: '61.5000', lon: '23.7000', platform: 'A', parent: '', type: '0' },
  ];
  const stopsB = [...stopsA].reverse();
  assert.deepEqual(
    TC.suggestClusters({ stops: stopsA }).clusters,
    TC.suggestClusters({ stops: stopsB }).clusters
  );
});

/* ---------- P15.3.1: Movement classification & semantics ---------- */
test('P15.3.1: distinguishes terminal turnarounds, platform movements, road deadheads, driver walks and depot rules', () => {
  const a = { id: '0872', name: 'Term A', lat: '61.52917', lon: '23.70434', parent: '' };
  const b = { id: '0873', name: 'Term B', lat: '61.52907', lon: '23.70435', parent: '' };
  const c = { id: '0874', name: 'Term C', lat: '61.53060', lon: '23.70435', parent: '' };
  const far1 = { id: '4078', name: 'East End', lat: '61.47064', lon: '23.88871', parent: '' };
  const far2 = { id: '3521', name: 'South End', lat: '61.45520', lon: '23.84900', parent: '' };

  const turn = TC.classifyTransition({ fromStop: a, toStop: b, fromMode: 'tram', toMode: 'tram', actor: 'vehicle', fromDirection: '0', toDirection: '1' });
  assert.equal(turn.movementType, 'terminal_turnaround');
  assert.equal(turn.roadRoutingEligible, false);

  const plat = TC.classifyTransition({ fromStop: a, toStop: c, fromMode: 'bus', toMode: 'bus', actor: 'vehicle', fromDirection: '0', toDirection: '0' });
  assert.equal(plat.movementType, 'platform_movement');
  assert.equal(plat.roadRoutingEligible, false);

  const busRoad = TC.classifyTransition({ fromStop: far1, toStop: far2, fromMode: 'bus', toMode: 'bus', actor: 'vehicle' });
  assert.equal(busRoad.movementType, 'road_deadhead');
  assert.equal(busRoad.roadRoutingEligible, true);

  const tramRoad = TC.classifyTransition({ fromStop: far1, toStop: far2, fromMode: 'tram', toMode: 'tram', actor: 'vehicle' });
  assert.equal(tramRoad.movementType, 'unknown_movement');
  assert.equal(tramRoad.roadRoutingEligible, false);

  const walk = TC.classifyTransition({ fromStop: far1, toStop: far2, fromMode: 'bus', toMode: 'bus', actor: 'driver' });
  assert.equal(walk.movementType, 'driver_walk');
  assert.equal(walk.actor, 'driver');
  assert.equal(walk.roadRoutingEligible, false);

  const depot = TC.classifyTransition({ fromStop: far1, toStop: far2, fromMode: 'bus', toMode: 'bus', isDepot: true });
  assert.equal(depot.movementType, 'depot_rule');
  assert.equal(depot.roadRoutingEligible, false);

  const missingCoords = TC.classifyTransition({ fromStop: { id: 'X', name: 'X', lat: '', lon: '' }, toStop: far1, fromMode: 'bus', toMode: 'bus' });
  assert.equal(missingCoords.movementType, 'unknown_movement');
  assert.equal(missingCoords.roadRoutingEligible, false);
});

/* ---------- P15.3.2: Directed pairs, no inferred zero, override protection, actor & date isolation ---------- */
test('P15.3.2: never infers zero for different stops, keeps reverse directions and actors separate', () => {
  const st0 = TC.emptyState('feedA');
  assert.equal(TC.resolveDuration({ state: st0, fromStopId: 'A', toStopId: 'A' }).seconds, 0);
  assert.equal(TC.resolveDuration({ state: st0, fromStopId: 'A', toStopId: 'B' }).known, false);
  assert.equal(TC.resolveDuration({ state: st0, fromStopId: 'A', toStopId: 'B' }).seconds, null);

  const ap = TC.approvePair(st0, { fromStopId: 'A', toStopId: 'B', actor: 'vehicle', durationSec: 120, simulation: true });
  assert.equal(ap.ok, true);
  assert.equal(TC.resolveDuration({ state: ap.state, fromStopId: 'A', toStopId: 'B', actor: 'vehicle' }).seconds, 120);
  assert.equal(TC.resolveDuration({ state: ap.state, fromStopId: 'A', toStopId: 'B', actor: 'vehicle' }).simulation, true);
  assert.equal(TC.resolveDuration({ state: ap.state, fromStopId: 'A', toStopId: 'B', actor: 'vehicle' }).operatorConfirmed, false);
  assert.equal(TC.resolveDuration({ state: ap.state, fromStopId: 'B', toStopId: 'A', actor: 'vehicle' }).known, false);
  assert.equal(TC.resolveDuration({ state: ap.state, fromStopId: 'A', toStopId: 'B', actor: 'driver' }).known, false);
});

test('P15.3.2: manual override beats rules & matrix import and is never overwritten by bulk approve', () => {
  let st = TC.emptyState('feedA');
  st = TC.approvePair(st, { fromStopId: 'A', toStopId: 'B', actor: 'vehicle', durationSec: 240, manualOverride: true, operatorConfirmed: true }).state;
  st = TC.addOrUpdateRule(st, { fromStopId: 'A', toStopId: 'B', actor: 'vehicle', durationSec: 90, scopeFeed: 'feedA', scopeLine: '1' }).state;

  const r1 = TC.resolveDuration({ state: st, fromStopId: 'A', toStopId: 'B', actor: 'vehicle', feedFingerprint: 'feedA', lineId: '1' });
  assert.equal(r1.seconds, 240);
  assert.equal(r1.protected, true);
  assert.equal(r1.source, 'manual_override');

  const bulk = TC.bulkApprovePairs(st, [{ fromStopId: 'A', toStopId: 'B', actor: 'vehicle', durationSec: 60 }]);
  assert.equal(bulk.applied, 0);
  assert.equal(bulk.skippedProtected, 1);
  assert.equal(TC.resolveDuration({ state: bulk.state, fromStopId: 'A', toStopId: 'B' }).seconds, 240);

  const csv = 'from_stop_id,to_stop_id,distance_km,duration_sec,source\nA,B,1.2,180,ext\nB,A,1.3,200,ext\n';
  const imp = TC.importMatrixIntoState(st, { text: csv, filename: 'm.csv', protectManual: true });
  assert.equal(imp.ok, true);
  assert.equal(imp.skippedManual, 1);
  assert.equal(imp.imported, 1);
  assert.equal(TC.resolveDuration({ state: imp.state, fromStopId: 'A', toStopId: 'B' }).seconds, 240);
  assert.equal(TC.resolveDuration({ state: imp.state, fromStopId: 'B', toStopId: 'A' }).seconds, 200);
});

test('P15.3.2: feed isolation and date-local vs all-dates rule specificity', () => {
  let st = TC.emptyState('feedA');
  st = TC.addOrUpdateRule(st, { fromStopId: 'X', toStopId: 'Y', durationSec: 300, scopeFeed: 'feedA', scopeLine: '10', scopeDates: 'all' }).state;
  st = TC.addOrUpdateRule(st, { fromStopId: 'X', toStopId: 'Y', durationSec: 420, scopeFeed: 'feedA', scopeLine: '10', scopeDates: 'date_local', dateList: ['20270107'] }).state;

  // Same feed, matching date -> date-local wins
  assert.equal(TC.resolveDuration({ state: st, fromStopId: 'X', toStopId: 'Y', feedFingerprint: 'feedA', lineId: '10', dateIso: '20270107' }).seconds, 420);
  // Same feed, different date -> all-dates rule applies
  assert.equal(TC.resolveDuration({ state: st, fromStopId: 'X', toStopId: 'Y', feedFingerprint: 'feedA', lineId: '10', dateIso: '20270108' }).seconds, 300);
  // Different feed -> isolated (unknown!)
  assert.equal(TC.resolveDuration({ state: st, fromStopId: 'X', toStopId: 'Y', feedFingerprint: 'feedB', lineId: '10', dateIso: '20270107' }).known, false);
});

test('P15.3.2: reject leaves duration unresolved; impact simulation catches too-long duration over window without losing trips', () => {
  const dayInfo = {
    day: 20000,
    vehicles: [
      {
        block: 'B1',
        runs: [
          { id: 'T1', route: 0, routeId: '1', direction: '0', service: 'S1', block: 'B1', start: 8 * H, end: 8 * H + 20 * M, rawStart: 8 * H, rawEnd: 8 * H + 20 * M, firstStopId: '0907', lastStopId: '0908' },
          { id: 'T2', route: 0, routeId: '1', direction: '1', service: 'S1', block: 'B1', start: 8 * H + 23 * M, end: 8 * H + 43 * M, rawStart: 8 * H + 23 * M, rawEnd: 8 * H + 43 * M, firstStopId: '0907', lastStopId: '0908' },
        ],
      },
    ],
    unassigned: [],
  };
  const dutyState = DC.generateDuties(dayInfo, {});
  const dutyEval = DC.evaluate(dutyState, dayInfo, {});
  assert.equal(dutyEval.stats.unknownTransferCount, 1);

  // Approve 120s (fits in 180s window)
  const stOk = TC.approvePair(TC.emptyState('f'), { fromStopId: '0908', toStopId: '0907', durationSec: 120, simulation: true }).state;
  const mapsOk = TC.effectiveMaps({ state: stOk, feedFingerprint: 'f' });
  const simOk = TC.simulateImpact({ dayInfo, dutyEval, afterMaps: mapsOk, sourceView: 'duties' });
  assert.equal(simOk.tripsBefore, 2);
  assert.equal(simOk.tripsAfter, 2);
  assert.equal(simOk.lostTrips, 0);
  assert.equal(simOk.unknownBefore, 1);
  assert.equal(simOk.unknownAfter, 0);
  assert.equal(simOk.conflictsAfter, 0);

  // Approve 240s (exceeds 180s window -> must flag conflict, zero hidden!)
  const stBad = TC.approvePair(TC.emptyState('f'), { fromStopId: '0908', toStopId: '0907', durationSec: 240, simulation: true }).state;
  const mapsBad = TC.effectiveMaps({ state: stBad, feedFingerprint: 'f' });
  const simBad = TC.simulateImpact({ dayInfo, dutyEval, afterMaps: mapsBad, sourceView: 'duties' });
  assert.equal(simBad.unknownAfter, 0);
  assert.equal(simBad.conflictsAfter, 1);
  assert.equal(simBad.tooLongCount, 1);
  assert.equal(simBad.lostTrips, 0);

  // Reject keeps unresolved
  const stRej = TC.rejectPair(stOk, { fromStopId: '0908', toStopId: '0907', reason: 'not confirmed' }).state;
  assert.equal(TC.resolveDuration({ state: stRej, fromStopId: '0908', toStopId: '0907' }).status, 'rejected');
  assert.equal(TC.resolveDuration({ state: stRej, fromStopId: '0908', toStopId: '0907' }).known, false);
});

test('P15.3.2: matrix CSV/JSON round-trip stays compatible with P14.1 ScenariosCore parser and neutralizes CSV formulas', () => {
  let st = TC.emptyState('feed1');
  st = TC.approvePair(st, { fromStopId: '0872', toStopId: '0873', actor: 'vehicle', durationSec: 120, notes: '=CMD|calc', manualOverride: true, operatorConfirmed: true }).state;
  st = TC.approvePair(st, { fromStopId: '0908', toStopId: '0907', actor: 'vehicle', durationSec: 120, simulation: true }).state;
  st = TC.addOrUpdateRule(st, { fromStopId: '4078', toStopId: '3521', actor: 'driver', movementType: 'driver_walk', durationSec: 600, scopeFeed: 'feed1', scopeDates: 'date_local', dateList: ['20261214'] }).state;

  const stops = [
    { id: '0872', lat: '61.52917', lon: '23.70434' },
    { id: '0873', lat: '61.52907', lon: '23.70435' },
  ];
  const csv = TC.exportMatrixCsv(st, stops);
  assert.ok(csv.includes("'=CMD|calc"), 'formula prefix must be neutralized');
  // P14.1 parser must read the exported CSV cleanly
  const p14 = SC.parseDeadheadMatrixCsv(csv, 'exported.csv');
  assert.equal(p14.ok, true);
  assert.ok(p14.matrix.rowCount >= 2);

  // Full rules JSON round-trip preserves manual overrides, simulation flags, actor & date scope
  const rulesJson = TC.exportRulesJson(st, 'feed1');
  const reimp = TC.importRulesJson(rulesJson, 'feed1');
  assert.equal(reimp.ok, true);
  assert.equal(reimp.warnings.length, 0);
  assert.equal(TC.resolveDuration({ state: reimp.state, fromStopId: '0872', toStopId: '0873', actor: 'vehicle', feedFingerprint: 'feed1' }).protected, true);
  assert.equal(TC.resolveDuration({ state: reimp.state, fromStopId: '0908', toStopId: '0907', actor: 'vehicle', feedFingerprint: 'feed1' }).simulation, true);
  assert.equal(TC.resolveDuration({ state: reimp.state, fromStopId: '4078', toStopId: '3521', actor: 'driver', feedFingerprint: 'feed1', dateIso: '20261214' }).seconds, 600);
  assert.equal(TC.resolveDuration({ state: reimp.state, fromStopId: '4078', toStopId: '3521', actor: 'driver', feedFingerprint: 'feed1', dateIso: '20261215' }).known, false);

  // Feed drift warning
  const drift = TC.importRulesJson(rulesJson, 'feed2');
  assert.equal(drift.ok, true);
  assert.equal(drift.warnings.length, 1);

  // Prototype pollution guard
  assert.equal(TC.importRulesJson('{"schema":"transitlens-transfer-rules","version":1,"__proto__":{"x":1}}', 'feed1').ok, false);
});
