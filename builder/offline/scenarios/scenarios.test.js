'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const SC = require('./scenarios-core.js');
const TC = require('../times/times-core.js');

function makeFixture() {
  const stops = [
    { id: 'S1', name: 'Central', lat: 52.2297, lon: 21.0122 },
    { id: 'S2', name: 'North Square', lat: 52.2387, lon: 21.0122 },
  ];
  const routes = [{ id: 'R1', short: '1', long: 'Central - North', type: 3 }];
  const dayWk = 20454; // 2026-01-01
  const dayHol = 20455;
  const days = new Map([
    ['WK', new Set([dayWk])],
    ['HOL', new Set([dayHol])],
  ]);

  const mkTrip = (id, service, dir, startSec, endSec, block, stopSeq, distanceKm) => ({
    id,
    route: 0,
    service,
    direction: String(dir),
    dir,
    block,
    headsign: dir === 0 ? 'North Square' : 'Central',
    stops: stopSeq,
    arr: [startSec, endSec],
    dep: [startSec, endSec],
    refs: [],
    frequency: false,
    shape: distanceKm !== undefined ? ('SH_' + id) : '',
    distanceKm,
  });

  const trips = [
    // Outbound (S1 -> S2), 15-min headway, 3 trips
    mkTrip('T1', 'WK', 0, 8 * 3600, 8 * 3600 + 600, 'B1', [0, 1], 10),
    mkTrip('T2', 'WK', 0, 8 * 3600 + 900, 8 * 3600 + 1500, 'B2', [0, 1], 10),
    mkTrip('T3', 'WK', 0, 8 * 3600 + 1800, 8 * 3600 + 2400, 'B1', [0, 1], 10),
    // Inbound (S2 -> S1), 15-min headway, 2 trips
    mkTrip('T4', 'WK', 1, 8 * 3600 + 900, 8 * 3600 + 1500, 'B1', [1, 0], 10),
    mkTrip('T5', 'WK', 1, 8 * 3600 + 1800, 8 * 3600 + 2400, 'B2', [1, 0], 10),
    // Overnight trip past 24:00
    mkTrip('T6', 'WK', 0, 23 * 3600 + 3000, 24 * 3600 + 600, 'B1', [0, 1], 10),
    // Holiday-only trip (must NOT leak into WK day)
    mkTrip('H1', 'HOL', 0, 10 * 3600, 10 * 3600 + 600, 'BH', [0, 1], 10),
  ];

  const outTrips = trips.filter((t) => t.dir === 0);
  const inTrips = trips.filter((t) => t.dir === 1);
  const groups = [
    { key: 'out', stops: [0, 1], headsigns: ['North Square'], trips: outTrips, byId: new Map(outTrips.map((t) => [t.id, t])), rows: new Map(outTrips.map((t) => [t.id, [0, 1]])) },
    { key: 'in', stops: [1, 0], headsigns: ['Central'], trips: inTrips, byId: new Map(inTrips.map((t) => [t.id, t])), rows: new Map(inTrips.map((t) => [t.id, [0, 1]])) },
  ];

  return { stops, routes, trips, groups, days, dayWk, dayHol };
}

test('createProject freezes immutable baseline and protects it from edit/rename/delete', () => {
  const project = SC.createProject({
    feedMeta: { name: 'test.zip', fingerprint: 'fp1', range: [20454, 20455], routeCount: 1 },
    lineId: 'R1',
    day: 20454,
    initialEdit: TC.start(),
  });
  assert.equal(project.schema, SC.PROJECT_SCHEMA);
  assert.equal(project.version, SC.PROJECT_VERSION);
  assert.equal(project.scenarios.length, 1);
  assert.equal(project.scenarios[0].immutable, true);

  assert.equal(SC.updateScenarioEdit(project, 'baseline', { trips: { T1: { rows: [[1, 1]], manual: true } }, blocks: {}, made: [], count: 0 }).ok, false);
  assert.equal(SC.renameScenario(project, 'baseline', 'New Name').ok, false);
  assert.equal(SC.deleteScenario(project, 'baseline').ok, false);
});

