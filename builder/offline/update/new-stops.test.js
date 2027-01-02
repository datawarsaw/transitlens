'use strict';
// node --test   (no dependencies; all lines, stops, dates and times are invented)
// New stops, before and after, estimates and the change report. update.test.js covers the update itself.
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib'), crypto = require('node:crypto');
const { zip } = require('../match/test-zip.js');
const C = require('./update-core.js'), U = require('./update-feed.js');

const day = C.toDay, clock = (s) => { const [h, m, x = 0] = s.split(':').map(Number); return h * 3600 + m * 60 + x; };
// A straight road along 61.5 N. 0.01 degrees of longitude are 531 m. Hylly is not in the timetable.
const FEED = (change = {}) => ({
  'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\nT,Testi,https://example.com,Europe/Helsinki\n',
  'stops.txt': 'stop_id,stop_code,stop_name,stop_lat,stop_lon,zone_id\n"0001","1","Alku","61.5000","23.7000","A"\n0002,2,Hylly,61.5000,23.7100,A\n0003,3,Koulu,61.5000,23.7200,A\n0004,4,Loppu,61.5000,23.7300,A\n',
  'routes.txt': 'route_id,agency_id,route_short_name,route_long_name,route_type\nR7,T,7,Pitkä,3\nR8,T,8,Muu,3\n',
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nSUN,0,0,0,0,0,0,1,20270103,20270117\n',
  'calendar_dates.txt': 'service_id,date,exception_type\nSUN,20270106,1\nSUN,20270110,2\n',
  'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,block_id,shape_id\nR7,SUN,a,Loppu,0,,sh\nR7,SUN,b,Loppu,0,,sh\nR7,SUN,back,Alku,1,,\nR8,SUN,c,Loppu,0,,sh\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,timepoint,shape_dist_traveled\n'
    + 'a,04:00:00,04:00:00,0001,1,Loppu,0,1,0\na,04:01:30,04:01:30,0002,2,Loppu,0,0,0.533\na,04:03:00,04:03:00,0003,3,Loppu,0,1,1.067\na,04:06:00,04:06:00,0004,4,Loppu,1,1,1.6\n'
    + 'b,05:00:00,05:00:00,0001,1,Loppu,0,1,0\nb,05:01:30,05:01:30,0002,2,Loppu,0,0,0.533\nb,05:03:00,05:03:00,0003,3,Loppu,0,1,1.067\nb,05:06:00,05:06:00,0004,4,Loppu,1,1,1.6\n'
    + 'back,06:00:00,06:00:00,0004,1,,0,1,\nback,06:06:00,06:06:00,0001,2,,0,1,\n'
    + 'c,07:00:00,07:00:00,0001,1,,0,1,0\nc,07:06:00,07:06:00,0004,2,,0,1,1.6\n',
  'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\nsh,61.5000,23.7000,1,0\nsh,61.5000,23.7150,2,0.8\nsh,61.5000,23.7300,3,1.6\n',
  'own_data.txt': 'x\nä\n', ...change,
});
const ALL = ['20270103', '20270106', '20270117']; // All days of service SUN: an added Wednesday, a removed Sunday.
const UUSI = { id: '0099', name: 'Uusi pysäkki', lat: '61.5020', lon: '23.7250' }, NEAR = { ...UUSI, lat: '61.5002' };
const zipped = (files) => zip(Object.fromEntries(Object.entries(files).filter(([, v]) => v !== null)));
async function unzip(blob) {
  const { directory, packed } = require('../match/feed-reader.js'), out = {};
  for (const e of await directory(blob)) { const b = Buffer.from(await (await packed(blob, e)).arrayBuffer()); out[e.name] = (e.method ? zlib.inflateRawSync(b) : b).toString('utf8'); }
  return out;
}
const rowsOf = (text) => { const [head, ...rows] = text.split('\n').filter(Boolean).map((l) => l.replaceAll('"', '').split(',')); return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))); };
// The timetable lists Alku, Koulu, the new stop and Loppu. order: feed positions; 'n' is the new stop, position 4.
function want(key, dates, times, order = [0, 2, 'n', 3], more = {}) {
  return { key, route: 0, days: dates.map(day), rows: times.split(' ').map((x, i) => ({ stop: order[i] === 'n' ? 4 : order[i], fresh: order[i] === 'n', time: x === '-' ? null : clock(x) })), exact: false, unknown: [], ...more };
}
async function open(files = FEED(), fresh = [UUSI]) {
  const feed = await U.open(zipped(files), 'feed.zip'), got = await feed.load([0]), days = new Map(got.days.map(([id, l]) => [id, new Set(l)]));
  const stops = [...feed.summary.stops, ...fresh], shapes = new Map(got.shapes);
  return { feed, got, days, stops, shapes, compare: (updates, more) => C.compare(updates, got.trips, { days, range: feed.summary.range, stops, shapes, ...more }) };
}
async function update(files, updates, choose = () => true, more = {}, fresh = [UUSI]) {
  const o = await open(files, fresh), r = o.compare(updates, more), items = r.items.filter((i) => ['changed', 'added', 'missing'].includes(i.kind) && !i.blocked && choose(i));
  const done = await o.feed.write(C.plan(items, { days: o.days, weekly: new Set(o.got.weekly), mates: o.got.mates }), items, () => {});
  return { ...o, r, items, done, files: await unzip(done.blob) };
}
const same = (key, dates = ALL) => want(key, dates, '5:00 5:03 - 5:06');
const one = (r, kind) => r.items.find((i) => i.kind === kind);

