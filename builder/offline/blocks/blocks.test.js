'use strict';
// Deterministic regression tests for P13.0 Vehicle Blocks + P13.1 sync with Timetable Studio.
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const { zip } = require('../match/test-zip.js');
const C = require('../update/update-core.js');
const U = require('../update/update-feed.js');
const T = require('../times/times-core.js');
const B = require('./blocks-core.js');

const day = C.toDay;
const sec = (s) => { const [h, m, x = 0] = s.split(':').map(Number); return h * 3600 + m * 60 + x; };

// Line L10 runs between stops A (0001) and B (0002), plus a branch starting at C (0003).
// Service WK runs Mon-Fri 2027-01-04..2027-01-15, NOT on 2027-01-06 (removed), plus 2027-01-09 (added Saturday).
// Line L99 shares block EXT1 on WK (mate conflict testing) and WK_ONLY on 2027-01-06 (exception day).
const BASE_FEED = (extra = {}) => ({
  'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\nT,Testi,https://example.com,Europe/Helsinki\n',
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\n'
    + '0001,Alpha,61.5000,23.7000\n'
    + '0002,Beta,61.5100,23.7100\n'
    + '0003,Gamma,61.5200,23.7200\n',
  'routes.txt': 'route_id,agency_id,route_short_name,route_long_name,route_type\n'
    + 'L10,T,10,Alpha - Beta,3\n'
    + 'L99,T,99,Other,3\n',
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\n'
    + 'WK,1,1,1,1,1,0,0,20270104,20270115\n',
  'calendar_dates.txt': 'service_id,date,exception_type\n'
    + 'WK,20270106,2\n'
    + 'WK,20270109,1\n'
    + 'HOL,20270106,1\n'
    + 'NEXT,20270105,1\n',
  'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,block_id\n'
    + 'L10,WK,out1,Beta,0,V1\n'
    + 'L10,WK,ret1,Alpha,1,\n'
    + 'L10,WK,out2,Beta,0,\n'
    + 'L10,WK,branch1,Beta,0,\n'
    + 'L10,WK,late1,Beta,0,N1\n'
    + 'L10,NEXT,earlyNext,Alpha,1,N1\n'
    + 'L10,HOL,hol1,Beta,0,\n'
    + 'L99,WK,mate1,Other,0,EXT1\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
    + 'out1,07:00:00,07:00:00,0001,1\nout1,07:20:00,07:20:00,0002,2\n'
    + 'ret1,07:30:00,07:30:00,0002,1\nret1,07:50:00,07:50:00,0001,2\n'
    + 'out2,07:55:00,07:55:00,0001,1\nout2,08:15:00,08:15:00,0002,2\n'
    + 'branch1,07:35:00,07:35:00,0003,1\nbranch1,07:50:00,07:50:00,0002,2\n'
    + 'late1,23:45:00,23:45:00,0001,1\nlate1,24:20:00,24:20:00,0002,2\n'
    + 'earlyNext,00:22:00,000:22:00,0002,1\nearlyNext,00:40:00,00:40:00,0001,2\n'.replace('000:22:00', '00:22:00')
    + 'hol1,09:00:00,09:00:00,0001,1\nhol1,09:20:00,09:20:00,0002,2\n'
    + 'mate1,07:10:00,07:10:00,0001,1\nmate1,07:40:00,07:40:00,0002,2\n',
  'extra.txt': 'k,v\nä,ö\n',
  ...extra,
});

const zipped = (files) => zip(files);
async function unzip(blob) {
  const { directory, packed } = require('../match/feed-reader.js'), out = {};
  for (const e of await directory(blob)) {
    const b = Buffer.from(await (await packed(blob, e)).arrayBuffer());
    out[e.name] = (e.method ? zlib.inflateRawSync(b) : b).toString('utf8');
  }
  return out;
}
async function open(files = BASE_FEED()) {
  const feed = await U.open(zipped(files), 'feed.zip');
  const got = await feed.load([0]);
  const days = new Map(got.days.map(([id, l]) => [id, new Set(l)]));
  const groups = T.groups(got.trips);
  const stops = feed.summary.stops;
  const routes = feed.summary.routes;
  return { files, feed, got, days, groups, stops, routes, edit: T.start() };
}
async function save(o, items) {
  const done = await o.feed.write(C.plan(items, { days: o.days, weekly: new Set(o.got.weekly), mates: o.got.mates }), items, () => {});
  return { done, files: await unzip(done.blob) };
}
const tripBlock = (tripsCsv, id) => {
  const lines = tripsCsv.trim().split('\n');
  const head = lines[0].split(',');
  const bi = head.indexOf('block_id'), ti = head.indexOf('trip_id');
  const row = lines.slice(1).map((l) => l.split(',')).find((r) => r[ti] === id);
  return row ? row[bi] : null;
};

