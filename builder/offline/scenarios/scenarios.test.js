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

  // Service km = 6 trips * 10 km = 60 km exact
  assert.equal(metrics.serviceKm.value, 60);
  assert.equal(metrics.serviceKm.status, 'exact');

  // Deadhead km = 5 km explicit (T3 S2 -> T6 S1)
  assert.equal(metrics.deadheadKm.value, 5);
  assert.equal(metrics.deadheadKm.status, 'exact');

  // Operating cost = 60*4 + 5*2 + vehicleHours*50 + 2*100
  const expected = Math.round((60 * 4 + 5 * 2 + metrics.vehicleHours.value * 50 + 2 * 100) * 100) / 100;
  assert.equal(metrics.operatingCost.value, expected);
  assert.equal(metrics.operatingCost.status, 'exact');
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