test('cloning creates independent A/B variants; editing A never mutates Baseline or B', () => {
  let project = SC.createProject({
    feedMeta: { name: 'test.zip', fingerprint: 'fp1', range: [20454, 20455], routeCount: 1 },
    lineId: 'R1',
    day: 20454,
    initialEdit: TC.start(),
  });
  const cA = SC.cloneScenario(project, 'baseline', 'Variant A');
  assert.equal(cA.ok, true);
  project = cA.project;

  const cB = SC.cloneScenario(project, 'baseline', 'Variant B');
  assert.equal(cB.ok, true);
  project = cB.project;

  // Duplicate name refused (case-insensitive)
  assert.equal(SC.cloneScenario(project, 'baseline', 'variant a').ok, false);

  const editedA = { trips: { T1: { arr: [28860, 29460], dep: [28860, 29460], how: ['hand', 'hand'], pct: 100, dwell: {} } }, blocks: {}, made: [], count: 0 };
  const upd = SC.updateScenarioEdit(project, cA.scenario.id, editedA);
  assert.equal(upd.ok, true);
  project = upd.project;

  // Mutating original object after update must not leak into project state
  editedA.trips.T1.dep[0] = 99999;
  assert.equal(SC.getScenario(project, cA.scenario.id).edit.trips.T1.dep[0], 28860);
  assert.equal(Object.keys(SC.getScenario(project, 'baseline').edit.trips).length, 0);
  assert.equal(Object.keys(SC.getScenario(project, cB.scenario.id).edit.trips).length, 0);
});

test('known fixture calculations: trips, directional headways, overnight, service km, deadhead, operating cost', () => {
  const f = makeFixture();
  const baseEdit = TC.start();
  const costConfig = {
    currency: 'EUR',
    distanceUnit: 'km',
    costPerServiceKm: 4.0,
    costPerDeadheadKm: 2.0,
    costPerVehicleHour: 50.0,
    costPerVehicleDay: 100.0,
    deadheadSpeedKmh: 20,
  };

  // B1: T1(08:00-08:10, S1->S2) -> T4(08:15-08:25, S2->S1) -> T3(08:30-08:40, S1->S2) -> T6(23:50-24:10, S1->S2)
  // Notice T3 ends at S2 and T6 starts at S1 -> configure explicit deadhead 600s for S2->S1!
  const metrics = SC.computeScenarioMetrics({
    edit: baseEdit,
    groups: f.groups,
    allTrips: f.trips,
    mates: [],
    days: f.days,
    day: f.dayWk,
    scope: new Set([f.dayWk]),
    stops: f.stops,
    routes: f.routes,
    blkCfg: { minLayover: 300, deadheads: { 'S2\nS1': 600 }, deadheadDistances: { 'S2\nS1': 5 } },
    costConfig,
  });

  // 6 WK trips (H1 on holiday date MUST NOT be counted!)
  assert.equal(metrics.scheduledTrips.value, 6);
  assert.equal(metrics.scheduledTrips.overnightCount, 1);
  assert.equal(metrics.feasible, true);
  assert.equal(metrics.vehicles.value, 2);
  assert.equal(metrics.vehicles.status, 'exact');

  // Outbound has T1, T2, T3, T6 -> 4 trips
  const outDir = metrics.directions.find((d) => d.key === 'out');
  assert.equal(outDir.tripCount, 4);
  assert.equal(outDir.headwayMinSec, 900);

  // Inbound has T4, T5 -> 2 trips, 15 min headway
  const inDir = metrics.directions.find((d) => d.key === 'in');
  assert.equal(inDir.tripCount, 2);
  assert.equal(inDir.headwayAvgSec, 900);

  // Service km = 6 trips * 10 km = 60 km (gtfs_dist, never claiming road odometer exact)
  assert.equal(metrics.serviceKm.value, 60);
  assert.equal(metrics.serviceKm.status, 'gtfs_dist');

  // Deadhead km = 5 km explicit (T3 S2 -> T6 S1)
  assert.equal(metrics.deadheadKm.value, 5);
  assert.equal(metrics.deadheadKm.status, 'exact');

  // Operating cost = 60*4 + 5*2 + rawVehicleHours*50 + 2*100 (modeled, never accounting exact)
  const expected = SC.roundCents(
    SC.roundCents(60 * 4) +
    SC.roundCents(5 * 2) +
    SC.roundCents((metrics.timeBreakdown.paidSec / 3600) * 50) +
    SC.roundCents(2 * 100)
  );
  assert.equal(metrics.operatingCost.value, expected);
  assert.equal(metrics.operatingCost.status, 'modeled');
  assert.equal(metrics.operatingCost.currency, 'EUR');
});