/* ---------- deadheads & unknown transfers ---------- */
test('deadhead rules: same stop is 0, different stop is unknown (never zero), explicit 0 is distinct', () => {
  assert.deepEqual(B.deadheadOf('0001', '0001', {}), { known: true, seconds: 0, sameStop: true });
  assert.deepEqual(B.deadheadOf('0001', '0002', {}), { known: false, seconds: null, sameStop: false });
  const dhZero = B.setDeadhead({}, '0001', '0002', 0, false);
  assert.deepEqual(B.deadheadOf('0001', '0002', dhZero), { known: true, seconds: 0, sameStop: false });
  assert.deepEqual(B.deadheadOf('0002', '0001', dhZero), { known: false, seconds: null, sameStop: false });

  const dhBoth = B.setDeadhead({}, '0001', '0002', 300, true);
  assert.deepEqual(B.deadheadOf('0001', '0002', dhBoth), { known: true, seconds: 300, sameStop: false });
  assert.deepEqual(B.deadheadOf('0002', '0001', dhBoth), { known: true, seconds: 300, sameStop: false });

  const cleared = B.setDeadhead(dhBoth, '0001', '0002', null, false);
  assert.deepEqual(B.deadheadOf('0001', '0002', cleared), { known: false, seconds: null, sameStop: false });
  assert.deepEqual(B.deadheadOf('0002', '0001', cleared), { known: true, seconds: 300, sameStop: false });
});

test('transition checks overlap, unknown transfer, deadhead conflict, short layover and exact boundary', () => {
  const mk = (end, lastStopId, start, firstStopId) => [{ end, lastStopId }, { start, firstStopId }];
  assert.equal(B.transition(...mk(1000, '0001', 900, '0001'), {}, 300).type, 'overlap');
  assert.equal(B.transition(...mk(1000, '0002', 1600, '0003'), {}, 300).type, 'unknown_transfer');
  const dh = B.setDeadhead({}, '0002', '0003', 300, false);
  assert.equal(B.transition(...mk(1000, '0002', 1200, '0003'), dh, 0).type, 'deadhead_conflict');
  assert.equal(B.transition(...mk(1000, '0002', 1599, '0003'), dh, 300).type, 'short_layover');
  assert.equal(B.transition(...mk(1000, '0002', 1600, '0003'), dh, 300).type, 'ok');
  assert.equal(B.transition(...mk(1000, '0001', 1299, '0001'), {}, 300).type, 'short_layover');
  assert.equal(B.transition(...mk(1000, '0001', 1300, '0001'), {}, 300).type, 'ok');
});

/* ---------- validation & overnight ---------- */
test('overnight trip past 24:00 carries into next service day and catches short layover', async () => {
  const o = await open();
  // On 2027-01-05, WK ran on 2027-01-04 so late1 (23:45-24:20) spills into 00:00-00:20, followed by earlyNext (00:22-00:40): only 2 min layover!
  const info = B.buildDay(day('20270105'), o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 300 });
  const n1 = info.vehicles.find((v) => v.block === 'N1');
  assert.ok(n1.hasOvernight);
  assert.equal(n1.runs[0].ghost, true);
  assert.equal(n1.runs[0].id, 'late1');
  assert.equal(n1.runs[1].id, 'earlyNext');
  assert.ok(info.conflicts.some((c) => c.type === 'short_layover' && c.block === 'N1' && c.before === 'late1'));

  // On 2027-01-04 (first day of WK, no previous day), no overnight conflict on N1.
  const d4 = B.buildDay(day('20270104'), o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 300 });
  assert.equal(d4.conflicts.filter((c) => c.block === 'N1').length, 0);

  // Reducing minLayover to 120s clears the short layover.
  const ok = B.buildDay(day('20270105'), o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 120 });
  assert.equal(ok.conflicts.filter((c) => c.block === 'N1').length, 0);
});