/* ---------- the new stop itself ---------- */
test('a new stop needs its own ID, a name and a real position', () => {
  const feed = [{ id: '0029', name: 'Tori', lat: '61.5000', lon: '23.7000', type: '0' }, { id: 'Ab', name: 'Asema', lat: '61.6', lon: '23.8', type: '1' }];
  const check = (change) => C.checkStop({ id: '0099', name: 'Uusi', lat: '61.5100', lon: '23.7100', ...change }, feed);
  assert.deepEqual(check({}), { problems: [], warnings: [] });
  for (const [change, why] of [[{ id: 'TMP01' }, /temporary/], [{ id: '29' }, /0029/], [{ id: 'ab' }, /Ab/], [{ id: '0029' }, /already/], [{ id: ' 7' }, /ID/], [{ id: '' }, /ID/], [{ id: 'a\u0007' }, /ID/], [{ name: ' ' }, /name/],
    [{ lat: '' }, /position/], [{ lat: '91' }, /position/], [{ lon: 'x' }, /position/], [{ lat: '0', lon: '0.0' }, /position/]]) assert.match(check(change).problems.join(' '), why, JSON.stringify(change));
  const near = check({ name: 'Tori B', lat: '61.5005', lon: '23.7000' });
  assert.match(near.warnings.join(), /0029 Tori.*56 m/);
  assert.deepEqual(near.problems, [], 'the other side of the road is allowed');
});
test('without a confirmation a new stop is refused as before', async () => {
  const { compare } = await open(), u = want('T1', ALL, '4:00 4:03 4:04 4:06');
  u.rows[2] = { stop: -1, time: clock('4:04') }; u.unknown = ['0099 Uusi pysäkki'];
  const r = compare([u, same('T2')]);
  assert.match(one(r, 'conflict').blocked, /not in the feed: 0099 Uusi pysäkki/);
  assert.equal(one(r, 'changed'), undefined);
});