test('never presents unknown transfers, missing coordinates, or conflicts as exact totals or exact deltas', () => {
  const f = makeFixture();
  // 1. Unknown transfer (S2|S1 deadhead NOT configured)
  const unk = SC.computeScenarioMetrics({
    edit: TC.start(),
    groups: f.groups,
    allTrips: f.trips,
    mates: [],
    days: f.days,
    day: f.dayWk,
    scope: new Set([f.dayWk]),
    stops: f.stops,
    routes: f.routes,
    blkCfg: { minLayover: 300, deadheads: {} },
  });
  assert.equal(unk.feasible, false);
  assert.equal(unk.deadheadKm.value, null);
  assert.equal(unk.deadheadKm.status, 'unknown');
  assert.equal(unk.operatingCost.value, null);

  // 2. Missing stop coordinates + no shape distance -> incomplete serviceKm & operatingCost
  const noCoords = f.stops.map((s) => ({ ...s, lat: undefined, lon: undefined }));
  const noDistTrips = f.trips.map((t) => ({ ...t, distanceKm: undefined, shape: '' }));
  const inc = SC.computeScenarioMetrics({
    edit: TC.start(),
    groups: [{ ...f.groups[0], trips: noDistTrips.filter((t) => t.dir === 0) }],
    allTrips: noDistTrips,
    mates: [],
    days: f.days,
    day: f.dayWk,
    scope: new Set([f.dayWk]),
    stops: noCoords,
    routes: f.routes,
    blkCfg: { minLayover: 300, deadheads: { 'S2\nS1': 600 } },
  });
  assert.equal(inc.serviceKm.value, null);
  assert.equal(inc.serviceKm.status, 'incomplete');
  assert.equal(inc.operatingCost.value, null);

  // 3. Delta between exact and unavailable MUST be null/unavailable
  const exact = SC.computeScenarioMetrics({
    edit: TC.start(),
    groups: f.groups,
    allTrips: f.trips,
    mates: [],
    days: f.days,
    day: f.dayWk,
    scope: new Set([f.dayWk]),
    stops: f.stops,
    routes: f.routes,
    blkCfg: { minLayover: 300, deadheads: { 'S2\nS1': 600 }, deadheadDistances: { 'S2\nS1': 5 } },
  });
  const cmp = SC.compareMetrics(exact, unk);
  assert.equal(cmp.deltas.operatingCost.delta, null);
  assert.equal(cmp.deltas.operatingCost.status, 'unavailable');
  assert.equal(cmp.deltas.deadheadKm.delta, null);
});

test('project save/reopen round-trip and malformed input validation', () => {
  let project = SC.createProject({
    feedMeta: { name: 'nysse.zip', fingerprint: 'abc|1|2', range: [20454, 20460], routeCount: 1 },
    lineId: 'R1',
    day: 20454,
    initialEdit: TC.start(),
  });
  project = SC.cloneScenario(project, 'baseline', 'Variant A').project;
  const saved = SC.serializeProject(project);
  const reopened = SC.parseAndValidateProject(saved, { fingerprint: 'abc|1|2' });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.warnings.length, 0);
  assert.equal(reopened.project.scenarios.length, 2);

  // Different feed fingerprint warns
  const mismatch = SC.parseAndValidateProject(saved, { fingerprint: 'other|2|9' });
  assert.equal(mismatch.ok, true);
  assert.ok(mismatch.warnings.length >= 1);

  // Malformed cases MUST be rejected
  assert.equal(SC.parseAndValidateProject('', null).ok, false);
  assert.equal(SC.parseAndValidateProject('{not json', null).ok, false);
  assert.equal(SC.parseAndValidateProject('[]', null).ok, false);
  assert.equal(SC.parseAndValidateProject(JSON.stringify({ schema: 'wrong', version: 1, scenarios: [] }), null).ok, false);
  assert.equal(SC.parseAndValidateProject(JSON.stringify({ ...JSON.parse(saved), version: 99 }), null).ok, false);
  assert.equal(SC.parseAndValidateProject('{"__proto__":{"polluted":true}}', null).ok, false);

  // Missing immutable baseline rejected
  const noBase = JSON.parse(saved);
  noBase.scenarios.forEach((s) => { s.immutable = false; });
  assert.equal(SC.parseAndValidateProject(JSON.stringify(noBase), null).ok, false);

  // Negative cost rejected
  const negCost = JSON.parse(saved);
  negCost.costConfig.costPerServiceKm = -1;
  assert.equal(SC.parseAndValidateProject(JSON.stringify(negCost), null).ok, false);

  // Duplicate scenario IDs rejected
  const dupId = JSON.parse(saved);
  dupId.scenarios[1].id = dupId.scenarios[0].id;
  assert.equal(SC.parseAndValidateProject(JSON.stringify(dupId), null).ok, false);
});