test('service exceptions: Epiphany (removed WK, added HOL) has only hol1, Saturday 9 Jan has WK', async () => {
  const o = await open();
  const jan6 = B.buildDay(day('20270106'), o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 300 });
  assert.equal(jan6.stats.vehicleCount, 0);
  assert.equal(jan6.stats.unassignedTrips, 1);
  assert.equal(jan6.unassigned[0].id, 'hol1');

  const jan9 = B.buildDay(day('20270109'), o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 300 });
  assert.ok(jan9.stats.assignedTrips >= 2);
  assert.ok(!jan9.unassigned.some((r) => r.id === 'hol1'));
});

test('block ID validation rejects leading/trailing spaces and control chars', () => {
  assert.equal(B.validateBlockId(''), '');
  assert.equal(B.validateBlockId('B1'), '');
  assert.match(B.validateBlockId(' B1'), /spaces/);
  assert.match(B.validateBlockId('B1 '), /spaces/);
  assert.match(B.validateBlockId('B1\t'), /control/);
});

/* ---------- deterministic generation ---------- */
test('deterministic block generation respects min layover, unknown deadhead and global block IDs', async () => {
  const o = await open();
  const cfg = { minLayover: 300, deadheads: {}, mode: 'unassigned', prefix: 'V', allBlocks: o.got.allBlocks };
  // First run and second run must be byte-for-byte identical (deterministic).
  const r1 = B.generate(o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, cfg);
  const r2 = B.generate(o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, cfg);
  assert.deepEqual(r1.edit, r2.edit);

  // V1 is already used by out1 (07:00-07:20, A->B). ret1 (07:30-07:50, B->A) has 10m layover at same stop B -> chains onto V1!
  assert.equal(r1.edit.blocks.ret1, 'V1');
  // out2 (07:55-08:15, A->B) has 5m layover after ret1 (07:50, A) -> exact minLayover 300s -> chains onto V1!
  assert.equal(r1.edit.blocks.out2, 'V1');
  // branch1 (07:35-07:50, C->B) starts at stop 0003 (different from 0001/0002), deadhead unknown -> MUST NOT chain onto V1 or EXT1!
  assert.notEqual(r1.edit.blocks.branch1, 'V1');
  assert.notEqual(r1.edit.blocks.branch1, 'EXT1');
  assert.equal(r1.edit.blocks.branch1, 'V2'); // skips V1 (already used)
  // Verify no newly created ID collides with existing feed blocks (allBlocks includes EXT1).
  assert.ok(!r1.createdBlocks.includes('EXT1'));
  assert.ok(!r1.createdBlocks.includes('V1'));

  // With minLayover 360s (6 min), out2 (5 min after ret1) cannot fit on V1 and gets a new vehicle.
  const tight = B.generate(o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { ...cfg, minLayover: 360 });
  assert.equal(tight.edit.blocks.ret1, 'V1');
  assert.notEqual(tight.edit.blocks.out2, 'V1');

  // With rebuild mode and explicit deadhead 0002 -> 0003 = 5 min (300s), verify deterministic packing and zero overlap/layover/deadhead conflicts.
  // The self-overnight transition late1 (0002 at 24:20) -> late1 (0001 at 23:45 next day) stays honestly flagged as unknown until 0002 -> 0001 is configured!
  const dh = B.setDeadhead({}, '0002', '0003', 300, false);
  const reb = B.generate(o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 300, deadheads: dh, mode: 'rebuild', prefix: 'B', allBlocks: o.got.allBlocks });
  assert.equal(reb.edit.blocks.out1, 'B1');
  assert.equal(reb.edit.blocks.ret1, 'B1'); // 07:30 B->A, 10m layover
  assert.equal(reb.edit.blocks.out2, 'B1'); // 07:55 A->B, exact 5m layover
  assert.equal(reb.edit.blocks.hol1, 'B1'); // Epiphany only, no conflict with WK
  assert.equal(reb.edit.blocks.branch1, 'B2'); // B1 busy with ret1 at 07:35, so gets B2
  const sv = B.survey(o.got.trips, o.got.mates, reb.edit, o.days, null, o.stops, o.routes, { minLayover: 300, deadheads: dh });
  assert.equal(sv.conflicts.filter((c) => c.fresh && c.type !== 'unknown_transfer').length, 0);
  // Once 0002 -> 0001 deadhead is explicitly configured, zero unknown transfers remain anywhere.
  const dhFull = B.setDeadhead(dh, '0002', '0001', 300, false);
  const svFull = B.survey(o.got.trips, o.got.mates, reb.edit, o.days, null, o.stops, o.routes, { minLayover: 300, deadheads: dhFull });
  assert.equal(svFull.conflicts.filter((c) => c.fresh).length, 0);
});