/* ---------- comparison ---------- */
test('a new stop changes the trip even if all other times stay', async () => {
  const { compare } = await open(), r = compare([want('T1', ALL, '4:00 4:03 4:04 4:06'), same('T2')]), it = one(r, 'changed');
  assert.deepEqual(r.items.map((i) => [i.kind, i.trip.id, i.days.length]), [['changed', 'a', 3], ['same', 'b', 3]]);
  assert.equal(it.blocked, '');
  assert.deepEqual([it.next.stops, it.next.from, it.next.dep.map((t) => t / 60 - 240)], [[0, 1, 2, 4, 3], [0, 1, 2, -1, 3], [0, 1.5, 3, 4, 6]]);
  assert.deepEqual([it.next.arr, it.next.est], [it.next.dep, [false, false, false, false, false]]);
  assert.match(it.notes.join(' '), /new stop Uusi pysäkki between Koulu and Loppu/);
  assert.deepEqual(r.outside.map((o) => o.trip.id), ['back'], 'the other direction does not get the stop');
});
test('approvals are bound to the new stop, its place on the line and its shape', async () => {
  const u = () => [want('T1', ALL, '4:00 4:03 4:04 4:06')], stamp = async (fresh) => C.stamp(one((await open(FEED(), [fresh])).compare(u()), 'changed'));
  assert.equal(await stamp(UUSI), await stamp(UUSI));
  assert.notEqual(await stamp(UUSI), await stamp({ ...UUSI, lat: '61.5021' }));
  assert.notEqual(await stamp(UUSI), await stamp({ ...UUSI, name: 'Muu' }));
  assert.notEqual(await stamp(NEAR), await stamp({ ...NEAR, lat: '61.5001' }), 'also if the shape stays');
});
test('times that neither the timetable nor the feed states are marked as estimates', async () => {
  const { compare } = await open(), it = one(compare([want('T1', ALL, '4:00 4:05 4:06 4:08'), same('T2')]), 'changed');
  assert.deepEqual([it.next.est, it.next.estimated], [[false, true, false, false, false], 1]);
  assert.match(it.notes.join(' '), /estimate/);
  const shift = one(compare([want('T1', ALL, '4:02 4:05 4:06 4:08'), same('T2')]), 'changed');
  assert.deepEqual(shift.next.est, [false, true, false, false, false], 'also if the whole trip moves');
  const fresh = one(compare([same('T2'), want('T9', ALL, '9:00 9:03 9:04 9:06')]), 'added');
  assert.deepEqual([fresh.next.est, fresh.next.stops], [[false, true, false, false, false], [0, 1, 2, 4, 3]]);
});
test('a time in whole minutes is kept inside its minute, never moved to another one', async () => {
  const files = FEED(); files['stop_times.txt'] = files['stop_times.txt'].replace('a,04:03:00,04:03:00', 'a,04:03:20,04:03:40');
  const it = one((await open(files)).compare([want('T1', ALL, '4:00 4:03 4:03 4:06')]), 'changed');
  assert.deepEqual([it.next.arr[3], it.next.dep[3], it.blocked], [clock('4:03:40'), clock('4:03:40'), '']);
});
test('a new stop is refused if time would run backwards or the bus would have to fly', async () => {
  const files = FEED(); files['stop_times.txt'] = files['stop_times.txt'].replace('a,04:01:30,04:01:30', 'a,04:02:30,04:02:30');
  const back = one((await open(files, [{ ...UUSI, lon: '23.7150' }])).compare([want('T1', ALL, '4:00 4:01 4:03 4:06', [0, 'n', 2, 3])], { choices: { 4: 1 } }), 'changed');
  assert.match(back.blocked, /backwards/);
  const swapped = one((await open(FEED(), [{ ...UUSI, lat: '23.7250', lon: '61.5020' }])).compare([want('T1', ALL, '4:00 4:03 4:04 4:06')]), 'changed');
  assert.match(swapped.blocked, /km\/h/);
});
test('between unlisted stops the place on the line must be clear, or the user chooses it', async () => {
  const u = () => [want('T1', ALL, '4:00 4:01 4:03 4:06', [0, 'n', 2, 3])], at = async (lon, more) => one((await open(FEED(), [{ ...UUSI, lat: '61.5010', lon }])).compare(u(), more), 'changed');
  const early = await at('23.7050'), beside = await at('23.7101');
  assert.deepEqual([early.next.stops, early.blocked], [[0, 4, 1, 2, 3], '']);
  assert.match(beside.blocked, /not clear/);
  assert.deepEqual(beside.next.put[0].options.map((o) => o.after), [0, 1]);
  const chosen = await at('23.7101', { choices: { 4: 0 } });
  assert.deepEqual([chosen.next.stops, chosen.blocked], [[0, 4, 1, 2, 3], '']);
});
test('a new last stop, and service after midnight', async () => {
  const { compare } = await open(FEED(), [{ ...UUSI, lat: '61.5000', lon: '23.7350' }]);
  const end = one(compare([want('T1', ALL, '4:00 4:03 4:06 4:08', [0, 2, 3, 'n'])]), 'changed');
  assert.deepEqual([end.next.stops, end.blocked], [[0, 1, 2, 3, 4], '']);
  assert.match(end.notes.join(' '), /now ends at Uusi pysäkki.*headsign/);
  const f = FEED(); f['stop_times.txt'] = f['stop_times.txt'].replace(/^a,.*\n/gm, '') + 'a,23:58:00,23:58:00,0001,1,,0,1,0\na,24:01:00,24:01:00,0003,2,,0,1,\na,24:04:00,24:04:00,0004,3,,0,1,1.6\n';
  assert.deepEqual(one((await open(f)).compare([want('T1', ALL, '23:58 24:01 24:02 24:04')]), 'changed').next.dep.map(U.clock), ['23:58:00', '24:01:00', '24:02:00', '24:04:00']);
});