test('XLSX formula safety neutralizes leading formula characters and preserves missing values as N/A', () => {
  assert.equal(SC.safeXlsxText('=SUM(A1:A2)'), "'=SUM(A1:A2)");
  assert.equal(SC.safeXlsxText('+cmd|/C calc'), "'+cmd|/C calc");
  assert.equal(SC.safeXlsxText('-1+2'), "'-1+2");
  assert.equal(SC.safeXlsxText('@malicious'), "'@malicious");
  assert.equal(SC.safeXlsxText('  =1+1'), "'  =1+1");
  assert.equal(SC.safeXlsxText('Normal Route 5'), 'Normal Route 5');

  const f = makeFixture();
  const mA = SC.computeScenarioMetrics({
    edit: TC.start(),
    groups: f.groups,
    allTrips: f.trips,
    mates: [],
    days: f.days,
    day: f.dayWk,
    scope: new Set([f.dayWk]),
    stops: f.stops,
    routes: f.routes,
    blkCfg: { minLayover: 300, deadheads: {} },
  });
  const cmp = SC.compareMetrics(mA, mA);
  const { files } = SC.buildScenarioWorkbookFiles(cmp, {
    feed: { name: '=EVIL()' },
    lineId: 'R1',
    scenarios: [{ id: 'baseline', name: '+Formula', immutable: true, edit: TC.start() }],
  }, { nameA: '=BAD()', nameB: '@WORSE()', feedName: '=EVIL()', lineLabel: 'R1', dateLabel: '2026-01-01' });

  const sheet1 = files['xl/worksheets/sheet1.xml'];
  assert.ok(sheet1.includes('&apos;=BAD()'), 'Formula injection in header must be neutralized');
  assert.ok(sheet1.includes('&apos;@WORSE()'), 'Formula injection in header must be neutralized');
  assert.ok(sheet1.includes('&apos;=EVIL()'), 'Formula injection in feed name must be neutralized');
  assert.ok(sheet1.includes('N/A'), 'Unavailable values must be N/A, never zero');
  assert.ok(files['[Content_Types].xml']);
  assert.ok(files['xl/workbook.xml']);
});

test('printable HTML report escapes user-supplied HTML/script content', () => {
  const f = makeFixture();
  const mA = SC.computeScenarioMetrics({
    edit: TC.start(),
    groups: f.groups,
    allTrips: f.trips,
    mates: [],
    days: f.days,
    day: f.dayWk,
    scope: new Set([f.dayWk]),
    stops: f.stops,
    routes: f.routes,
    blkCfg: { minLayover: 300, deadheads: { 'S2\nS1': 600 }, deadheadDistances: { 'S2\nS1': 5 } },
  });
  const html = SC.buildPrintableReportHtml(SC.compareMetrics(mA, mA), { feed: { name: '<script>alert(1)</script>' } }, {
    nameA: '<b>Baseline</b>',
    nameB: 'Variant <img src=x onerror=alert(1)>',
    lineLabel: 'R1',
    dateLabel: '2026-01-01',
  });
  assert.ok(!html.includes('<script>alert(1)</script>'));
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('Delta (Variant &lt;img src=x onerror=alert(1)&gt; − &lt;b&gt;Baseline&lt;/b&gt;)'));
});