test('cross-line mate overlap is blocked from export when manually assigning to EXT1', async () => {
  const o = await open();
  // out1 is 07:00-07:20, mate1 on L99 is 07:10-07:40 on block EXT1.
  const e = B.setTripBlock(o.edit, o.got.trips.find((t) => t.id === 'out1'), 'EXT1', false);
  const sv = B.survey(o.got.trips, o.got.mates, e, o.days, null, o.stops, o.routes, { minLayover: 300 });
  const errs = B.validateTripBlock('out1', 'EXT1', sv);
  assert.ok(errs.some((m) => /overlaps trip mate1/.test(m)), errs.join('; '));

  const g0 = o.groups.find((g) => g.byId.has('out1'));
  const items = T.items(e, g0, { days: o.days, scope: null, stops: o.stops, type: '3', blockErrors: (id, blk) => B.validateTripBlock(id, blk, sv) });
  assert.equal(items.length, 1);
  assert.match(items[0].blocked, /overlaps trip mate1/);
});

test('manual unknown transfer is flagged and blocked from export until deadhead is configured', async () => {
  const o = await open();
  // branch1 starts at 0003 (07:35), out1 ends at 0002 (07:20). Different stops, no deadhead configured!
  const e = B.setTripBlock(o.edit, o.got.trips.find((t) => t.id === 'branch1'), 'V1', false);
  const svUnknown = B.survey(o.got.trips, o.got.mates, e, o.days, null, o.stops, o.routes, { minLayover: 300, deadheads: {} });
  assert.ok(svUnknown.unknownTransfers.some((u) => u.fresh && u.fromStopId === '0002' && u.toStopId === '0003'));
  assert.ok(B.validateTripBlock('branch1', 'V1', svUnknown).some((m) => /Unknown transfer/.test(m)));

  // Configuring deadhead 0002 -> 0003 = 0 min explicitly resolves unknown transfer on V1 (distinct from missing!).
  const dh0 = B.setDeadhead({}, '0002', '0003', 0, false);
  const svOk = B.survey(o.got.trips, o.got.mates, e, o.days, null, o.stops, o.routes, { minLayover: 300, deadheads: dh0 });
  assert.equal(svOk.unknownTransfers.filter((u) => u.block === 'V1').length, 0);
  assert.deepEqual(B.validateTripBlock('branch1', 'V1', svOk), []);
});

test('multi-trip overlap detection catches a long trip spanning two shorter ones', () => {
  const stops = [{ id: '0001', name: 'A' }];
  const routes = [{ id: 'R1', short: '1' }];
  const mk = (id, s, e) => ({ id, route: 0, service: 'S', headsign: '', direction: '0', block: 'V1', stops: [0, 0], arr: [s, e], dep: [s, e], refs: [], frequency: false });
  const trips = [mk('long', 1000, 5000), mk('short1', 1200, 1500), mk('short2', 2000, 2500)];
  const days = new Map([['S', new Set([day('20270104')])]]);
  const info = B.buildDay(day('20270104'), trips, [], T.start(), days, null, stops, routes, { minLayover: 0 });
  const overlaps = info.conflicts.filter((c) => c.type === 'overlap').map((c) => c.ids.join('-'));
  assert.ok(overlaps.includes('long-short1'));
  assert.ok(overlaps.includes('long-short2'));
});