/* ---------- shapes ---------- */
test('a stop near the route keeps the shape; a detour keeps every old point in order', async () => {
  const u = [want('T1', ALL, '4:00 4:03 4:04 4:06')], near = one((await open(FEED(), [NEAR])).compare(u), 'changed'), far = one((await open()).compare(u), 'changed');
  assert.equal(near.next.shape, null);
  assert.match(near.notes.join(' '), /route shape stays/);
  assert.deepEqual(far.next.shape.points.map((x) => [+x.lat, +x.lon]), [[61.5, 23.7], [61.5, 23.715], [61.5, 23.725], [61.502, 23.725], [61.5, 23.725], [61.5, 23.73]]);
  const d = far.next.shape.points.map((x) => +x.dist);
  assert.ok(d.every((x, i) => !i || x > d[i - 1]), String(d));
  assert.ok(Math.abs(d[2] - 1.333) < 0.002 && Math.abs(d[3] - d[2] - 0.223) < 0.003 && Math.abs(d[5] - 1.6 - 2 * (d[3] - d[2])) < 0.003, String(d));
  assert.match(far.notes.join(' '), /straight.*22\d m.*does not follow roads/);
});
test('a trip without a shape gets none, and an unreadable shapes.txt blocks new stops only', async () => {
  const none = FEED({ 'shapes.txt': null }); none['trips.txt'] = none['trips.txt'].replaceAll(',sh\n', ',\n');
  const it = one((await open(none)).compare([want('T1', ALL, '4:00 4:03 4:04 4:06')]), 'changed');
  assert.deepEqual([it.next.shape, it.blocked], [null, '']);
  const bad = await open(FEED({ 'shapes.txt': 'shape_id,shape_pt_lat\nsh,61.5\n' }));
  assert.match(one(bad.compare([want('T1', ALL, '4:00 4:03 4:04 4:06')]), 'changed').blocked, /shape/);
  assert.equal(one(bad.compare([want('T1', ALL, '4:02 4:05 - 4:08')]), 'changed').blocked, '', 'times can still be updated');
});