test('P14.1: shape_dist_traveled requires explicit unit and rejects decreasing/partial values', () => {
  assert.equal(SC.shapeDistSpanKm([0, 5, 10], 'unknown'), null);
  assert.equal(SC.shapeDistSpanKm([0, 5, 10], 'km'), 10);
  assert.equal(SC.shapeDistSpanKm([0, 5000, 10000], 'm'), 10);
  assert.ok(Math.abs(SC.shapeDistSpanKm([0, 1], 'mi') - 1.609344) < 1e-6);
  assert.equal(SC.shapeDistSpanKm([0, 6, 4], 'km'), null); // decreasing
  assert.equal(SC.shapeDistSpanKm([0, '', 10], 'km'), null); // partial coverage

  const stops = [
    { id: '0008', name: 'Keskustori I', lat: '61.4981', lon: '23.7609' },
    { id: '1020', name: 'Lentavanniemi C', lat: '61.5190', lon: '23.6880' },
  ];
  const tripWithDist = { id: 'T1', stops: [0, 1], dist: ['0', '9610'], shape: 'S1' };
  const shapes = new Map([['S1', [
    { lat: '61.4981', lon: '23.7609', order: 1 },
    { lat: '61.5100', lon: '23.7200', order: 2 },
    { lat: '61.5190', lon: '23.6880', order: 3 },
  ]]]);

  // unknown unit -> ignores shape_dist_traveled, uses matched shape_geometry (NOT stop estimate, NOT exact odometer)
  const gRes = SC.tripDistanceKm({ id: 'T1', trip: tripWithDist }, stops, shapes, 'unknown');
  assert.equal(gRes.source, 'shape_geometry');
  assert.equal(gRes.status, 'geometry');

  // explicit m -> uses shape_dist_traveled = 9.61 km (gtfs_dist)
  const dRes = SC.tripDistanceKm({ id: 'T1', trip: tripWithDist }, stops, shapes, 'm');
  assert.equal(dRes.source, 'shape_dist_traveled');
  assert.equal(dRes.status, 'gtfs_dist');
  assert.ok(Math.abs(dRes.km - 9.61) < 1e-6);
});