/* ---------- sync with P12 Timetable Studio & round-trip ZIP ---------- */
test('edit sync & sameEdit: reverting block clears dirty state; approval stamp tracks block_id', async () => {
  const o = await open();
  const ret1 = o.got.trips.find((t) => t.id === 'ret1');
  const g1 = o.groups.find((g) => g.byId.has('ret1'));
  const e1 = B.setTripBlock(o.edit, ret1, 'V1', false);
  assert.equal(T.sameEdit(e1, o.edit), false);
  const eBack = B.setTripBlock(e1, ret1, '', false);
  assert.equal(T.sameEdit(eBack, o.edit), true);

  // Stamp changes when block_id changes.
  const it1 = T.items(e1, g1, { days: o.days, scope: null, stops: o.stops, type: '3' })[0];
  const e2 = B.setTripBlock(o.edit, ret1, 'V9', false);
  const it2 = T.items(e2, g1, { days: o.days, scope: null, stops: o.stops, type: '3' })[0];
  assert.notEqual(C.stamp(it1), C.stamp(it2));

  // Combined time shift + block edit in one edit snapshot round-trips both in the ZIP.
  const eBoth = T.shift(e1, g1, ['ret1'], 60);
  const items = T.items(eBoth, g1, { days: o.days, scope: null, stops: o.stops, type: '3' });
  const { done, files } = await save(o, items);
  assert.equal(tripBlock(files['trips.txt'], 'ret1'), 'V1');
  assert.equal(tripBlock(files['trips.txt'], 'out1'), 'V1');
  assert.equal(tripBlock(files['trips.txt'], 'mate1'), 'EXT1');
  assert.equal(files['calendar.txt'], o.files['calendar.txt']);
  assert.equal(files['calendar_dates.txt'], o.files['calendar_dates.txt']);
  assert.equal(files['extra.txt'], o.files['extra.txt']);
  assert.match(files['stop_times.txt'], /ret1,07:31:00,07:31:00,0002,1/);
  // Verify report captures actual written block_id.
  const rep = C.report({ feed: { name: 'f', bytes: 1 }, timetable: null, updated: 'u', result: { items, outside: [], scope: [] }, items, done, routes: o.routes, stops: o.stops, blocks: { vehicle_count_max: 1 } });
  assert.equal(rep.approved[0].written.block_id, 'V1');
  assert.deepEqual(rep.vehicle_blocks, { vehicle_count_max: 1 });
});

test('date-specific block change splits trip onto new service and does NOT leak to other days', async () => {
  const o = await open();
  const ret1 = o.got.trips.find((t) => t.id === 'ret1');
  const g1 = o.groups.find((g) => g.byId.has('ret1'));
  const scope = new Set([day('20270104')]);
  const e = B.setTripBlock(o.edit, ret1, 'V1', false);
  const items = T.items(e, g1, { days: o.days, scope, stops: o.stops, type: '3' });
  assert.deepEqual(items[0].days.map(C.fromDay), ['20270104']);
  const { files } = await save(o, items);

  // Re-open saved feed and check day by day!
  const back = await (await U.open(zipped(files), 'out.zip')).load([0]);
  const bDays = new Map(back.days.map(([id, l]) => [id, new Set(l)]));
  const onDay = (d) => back.trips.filter((t) => (t.id === 'ret1' || t.id.startsWith('ret1_u')) && bDays.get(t.service).has(day(d))).map((t) => t.block);
  assert.deepEqual(onDay('20270104'), ['V1']);
  assert.deepEqual(onDay('20270105'), ['']);
  assert.deepEqual(onDay('20270109'), ['']);
  // Original WK calendar row untouched!
  assert.ok(files['calendar.txt'].startsWith(o.files['calendar.txt']));
});