/* ---------- before and after ---------- */
test('the timetable view lines up both versions by stop', async () => {
  const { compare } = await open(), r = compare([want('T1', ALL, '4:00 4:03 4:04 4:06'), want('T9', ALL, '9:00 9:03 - 9:06')]);
  const all = C.grid(r.items, () => true), none = C.grid(r.items, () => false), t = (x) => (x === null || x === undefined ? null : U.clock(x).slice(0, 5));
  assert.deepEqual(all.stops, [0, 1, 2, 4, 3]);
  const col = (g, kind) => g.columns.find((c) => c.item.kind === kind).cells.map((x) => x && [t(x.before), t(x.after), x.state, x.estimated]);
  assert.deepEqual(col(all, 'changed'), [['04:00', '04:00', 'same', false], ['04:01', '04:01', 'same', false], ['04:03', '04:03', 'same', false], [null, '04:04', 'new', false], ['04:06', '04:06', 'same', false]]);
  assert.deepEqual(col(all, 'added')[1], [null, '09:01', 'new', true]);
  assert.deepEqual(col(all, 'missing').map((x) => x && x[2]), ['removed', 'removed', 'removed', null, 'removed']);
  assert.deepEqual(none.columns.map((c) => c.item.kind), ['changed', 'missing'], 'a new departure that is not approved is not in the result');
  assert.ok(none.columns.every((c) => c.cells.every((x) => !x || x.state === 'same')));
});
test('the route view names new, dropped and kept segments', async () => {
  const { compare, stops, shapes } = await open(), r = compare([want('T1', ALL, '4:00 4:03 4:04 4:06'), same('T2')]);
  const list = (items, use) => C.route(items, use, { stops, shapes }).segments.map((s) => [s.from, s.to, s.state].join(' ')).sort();
  assert.deepEqual(list(r.items.filter((i) => i.kind === 'changed'), () => true), ['0 1 kept', '1 2 kept', '2 3 dropped', '2 4 new', '4 3 new']);
  assert.ok(list(r.items, () => true).includes('2 3 kept'), 'another departure still uses it');
  assert.deepEqual(list(r.items, () => false), ['0 1 kept', '1 2 kept', '2 3 kept']);
  const view = C.route(r.items, () => true, { stops, shapes }), leg = view.segments.find((s) => s.from === 2 && s.to === 4);
  assert.deepEqual(leg.points.at(-1), [61.502, 23.725]);
  assert.ok(leg.points.some(([lat, lon]) => lat === 61.5 && Math.abs(lon - 23.725) < 1e-6), 'follows the shape first');
  const states = (v) => v.stops.map((s) => s.stop + ' ' + s.state).sort();
  assert.deepEqual(states(view), ['0 kept', '1 kept', '2 kept', '3 kept', '4 new']);
  const later = compare([want('T1', ALL, '4:00 4:05 - 4:08'), same('T2')]);
  assert.deepEqual(states(C.route(later.items, () => true, { stops, shapes })), ['0 kept', '1 retimed', '2 retimed', '3 retimed']);
});

test('straight connectors are told apart from the shape of the feed', async () => {
  const { compare, stops, shapes } = await open(), r = compare([want('T1', ALL, '4:00 4:03 4:04 4:06')]), items = r.items.filter((i) => i.kind === 'changed');
  const straight = (v) => v.segments.map((s) => s.from + ' ' + s.to + ' ' + s.state + ' ' + s.straight.map(Number).join('')).sort();
  const view = C.route(items, () => true, { stops, shapes });
  assert.deepEqual(straight(view), ['0 1 kept 0', '1 2 kept 00', '2 3 dropped 0', '2 4 new 01', '4 3 new 10']);
  for (const s of view.segments) assert.equal(s.straight.length, s.points.length - 1);
  // Without a shape, every line between two stops is only a connector.
  const none = C.route(items, () => false, { stops, shapes: new Map() });
  assert.ok(none.segments.every((s) => s.straight.every(Boolean)));
  const near = await open(FEED(), [NEAR]), close = C.route([one(near.compare([want('T1', ALL, '4:00 4:03 4:04 4:06')]), 'changed')], () => true, near);
  assert.ok(close.segments.every((s) => !s.straight.some(Boolean)), 'no detour, no connector');
  const end = await open(FEED(), [{ ...UUSI, lat: '61.5000', lon: '23.7350' }]), last = C.route([one(end.compare([want('T1', ALL, '4:00 4:03 4:06 4:08', [0, 2, 3, 'n'])]), 'changed')], () => true, end);
  assert.deepEqual(last.segments.find((s) => s.to === 4).straight, [true]);
});