test('P14.1: directed deadhead CSV/JSON matrix preserves leading zeros, rejects conflicts, and flags infeasible gaps', () => {
  const csv = [
    'from_stop_id,to_stop_id,distance_km,duration_sec,source,notes',
    '0008,1020,9.61,1020,nysse_shape_proxy,Directed 0008->1020',
    '1020,0008,9.71,1080,nysse_shape_proxy,Directed 1020->0008',
  ].join('\n');
  const parsed = SC.parseDeadheadMatrixCsv(csv, 'matrix.csv');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.matrix.rowCount, 2);
  assert.equal(parsed.matrix.entries[SC.matrixKey('0008', '1020')].distanceKm, 9.61);
  assert.equal(parsed.matrix.entries[SC.matrixKey('1020', '0008')].distanceKm, 9.71);

  // Conflicting duplicate directed pair rejected
  const badDup = csv + '\n0008,1020,12.0,1020,other,conflict';
  assert.equal(SC.parseDeadheadMatrixCsv(badDup, 'bad.csv').ok, false);
  // Missing required column rejected
  assert.equal(SC.parseDeadheadMatrixCsv('from_stop_id,to_stop_id\n0008,1020', 'bad.csv').ok, false);
  // Negative distance rejected
  assert.equal(SC.parseDeadheadMatrixCsv('from_stop_id,to_stop_id,distance_km,duration_sec\n0008,1020,-1,60', 'bad.csv').ok, false);

  // Test non-zero directed deadhead + paid vehicle time (NO double counting)
  const stops = [
    { id: '0008', name: 'Keskustori I', lat: '61.4981', lon: '23.7609' },
    { id: '1020', name: 'Lentavanniemi C', lat: '61.5190', lon: '23.6880' },
  ];
  const routes = [{ id: '20', short: '20', long: 'Test', type: 3 }];
  const day = 20824;
  const days = new Map([['WK', new Set([day])]]);
  // Two outbound trips on SAME block B1 -> requires deadhead 1020 -> 0008 between them!
  const t1 = { id: 'T1', route: 0, service: 'WK', direction: '0', dir: 0, block: 'B1', headsign: 'L', stops: [0, 1], arr: [3600, 4620], dep: [3600, 4620], refs: [], frequency: false, shape: '', distanceKm: 9.61 };
  const t2 = { id: 'T2', route: 0, service: 'WK', direction: '0', dir: 0, block: 'B1', headsign: 'L', stops: [0, 1], arr: [6000, 7020], dep: [6000, 7020], refs: [], frequency: false, shape: '', distanceKm: 9.61 };
  const trips = [t1, t2];
  const groups = [{ key: 'out', stops: [0, 1], headsigns: ['L'], trips, byId: new Map(trips.map((t) => [t.id, t])), rows: new Map(trips.map((t) => [t.id, [0, 1]])) }];

  // Gap = 6000 - 4620 = 1380 s. Matrix 1020->0008 duration = 1080 s, minLayover = 300 s -> layover = 300 s (EXACT BOUNDARY!)
  const okMetrics = SC.computeScenarioMetrics({
    edit: TC.start(), groups, allTrips: trips, mates: [], days, day, scope: new Set([day]), stops, routes,
    blkCfg: { minLayover: 300, deadheads: {} },
    deadheadMatrix: parsed.matrix,
  });
  assert.equal(okMetrics.feasible, true);
  assert.equal(okMetrics.deadheadKm.value, 9.71);
  assert.equal(okMetrics.deadheadKm.source, 'routed_matrix');
  assert.equal(okMetrics.deadheadKm.status, 'matrix');
  // No double counting: revenue + deadhead + layover === paidSec
  const tb = okMetrics.timeBreakdown;
  assert.equal(tb.revenueSec + tb.deadheadSec + tb.layoverSec, tb.paidSec);
  assert.equal(tb.deadheadSec, 1080);
  assert.equal(tb.layoverSec, 300);

  // Matrix duration exceeding available gap -> MUST be infeasible, zero bogus saving!
  const tooSlow = SC.parseDeadheadMatrixCsv('from_stop_id,to_stop_id,distance_km,duration_sec,source\n1020,0008,9.71,1500,too_slow', 'slow.csv');
  const badMetrics = SC.computeScenarioMetrics({
    edit: TC.start(), groups, allTrips: trips, mates: [], days, day, scope: new Set([day]), stops, routes,
    blkCfg: { minLayover: 300, deadheads: {} },
    deadheadMatrix: tooSlow.matrix,
  });
  assert.equal(badMetrics.feasible, false);
  assert.equal(badMetrics.operatingCost.value, null);
  assert.equal(badMetrics.deadheadKm.value, null);
  assert.equal(badMetrics.deadheadKm.status, 'infeasible');

  // Round-trip save/reopen preserves deadheadMatrix AND backward-compat v1 without matrix works!
  let proj = SC.createProject({ feedMeta: { name: 't.zip', fingerprint: 'f' }, lineId: '20', day, initialEdit: TC.start() });
  proj = { ...proj, deadheadMatrix: parsed.matrix };
  const reopened = SC.parseAndValidateProject(SC.serializeProject(proj), { fingerprint: 'f' });
  assert.equal(reopened.ok, true);
  assert.equal(reopened.project.deadheadMatrix.rowCount, 2);
});