test('referenced trip cannot split block across partial dates; frequency trip refused', async () => {
  const o = await open(BASE_FEED({
    'frequencies.txt': 'trip_id,start_time,end_time,headway_secs\nout2,07:55:00,08:55:00,600\n',
    'transfers.txt': 'from_stop_id,to_stop_id,transfer_type,from_trip_id\n0001,0002,1,ret1\n',
  }));
  const g0 = o.groups.find((g) => g.byId.has('out2'));
  const g1 = o.groups.find((g) => g.byId.has('ret1'));
  const e = B.setTripBlock(B.setTripBlock(o.edit, o.got.trips.find((t) => t.id === 'out2'), 'B9', false), o.got.trips.find((t) => t.id === 'ret1'), 'V1', false);
  const i0 = T.items(e, g0, { days: o.days, scope: null, stops: o.stops, type: '3' });
  const i1 = T.items(e, g1, { days: o.days, scope: new Set([day('20270104')]), stops: o.stops, type: '3' });
  assert.match(i0[0].blocked, /frequencies/);
  assert.match(i1[0].blocked, /transfers\.txt/);
  // Generator also skips both!
  const gen = B.generate(o.got.trips, o.got.mates, o.edit, o.days, new Set([day('20270104')]), o.stops, o.routes, { minLayover: 300 });
  assert.deepEqual(gen.skippedFrequency, ['out2']);
  assert.deepEqual(gen.skippedProtected, ['ret1']);
});

test('feed without block_id column gets block_id added cleanly when assigned', async () => {
  const noCol = BASE_FEED({
    'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id\n'
      + 'L10,WK,out1,Beta,0\n'
      + 'L10,WK,ret1,Alpha,1\n',
    'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n'
      + 'out1,07:00:00,07:00:00,0001,1\nout1,07:20:00,07:20:00,0002,2\n'
      + 'ret1,07:30:00,07:30:00,0002,1\nret1,07:50:00,07:50:00,0001,2\n',
  });
  const o = await open(noCol);
  const gen = B.generate(o.got.trips, o.got.mates, o.edit, o.days, null, o.stops, o.routes, { minLayover: 300, prefix: 'B' });
  const items = o.groups.flatMap((g) => T.items(gen.edit, g, { days: o.days, scope: null, stops: o.stops, type: '3' }));
  const { files } = await save(o, items);
  assert.equal(tripBlock(files['trips.txt'], 'out1'), 'B1');
  assert.equal(tripBlock(files['trips.txt'], 'ret1'), 'B1');
});

const run = (id, start, end, firstStopId, lastStopId) => ({ id, start, end, firstStopId, lastStopId });
test('optimizer reroutes a greedy choice, skips unknown transfers and preserves the input', () => {
  const input = [run('a', 0, 100, 'X', 'A'), run('b', 0, 120, 'X', 'B'),
    run('c', 180, 300, 'C', 'X'), run('d', 200, 300, 'B', 'X')];
  const deadheads = B.setDeadhead(B.setDeadhead({}, 'A', 'C', 20), 'B', 'C', 0);
  const plan = B.optimizeFleet(input, { deadheads, minLayover: 30 });
  assert.deepEqual(plan.chains.map(c => c.map(r => r.id)), [['a', 'c'], ['b', 'd']]);
  assert.equal(plan.empty, 20);
  assert.deepEqual(B.optimizeFleet([...input].reverse(), { deadheads, minLayover: 30 }), plan);
  assert.equal(B.optimizeFleet(input, { minLayover: 30 }).chains.length, 3);
  assert.equal(B.optimizeFleet(input).chains.length, 4);
  assert.equal(input[0].block, undefined);
});
test('optimizer minimizes empty time across midnight for equal fleet size', () => {
  const input = [run('x', 86000, 86500, 'A', 'A'), run('y', 86000, 86600, 'B', 'B'),
    run('z', 87000, 88000, 'C', 'C')];
  const deadheads = B.setDeadhead(B.setDeadhead({}, 'A', 'C', 25), 'B', 'C', 45);
  const plan = B.optimizeFleet(input, { deadheads });
  assert.equal(plan.empty, 25);
  assert.equal(plan.chains.length, 2);
  assert.throws(() => B.optimizeFleet(Array(401).fill(input[0])));
  assert.throws(() => B.optimizeFleet([run('bad', 10, 0, 'X', 'X')]));
});
test('optimizer breaks equal deadhead ties by total vehicle hours', () => {
  const trips = [run('a', 0, 100, 'A', 'B'), run('b', 0, 300, 'A', 'B'), run('c', 700, 800, 'B', 'C')];
  const result = B.optimizeFleet(trips);
  assert.deepEqual(result.chains.map(c => c.map(r => r.id)), [['a'], ['b', 'c']]);
  assert.equal(result.utilization, 56);
});