/* ---------- whole feeds ---------- */
test('one date: the trip is split, and only the new version gets the stop and the new shape', async () => {
  const before = FEED(), { files, done } = await update(before, [want('T1', ['20270106'], '4:00 4:03 4:04 4:06'), same('T2', ['20270106'])]);
  for (const n of ['agency.txt', 'routes.txt', 'own_data.txt']) assert.equal(files[n], before[n], n);
  assert.equal(files['stops.txt'], before['stops.txt'] + '0099,,Uusi pysäkki,61.5020,23.7250,\n');
  assert.ok(files['shapes.txt'].startsWith(before['shapes.txt']), 'old geometry');
  assert.deepEqual(rowsOf(files['shapes.txt']).slice(3).map((r) => [r.shape_id, r.shape_pt_sequence]), [1, 2, 3, 4, 5, 6].map((i) => ['sh_u1', String(i)]));
  assert.ok(files['calendar.txt'].startsWith(before['calendar.txt']) && files['calendar_dates.txt'].startsWith(before['calendar_dates.txt']));
  assert.deepEqual(rowsOf(files['trips.txt']).map((t) => [t.trip_id, t.service_id, t.shape_id]), [['a', 'SUN_u1', 'sh'], ['b', 'SUN', 'sh'], ['back', 'SUN', ''], ['c', 'SUN', 'sh'], ['a_u1', 'SUN_u2', 'sh_u1']]);
  assert.ok(files['stop_times.txt'].startsWith(before['stop_times.txt']), 'every old stop time');
  const rows = rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'a_u1');
  assert.deepEqual(rows.map((r) => [r.stop_id, r.departure_time, r.stop_sequence, r.timepoint]), [['0001', '04:00:00', '1', '1'], ['0002', '04:01:30', '2', '0'], ['0003', '04:03:00', '3', '1'], ['0099', '04:04:00', '4', '1'], ['0004', '04:06:00', '5', '1']]);
  assert.deepEqual([rows[3].arrival_time, rows[3].pickup_type, rows[3].stop_headsign], ['04:04:00', '', 'Loppu']);
  const along = rows.map((r) => +r.shape_dist_traveled), end = +rowsOf(files['shapes.txt']).at(-1).shape_dist_traveled;
  assert.ok(along.every((x, i) => !i || x > along[i - 1]) && Math.abs(along[4] - end) < 0.002, String(along));
  assert.deepEqual([done.stops.map((s) => s.id), done.shapes], [['0099'], [{ id: 'sh_u1', from: 'sh' }]]);
});
test('all dates: edited in place, rows stay together, and the unused old shape stays', async () => {
  const before = FEED(), { files, done } = await update(before, [want('T1', ALL, '4:00 4:05 4:06 4:08'), same('T2')]);
  assert.deepEqual([files['calendar.txt'], files['calendar_dates.txt']], [before['calendar.txt'], before['calendar_dates.txt']]);
  assert.deepEqual([done.services, done.added], [[], []]);
  const l = files['stop_times.txt'].split('\n');
  assert.deepEqual(l.slice(1, 6).map((x) => x.split(',').slice(0, 5).concat(x.split(',')[7]).join()), ['a,04:00:00,04:00:00,0001,1,1', 'a,04:02:30,04:02:30,0002,2,0', 'a,04:05:00,04:05:00,0003,3,1', 'a,04:06:00,04:06:00,0099,4,1', 'a,04:08:00,04:08:00,0004,5,1']);
  assert.equal(l.slice(6).join('\n'), before['stop_times.txt'].split('\n').slice(5).join('\n'));
  assert.ok(files['shapes.txt'].startsWith(before['shapes.txt']));
  assert.deepEqual(rowsOf(files['trips.txt']).map((t) => t.shape_id), ['sh_u1', 'sh', '', 'sh']);
});
test('a stop is written only with an approved departure that uses it', async () => {
  const before = FEED(), { files, done } = await update(before, [want('T1', ALL, '4:00 4:03 4:04 4:06'), want('T2', ALL, '5:01 5:04 - 5:07')], (i) => i.trip.id === 'b');
  assert.deepEqual([files['stops.txt'], files['shapes.txt'], files['trips.txt'], done.stops, done.shapes], [before['stops.txt'], before['shapes.txt'], before['trips.txt'], [], []]);
});
test('a new departure with a new stop shares the new shape', async () => {
  const before = FEED(), { files, done } = await update(before, [want('T1', ALL, '4:00 4:03 4:04 4:06'), want('T9', ALL, '9:00 9:03 9:04 9:06')]);
  assert.deepEqual(rowsOf(files['trips.txt']).map((t) => [t.trip_id, t.shape_id]), [['a', 'sh_u1'], ['back', ''], ['c', 'sh'], [done.added[0].id, 'sh_u1']]);
  assert.equal(files['stops.txt'].match(/0099/g).length, 1);
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === done.added[0].id).map((r) => [r.stop_id, r.departure_time, r.timepoint]), [['0001', '09:00:00', '1'], ['0002', '09:01:30', '0'], ['0003', '09:03:00', '1'], ['0099', '09:04:00', '1'], ['0004', '09:06:00', '1']]);
});
test('gaps in stop_sequence are used, quotes are kept, and new shape IDs never repeat', async () => {
  const f = FEED(); f['stop_times.txt'] = f['stop_times.txt'].replace('0003,3,Loppu', '0003,30,Loppu').replace('0004,4,Loppu', '0004,40,Loppu');
  f['shapes.txt'] += 'sh_u1,61.5,23.7,1,0\nsh_u1,61.5,23.8,2,1\n';
  f['stops.txt'] = f['stops.txt'].replace('stop_id,stop_code,stop_name', '"stop_id","stop_code","stop_name"');
  const { files } = await update(f, [want('T1', ALL, '4:00 4:03 4:04 4:06'), same('T2')], undefined, {}, [{ ...UUSI, name: 'Uusi, "ranta"' }]);
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'a').map((r) => r.stop_sequence), ['1', '2', '30', '31', '40']);
  assert.ok(files['stops.txt'].endsWith('"0099","","Uusi, ""ranta""",61.5020,23.7250,\n'));
  assert.equal(rowsOf(files['trips.txt'])[0].shape_id, 'sh_u2');
});
test('the writer refuses a plan with a stop that exists, has no position, or was not approved', async () => {
  const o = await open(), items = o.compare([want('T1', ALL, '4:00 4:03 4:04 4:06'), same('T2')]).items.filter((i) => i.kind === 'changed'), plan = C.plan(items, { days: o.days, weekly: new Set(o.got.weekly), mates: [] });
  const bad = (change) => o.feed.write({ ...plan, ...change }, items, () => {});
  await assert.rejects(bad({ stops: [{ ...plan.stops[0], id: '0002' }] }), /0002/);
  await assert.rejects(bad({ stops: [{ ...plan.stops[0], lat: '' }] }), /position/);
  await assert.rejects(bad({ stops: [{ ...plan.stops[0], lat: '61.6' }] }), /check of the updated feed failed/);
  await assert.rejects(bad({ shapes: [{ ...plan.shapes[0], points: plan.shapes[0].points.slice(0, 2) }] }), /check of the updated feed failed/);
});
test('a trip whose stop times are translated by sequence cannot get a new stop', async () => {
  const f = FEED({ 'translations.txt': 'table_name,field_name,language,translation,record_id,record_sub_id\nstop_times,stop_headsign,sv,Slut,a,4\n' });
  assert.match(one((await open(f)).compare([want('T1', ALL, '4:00 4:03 4:04 4:06')]), 'changed').blocked, /translations\.txt/);
});