test('P14.1 rounding regression: raw seconds and raw km rounded half-up once per monetary component', () => {
  // Exact Nysse line 20 block spans: 73650 s (2001) + 6480 s (2002) = 80130 s
  assert.equal(SC.roundCents((80130 / 3600) * 45), 1001.63);
  assert.equal(SC.roundCents(-1001.625), -1001.63);
  assert.equal(SC.roundCents(96.5725 * 3.5), 338);

  const stops = [
    { id: '0008', name: 'Keskustori I', lat: '61.4981', lon: '23.7609' },
    { id: '1020', name: 'Lentavanniemi C', lat: '61.5190', lon: '23.6880' },
  ];
  const routes = [{ id: '20', short: '20', long: 'Test', type: 3 }];
  const day = 20824;
  const days = new Map([['WK', new Set([day])]]);
  // Two blocks matching exact Nysse spans: B1 = 73650 s, B2 = 6480 s -> total 80130 s (22.258333... h)
  const mk = (id, blk, s, e, dist) => ({
    id, route: 0, service: 'WK', direction: '0', dir: 0, block: blk, headsign: 'L',
    stops: [0, 1], arr: [s, e], dep: [s, e], refs: [], frequency: false, shape: '', distanceKm: dist,
  });
  const trips = [
    mk('T1', '2001', 14400, 14400 + 73650, 48.28625),
    mk('T2', '2002', 14400, 14400 + 6480, 48.28625),
  ];
  const groups = [{ key: 'out', stops: [0, 1], headsigns: ['L'], trips, byId: new Map(trips.map((t) => [t.id, t])), rows: new Map(trips.map((t) => [t.id, [0, 1]])) }];
  const m = SC.computeScenarioMetrics({
    edit: TC.start(), groups, allTrips: trips, mates: [], days, day, scope: new Set([day]), stops, routes,
    blkCfg: { minLayover: 300, deadheads: {} },
    costConfig: { currency: 'EUR', distanceUnit: 'km', costPerServiceKm: 3.5, costPerDeadheadKm: 1.8, costPerVehicleHour: 45, costPerVehicleDay: 120, deadheadSpeedKmh: 25 },
  });
  assert.equal(m.timeBreakdown.paidSec, 80130);
  assert.equal(m.operatingCost.breakdown.paidVehicleHoursCost, 1001.63);
  assert.equal(m.operatingCost.breakdown.serviceCost, 338);
  assert.equal(m.operatingCost.breakdown.vehicleFixedCost, 240);
  assert.equal(m.operatingCost.value, 1579.63);
  assert.equal(
    SC.roundCents(
      m.operatingCost.breakdown.serviceCost +
      m.operatingCost.breakdown.deadheadCost +
      m.operatingCost.breakdown.paidVehicleHoursCost +
      m.operatingCost.breakdown.vehicleFixedCost
    ),
    m.operatingCost.value
  );

  // Full raw OSRM precision preserved in deadhead matrix (no premature per-link round2!)
  const rawCsv = [
    'from_stop_id,to_stop_id,distance_km,duration_sec,source',
    '3521,4078,3.7471,470,osrm_driving',
    '4078,3521,3.7150,473,osrm_driving',
  ].join('\n');
  const mat = SC.parseDeadheadMatrixCsv(rawCsv, 'osrm.csv');
  assert.equal(mat.ok, true);
  assert.equal(mat.matrix.entries[SC.matrixKey('3521', '4078')].distanceKm, 3.7471);
  assert.equal(mat.matrix.entries[SC.matrixKey('4078', '3521')].distanceKm, 3.715);
  const rawSum = 2 * 3.7471 + 3.715;
  assert.ok(Math.abs(rawSum - 11.2092) < 1e-9);
  assert.equal(SC.roundCents(rawSum * 1.8), 20.18);
  assert.equal(SC.roundCents(259.07 + 20.18 + 741.75 + 240), 1261);
});