/* ---------- report ---------- */
const reportOf = ({ feed, r, items, done }) => C.report({ feed: { name: 'feed.zip', bytes: 1 }, timetable: 'uusi', updated: 'feed-updated.zip', result: r, items, done, routes: feed.summary.routes, stops: [...feed.summary.stops, UUSI] });
test('the report says exactly what is in the ZIP', async () => {
  const run = await update(FEED(), [want('T1', ['20270106'], '4:00 4:05 4:06 4:08'), want('T9', ['20270106'], '9:00 9:03 - 9:06')], (i) => i.kind !== 'missing'), log = reportOf(run);
  assert.deepEqual(log.approved.map((a) => a.type), ['changed', 'added']);
  assert.deepEqual(log.not_approved.map((a) => [a.type, a.feed_trip]), [['missing', 'b']]);
  const service = new Map(), times = rowsOf(run.files['stop_times.txt']), trips = rowsOf(run.files['trips.txt']);
  for (const r of rowsOf(run.files['calendar_dates.txt'])) if (r.exception_type === '1') service.set(r.service_id, [...(service.get(r.service_id) || []), r.date]);
  for (const a of log.approved) {
    const t = trips.find((x) => x.trip_id === a.written.trip_id), rows = times.filter((x) => x.trip_id === t.trip_id).sort((x, y) => x.stop_sequence - y.stop_sequence);
    assert.deepEqual([a.written.service_id, a.written.shape_id, a.dates], [t.service_id, t.shape_id, service.get(t.service_id)]);
    assert.deepEqual(a.stop_times.map((s) => [s.stop_id, s.after.arrival, s.after.departure]), rows.map((x) => [x.stop_id, x.arrival_time, x.departure_time]));
    assert.deepEqual(a.stop_times.map((s) => s.estimated), rows.map((x) => x.timepoint === '0'));
  }
  const first = log.approved[0];
  assert.deepEqual(first.stop_times.map((s) => s.change), ['unchanged', 'new time', 'new time', 'new stop', 'new time']);
  assert.deepEqual([first.stop_times[3].before, first.stop_times[3].stop_name], [null, 'Uusi pysäkki']);
  assert.deepEqual([first.before[0], first.after[3]], ['04:00', '04:06'], 'the fields of the earlier report stay');
  assert.deepEqual(first.segments, { new: [['0003', '0099'], ['0099', '0004']], dropped: [['0003', '0004']] });
  assert.deepEqual(log.new_stops, [{ stop_id: '0099', stop_name: 'Uusi pysäkki', stop_lat: '61.5020', stop_lon: '23.7250', empty_columns: ['stop_code', 'zone_id'] }]);
  assert.equal(log.new_shapes[0].shape_id, 'sh_u1');
  assert.match(log.new_shapes[0].note, /not follow roads/);
  assert.equal(log.updated_feed_sha256, crypto.createHash('sha256').update(Buffer.from(await run.done.blob.arrayBuffer())).digest('hex'));
  assert.equal(log.estimated_times, 2);
  assert.match(log.estimate_note, /neither the timetable nor/);
});
test('the same input gives the same ZIP and the same report, and removals are reported', async () => {
  const u = () => [want('T1', ['20270106'], '4:00 4:03 4:04 4:06')], a = await update(FEED(), u()), b = await update(FEED(), u());
  assert.deepEqual(a.files, b.files);
  assert.equal(JSON.stringify(reportOf(a)), JSON.stringify(reportOf(b)));
  const gone = reportOf(a).approved.find((x) => x.type === 'missing');
  assert.deepEqual([gone.feed_trip, gone.written.trip_id, gone.dates, gone.stop_times.every((s) => s.change === 'removed' && !s.after)], ['b', null, ['20270106'], true]);
  assert.deepEqual(gone.written.other_dates, ['20270103', '20270117']);
});