test('P14.2: ScenariosRouting deduplicates, skips manual/missing coords, caches, preserves raw precision, handles partial errors and cancel', async () => {
  const SR = require('./scenarios-routing.js');
  const stops = [
    { id: '3521', name: 'Hervanta', lat: '61.45519996', lon: '23.84900227' },
    { id: '4078', name: 'Kaukajarvi', lat: '61.47063999', lon: '23.88871' },
    { id: '9999', name: 'NoCoords', lat: '', lon: '' },
  ];
  const collected = SR.collectMissingDirectedPairs({
    metricsList: [
      { unknownPairs: [{ fromStopId: '3521', toStopId: '4078' }, { fromStopId: '4078', toStopId: '3521' }, { fromStopId: '3521', toStopId: '9999' }] },
      { unknownPairs: [{ fromStopId: '3521', toStopId: '4078' }] }, // duplicate across compared scenario
    ],
    stops,
    deadheadMatrix: null,
    blkCfg: { deadheads: {} },
  });
  assert.equal(collected.routable.length, 2);
  assert.equal(collected.skippedMissingCoords.length, 1);

  // Manual override MUST be skipped
  const withManual = SR.collectMissingDirectedPairs({
    metricsList: [{ unknownPairs: [{ fromStopId: '3521', toStopId: '4078' }, { fromStopId: '4078', toStopId: '3521' }] }],
    stops,
    deadheadMatrix: null,
    blkCfg: { deadheads: { [SC.matrixKey('3521', '4078')]: 500 } },
  });
  assert.equal(withManual.routable.length, 1);
  assert.equal(withManual.routable[0].fromStopId, '4078');

  // Partial failure + raw precision + session cache
  let calls = 0;
  const cache = new Map();
  const fakeFetch = async (url) => {
    calls++;
    assert.ok(url.startsWith(SR.OSRM_ORIGIN + SR.OSRM_PATH));
    if (calls === 2) return { ok: false, status: 503 };
    return {
      ok: true,
      json: async () => ({ code: 'Ok', routes: [{ distance: 3747.1, duration: 469.7 }] }),
    };
  };
  const res = await SR.routeMissingPairs({
    pairs: collected.routable,
    fetchImpl: fakeFetch,
    cache,
    minIntervalMs: 0,
    nowDate: '2026-12-29',
  });
  assert.equal(res.succeeded.length, 1);
  assert.equal(res.succeeded[0].distance_km, 3.7471);
  assert.equal(res.succeeded[0].duration_sec, 470);
  assert.equal(res.failed.length, 1);

  // Second run hits session cache for the succeeded pair (no duplicate network call!)
  const res2 = await SR.routeMissingPairs({
    pairs: [collected.routable[0]],
    fetchImpl: async () => { throw new Error('Should have hit cache!'); },
    cache,
    minIntervalMs: 0,
  });
  assert.equal(res2.succeeded.length, 1);
  assert.equal(res2.succeeded[0].cached, true);

  // Cancel before start aborts cleanly
  const ctrl = new AbortController();
  ctrl.abort();
  const resAbort = await SR.routeMissingPairs({ pairs: collected.routable, fetchImpl: fakeFetch, signal: ctrl.signal, minIntervalMs: 0 });
  assert.equal(resAbort.cancelled, true);
  assert.equal(resAbort.succeeded.length, 0);

  // Merge never overwrites manual/existing matrix entry
  const existing = SC.validateDeadheadMatrix({ rows: [{ from_stop_id: '3521', to_stop_id: '4078', distance_km: 5.5, duration_sec: 900, source: 'manual' }] }).matrix;
  const merged = SR.mergeRoutedRowsIntoMatrix(existing, res.succeeded, 'osrm');
  assert.equal(merged.ok, true);
  assert.equal(merged.matrix.entries[SC.matrixKey('3521', '4078')].distanceKm, 5.5);

  // Negative tests: reject out-of-range lat/lon and null/empty/non-number response fields
  const badCoords = SR.collectMissingDirectedPairs({
    metricsList: [{ unknownPairs: [{ fromStopId: 'BAD_LAT', toStopId: '3521' }, { fromStopId: 'BAD_LON', toStopId: '3521' }] }],
    stops: [
      { id: '3521', name: 'Hervanta', lat: '61.4552', lon: '23.8490' },
      { id: 'BAD_LAT', name: 'BadLat', lat: '95', lon: '23.8' },
      { id: 'BAD_LON', name: 'BadLon', lat: '61.4', lon: '200' },
    ],
    deadheadMatrix: null,
    blkCfg: { deadheads: {} },
  });
  assert.equal(badCoords.routable.length, 0);
  assert.equal(badCoords.skippedMissingCoords.length, 2);

  for (const badRoute of [
    { distance: null, duration: 100 },
    { distance: '', duration: 100 },
    { distance: 1000, duration: null },
    { distance: 1000, duration: '' },
    { distance: -10, duration: 100 },
    { distance: '1000', duration: 100 },
  ]) {
    const negRes = await SR.routeMissingPairs({
      pairs: [collected.routable[0]],
      fetchImpl: async () => ({ ok: true, json: async () => ({ code: 'Ok', routes: [badRoute] }) }),
      cache: new Map(),
      minIntervalMs: 0,
    });
    assert.equal(negRes.succeeded.length, 0);
    assert.equal(negRes.failed.length, 1);
  }
});
