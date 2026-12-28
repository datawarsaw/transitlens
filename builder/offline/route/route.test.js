'use strict';
// node --test   (no dependencies; all lines, stops, roads, dates and times are invented)
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const { zip } = require('../match/test-zip.js');
const C = require('../update/update-core.js'), U = require('../update/update-feed.js'), Roads = require('./roads.js'), R = require('./route-core.js');

const day = C.toDay, clock = (s) => { const [h, m, x = 0] = s.split(':').map(Number); return h * 3600 + m * 60 + x; }, hm = (t) => (t === null ? null : U.clock(t).replace(/:00$/, ''));
/* A main road along 61.5 N. 0.01 degrees of longitude are 531 m, 0.003 degrees of latitude 334 m.
   Pohjoinen lies on a second road north of it, Keski beside the main road, Saari on a road without a connection. */
const FEED = (change = {}) => ({
  'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\nT,Testi,https://example.com,Europe/Helsinki\n',
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon,location_type\n0001,Alku,61.5000,23.7000,\n0002,Koulu,61.5000,23.7100,\n0003,Tori,61.5000,23.7200,\n0004,Loppu,61.5000,23.7300,\n0005,Keski,61.5001,23.7150,\n0006,Pohjoinen,61.5030,23.7150,\n0007,Saari,61.5100,23.7150,\n0008,Asema,61.5000,23.7150,1\n0009,Paikaton,,,\n',
  'routes.txt': 'route_id,agency_id,route_short_name,route_long_name,route_type\nR7,T,7,Pitkä,3\nR8,T,8,Muu,3\n',
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nSUN,0,0,0,0,0,0,1,20270103,20270117\n',
  'calendar_dates.txt': 'service_id,date,exception_type\nSUN,20270106,1\nSUN,20270110,2\n',
  'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,block_id,shape_id\nR7,SUN,a,Loppu,0,,sh\nR7,SUN,b,Loppu,0,,sh\nR7,SUN,back,Alku,1,,\nR8,SUN,c,Loppu,0,,sh\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,stop_headsign,pickup_type,drop_off_type,timepoint,shape_dist_traveled\n'
    + 'a,10:00:00,10:00:00,0001,1,Loppu,0,1,1,0\na,10:02:00,10:02:00,0002,2,Loppu,3,0,0,0.533\na,10:04:00,10:04:00,0003,3,Loppu,0,0,0,1.067\na,10:06:00,10:06:00,0004,4,,1,0,1,1.6\n'
    + 'b,23:56:00,23:56:00,0001,1,Loppu,0,1,1,0\nb,23:58:00,23:58:00,0002,2,Loppu,3,0,0,0.533\nb,24:00:00,24:01:00,0003,3,Loppu,0,0,0,1.067\nb,24:03:00,24:03:00,0004,4,,1,0,1,1.6\n'
    + 'back,06:00:00,06:00:00,0004,1,,0,1,1,\nback,06:06:00,06:06:00,0001,2,,1,0,1,\n'
    + 'c,07:00:00,07:00:00,0001,1,,0,1,1,0\nc,07:06:00,07:06:00,0004,2,,1,0,1,1.6\n',
  'shapes.txt': 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence,shape_dist_traveled\nsh,61.5000,23.7000,1,0\nsh,61.5000,23.7150,2,0.8\nsh,61.5000,23.7300,3,1.6\n',
  'own_data.txt': 'x\nä\n', ...change,
});
const ALL = ['20270103', '20270106', '20270117'];
const line = (...points) => ({ type: 'Feature', properties: { highway: 'secondary' }, geometry: { type: 'LineString', coordinates: points.map(([lat, lon]) => [lon, lat]) } });
const ROADS = Roads.build({ type: 'FeatureCollection', features: [line([61.5, 23.7], [61.5, 23.71], [61.5, 23.72], [61.5, 23.73]), line([61.503, 23.71], [61.503, 23.72]), line([61.5, 23.71], [61.503, 23.71]), line([61.5, 23.72], [61.503, 23.72]), line([61.51, 23.71], [61.51, 23.72])] });
const [ALKU, KOULU, , , KESKI, POHJOINEN, SAARI, , PAIKATON] = Array.from({ length: 9 }, (_, i) => i);

const zipped = (files) => zip(Object.fromEntries(Object.entries(files).filter(([, v]) => v !== null)));
async function unzip(blob) {
  const { directory, packed } = require('../match/feed-reader.js'), out = {};
  for (const e of await directory(blob)) { const b = Buffer.from(await (await packed(blob, e)).arrayBuffer()); out[e.name] = (e.method ? zlib.inflateRawSync(b) : b).toString('utf8'); }
  return out;
}
const rowsOf = (text) => { const [head, ...rows] = text.split('\n').filter(Boolean).map((l) => l.replaceAll('"', '').split(',')); return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, r[i]]))); };
async function open(files = FEED(), roads = ROADS) {
  const feed = await U.open(zipped(files), 'feed.zip'), got = await feed.load([0]), days = new Map(got.days.map(([id, l]) => [id, new Set(l)])), stops = feed.summary.stops, shapes = new Map(got.shapes);
  const patterns = R.patterns(got.trips), main = patterns.find((p) => p.trips.some((t) => t.id === 'a'));
  const on = (edit, scope = null, more = {}) => R.items(edit, main, { days, scope: scope && new Set(scope.map(day)), stops, shapes, roads, type: '3', ...more });
  return { feed, got, days, stops, shapes, patterns, main, edit: R.start(main), on };
}
async function save(o, items) {
  const done = await o.feed.write(C.plan(items, { days: o.days, weekly: new Set(o.got.weekly), mates: o.got.mates }), items, () => {});
  return { done, files: await unzip(done.blob) };
}
const later = (edit, mode) => R.set(edit, { later: mode }), names = (o, x) => x.next.stops.map((s) => o.stops[s].name);
const dep = (x) => x.next.dep.map(hm);

/* ---------- patterns ---------- */
test('trips with the same stops, shape and direction are one pattern', async () => {
  const { patterns } = await open();
  assert.deepEqual(patterns.map((p) => [p.trips.map((t) => t.id), p.direction, p.stops, p.headsigns]), [[['a', 'b'], '0', [0, 1, 2, 3], ['Loppu']], [['back'], '1', [3, 0], ['Alku']]]);
});
test('nothing changes until something is edited', async () => {
  const { edit, on } = await open();
  assert.deepEqual([on(edit).items, on(edit).geo.shape], [[], null]);
});

/* ---------- edits ---------- */
test('edits never change the earlier state, so they can be undone', async () => {
  const { edit, on, main } = await open(), before = JSON.stringify(edit), added = R.insert(edit, 2, KESKI), gone = R.remove(added, 'o1'), moved = R.move(gone, 'n1', 1);
  assert.equal(JSON.stringify(edit), before);
  assert.deepEqual([added, gone, moved].map((e) => e.rows.map((r) => r.stop)), [[0, 1, 4, 2, 3], [0, 4, 2, 3], [0, 2, 4, 3]]);
  assert.equal(R.move(edit, 'o0', -1), edit, 'nothing before the first stop');
  const back = R.restore(gone, main, 1);
  assert.deepEqual([back.rows.map((r) => r.key), R.restore(back, main, 1) === back], [['o0', 'o1', 'n1', 'o2', 'o3'], true]);
  assert.deepEqual(R.restore(R.remove(edit, 'o0'), main, 0).rows, edit.rows);
  assert.deepEqual(on(R.remove(added, 'n1')).items, [], 'back to the feed');
});
test('the best place for a stop is where it adds the least way', async () => {
  const { edit, stops } = await open();
  assert.equal(R.place(edit, KESKI, stops), 2);
  assert.equal(R.place(edit, PAIKATON, stops), 4);
});

/* ---------- a stop on the way ---------- */
test('a stop on the way keeps the shape and all other times, and its own time is an estimate', async () => {
  const o = await open(), { items, geo } = o.on(R.insert(o.edit, 2, KESKI)), [a, b] = items;
  assert.deepEqual(items.map((i) => [i.kind, i.trip.id, i.blocked, i.days]), [['changed', 'a', '', ALL.map(day)], ['changed', 'b', '', ALL.map(day)]]);
  assert.equal(geo.shape, null);
  assert.deepEqual(names(o, a), ['Alku', 'Koulu', 'Keski', 'Tori', 'Loppu']);
  assert.deepEqual([dep(a), a.next.est], [['10:00', '10:02', '10:03', '10:04', '10:06'], [false, false, true, false, false]]);
  assert.deepEqual([b.next.arr.map(hm), dep(b)], [['23:56', '23:58', '23:59', '24:00', '24:03'], ['23:56', '23:58', '23:59', '24:01', '24:03']], 'overnight, and the wait at Tori stays');
  assert.match(a.notes.join(' '), /estimate/);
});

/* ---------- a stop off the way ---------- */
test('a stop off the way is reached along the roads, there and back to the old route', async () => {
  const o = await open(), { items, geo } = o.on(later(R.insert(o.edit, 2, POHJOINEN), 'all')), [a, b] = items;
  assert.equal(a.blocked, '');
  assert.deepEqual(geo.pieces.map((p) => p.kind), ['feed', 'road', 'road', 'feed']);
  assert.deepEqual(geo.shape.points.map((p) => [+p.lat, +p.lon]), [[61.5, 23.7], [61.5, 23.71], [61.503, 23.71], [61.503, 23.715], [61.503, 23.72], [61.5, 23.72], [61.5, 23.73]]);
  assert.equal(geo.straight, 0);
  // 1199 m instead of 531 m. The trip runs at 15.9 km/h, so it needs 151 s more: 135 s to Pohjoinen and 136 s to Tori.
  assert.deepEqual([dep(a), a.next.est], [['10:00', '10:02', '10:04', '10:07', '10:09'], [false, false, true, true, true]]);
  assert.deepEqual(b.next.dep.map(hm).slice(-2), ['24:04', '24:06']);
  const d = geo.shape.points.map((p) => +p.dist);
  assert.ok(d.every((x, i) => !i || x > d[i - 1]) && Math.abs(d.at(-1) - 1.6 - 0.668 * 1.6 / 1.594) < 0.01, String(d));
  assert.ok(a.next.along.every((x, i, l) => !i || +x > +l[i - 1]) && +a.next.along.at(-1) <= d.at(-1), String(a.next.along));
});
test('a timing point of the feed is not moved silently, and not kept by driving too fast', async () => {
  const o = await open(), [a] = o.on(R.insert(o.edit, 2, POHJOINEN)).items;
  assert.match(a.blocked, /Loppu.*10:06.*timing point/s);
  const [kept] = o.on(R.insert(o.edit, 2, KESKI)).items;
  assert.equal(kept.next.dep.at(-1), clock('10:06'));
});
test('without a connection there is no line at all until the user accepts a straight one, which is never called a road', async () => {
  const o = await open(), edit = later(R.insert(o.edit, 2, SAARI), 'all'), none = o.on(edit);
  assert.match(none.items[0].blocked, /Koulu to Saari.*(not connected|no road)/);
  assert.deepEqual(none.geo.pieces.map((p) => [p.kind, p.points.length > 0]), [['feed', true], ['open', false], ['open', false], ['feed', true]]);
  assert.equal(none.geo.shape, null);
  const [k1, k2, k3] = [edit.rows[1].key, edit.rows[2].key, edit.rows[3].key], direct = o.on(R.way(R.way(edit, k1, k2, { mode: 'straight' }), k2, k3, { mode: 'straight' }));
  assert.equal(direct.items[0].blocked, '');
  assert.ok(direct.geo.straight > 2000);
  assert.match(direct.items[0].notes.join(' '), /straight line.*not a road/i);
  assert.match(direct.geo.shape.note, /straight line/i);
  assert.deepEqual(direct.geo.pieces[1].edges, ['straight']);
});
test('without road data the reason says so, and a tram is never put on roads', async () => {
  const o = await open(FEED(), null), edit = R.insert(o.edit, 2, POHJOINEN);
  assert.match(o.on(edit).items[0].blocked, /road file/);
  const tram = await open();
  assert.match(tram.on(R.insert(tram.edit, 2, POHJOINEN), null, { type: '0' }).items[0].blocked, /not a bus/);
});
test('a stop without a position is refused', async () => {
  const o = await open();
  assert.match(o.on(R.insert(o.edit, 2, PAIKATON)).items[0].blocked, /Paikaton.*position/);
});

/* ---------- detours between the same stops ---------- */
test('a detour between two stops passes the chosen point, and only this part of the shape changes', async () => {
  const o = await open(), { items: [a], geo } = o.on(later(R.way(o.edit, 'o1', 'o2', { mode: 'road', via: [{ lat: 61.503, lon: 23.715 }] }), 'all'));
  assert.deepEqual([a.blocked, a.next.stops, geo.pieces.map((p) => p.kind)], ['', [0, 1, 2, 3], ['feed', 'road', 'feed']]);
  assert.ok(geo.shape.points.some((p) => +p.lat === 61.503));
  assert.deepEqual(dep(a), ['10:00', '10:02', '10:07', '10:09']);
  assert.match(a.notes.join(' '), /follows roads/);
});
test('the road between two stops can be the same as the old route, then times stay', async () => {
  const o = await open(), { items: [a] } = o.on(R.way(o.edit, 'o1', 'o2', { mode: 'road' }));
  assert.deepEqual([dep(a), a.next.est.some(Boolean), a.blocked], [['10:00', '10:02', '10:04', '10:06'], false, '']);
});

/* ---------- removing ---------- */
test('removing a stop keeps the route and the other times, but not the wait there', async () => {
  const o = await open(), { items: [a, b], geo } = o.on(R.remove(o.edit, 'o2'));
  assert.deepEqual([geo.shape, dep(a), a.next.est], [null, ['10:00', '10:02', '10:06'], [false, false, false]]);
  assert.deepEqual(dep(b), ['23:56', '23:58', '24:03'], 'the timing point at the end stays');
  assert.deepEqual(dep(o.on(later(R.remove(o.edit, 'o2'), 'all')).items[1]), ['23:56', '23:58', '24:02']);
});
test('removing the first or last stop cuts the shape there and leaves a warning about signs', async () => {
  const o = await open(), { items: [a], geo } = o.on(R.remove(R.remove(o.edit, 'o0'), 'o3'));
  assert.deepEqual([names(o, a), dep(a)], [['Koulu', 'Tori'], ['10:02', '10:04']]);
  assert.deepEqual(geo.shape.points.map((p) => [+p.lat, +p.lon, +p.dist]), [[61.5, 23.71, 0], [61.5, 23.715, 0.267], [61.5, 23.72, 0.533]]);
  assert.match(a.notes.join(' '), /headsign/);
});
test('two of the old stops must stay', async () => {
  const o = await open(), e = ['o0', 'o1', 'o2'].reduce((x, k) => R.remove(x, k), R.insert(o.edit, 2, KESKI));
  assert.match(o.on(e).items[0].blocked, /two of the stops/i);
});

/* ---------- order ---------- */
test('a new order needs the way along roads, and moved stops get estimated times', async () => {
  const o = await open(), { items: [a], geo } = o.on(later(R.move(o.edit, 'o1', 1), 'all'));
  assert.deepEqual([names(o, a), a.blocked], [['Alku', 'Tori', 'Koulu', 'Loppu'], '']);
  assert.ok(a.next.est.filter(Boolean).length >= 2);
  assert.ok(a.next.dep.every((t, i, l) => !i || t > l[i - 1]));
  assert.ok(geo.pieces.some((p) => p.kind === 'road'));
  assert.match(a.notes.join(' '), /turn round/);
  assert.match((await open(FEED(), null)).on(R.move(o.edit, 'o1', 1)).items[0].blocked, /road file/);
});
test('a moved timing point is refused until timing points may move', async () => {
  const f = FEED(); f['stop_times.txt'] = f['stop_times.txt'].replace('a,10:02:00,10:02:00,0002,2,Loppu,3,0,0', 'a,10:02:00,10:02:00,0002,2,Loppu,3,0,1').replace('a,10:04:00,10:04:00,0003,3,Loppu,0,0,0', 'a,10:04:00,10:04:00,0003,3,Loppu,0,0,1');
  const o = await open(f), e = R.move(o.edit, 'o1', 1), at = (x) => o.on(x).items.find((i) => i.trip.id === 'a');
  assert.match(at(e).blocked, /timing point/);
  assert.equal(at(later(e, 'all')).blocked, '');
});
test('the same stop twice in a row is refused, but a stop that is served twice is fine', async () => {
  const o = await open(), twice = o.on(R.insert(o.edit, 2, KOULU)).items[0];
  assert.match(twice.blocked, /twice in a row/);
  assert.equal(o.on(later(R.insert(o.edit, 3, KOULU), 'all')).items[0].blocked, '');
});

/* ---------- loops ---------- */
test('a loop keeps both visits to a stop apart', async () => {
  const f = FEED();
  f['stop_times.txt'] += 'loop,12:00:00,12:00:00,0001,1,,0,0,1,\nloop,12:02:00,12:02:00,0002,2,,0,0,0,\nloop,12:08:00,12:08:00,0003,3,,0,0,0,\nloop,12:10:00,12:10:00,0002,4,,0,0,0,\nloop,12:12:00,12:12:00,0001,5,,0,0,1,\n';
  f['trips.txt'] += 'R7,SUN,loop,Alku,0,,ring\n';
  f['shapes.txt'] += [[61.5, 23.7], [61.5, 23.71], [61.503, 23.71], [61.503, 23.72], [61.5, 23.72], [61.5, 23.71], [61.5, 23.7]].map(([a, b], i) => `ring,${a},${b},${i + 1},${[0, 0.531, 0.865, 1.396, 1.73, 2.261, 2.792][i]}\n`).join('');
  const o = await open(f), p = o.patterns.find((x) => x.trips[0].id === 'loop'), run = (e) => R.items(e, p, { days: o.days, scope: null, stops: o.stops, shapes: o.shapes, roads: ROADS, type: '3' });
  const north = run(R.insert(R.start(p), 2, POHJOINEN)), south = run(R.insert(R.start(p), 3, KESKI));
  assert.deepEqual([north.geo.shape, dep(north.items[0])], [null, ['12:00', '12:02', '12:05', '12:08', '12:10', '12:12']]);
  assert.deepEqual([south.geo.shape, dep(south.items[0])], [null, ['12:00', '12:02', '12:08', '12:09', '12:10', '12:12']]);
  const one = run(R.remove(R.start(p), 'o3'));
  assert.deepEqual([one.items[0].next.from, dep(one.items[0])], [[0, 1, 2, 4], ['12:00', '12:02', '12:08', '12:12']]);
  const { files } = await save(o, north.items), d = rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'loop').map((r) => r.stop_id);
  assert.deepEqual(d, ['0001', '0002', '0006', '0003', '0002', '0001']);
});

/* ---------- times by hand ---------- */
test('a time set by hand is kept, moves what follows, and is not an estimate', async () => {
  const o = await open(), e = later(R.insert(o.edit, 2, POHJOINEN), 'all'), { items: [a, b] } = o.on(R.time(e, 'a', 'n1', clock('10:05')));
  assert.deepEqual([dep(a), a.next.est, a.next.manual], [['10:00', '10:02', '10:05', '10:07', '10:09'], [false, false, false, true, true], [false, false, true, false, false]]);
  assert.equal(hm(b.next.dep[2]), '24:00', 'other departures keep their estimate');
  assert.deepEqual(dep(o.on(R.time(R.time(e, 'a', 'n1', clock('10:05')), 'a', 'n1', null)).items[0]), dep(o.on(e).items[0]), 'and can be taken back');
});
test('a time by hand may move a timing point, and one that runs backwards is refused', async () => {
  const o = await open(), e = R.insert(o.edit, 2, POHJOINEN), at = (k, t) => o.on(R.time(e, 'a', k, clock(t))).items[0];
  assert.deepEqual([dep(at('o3', '10:08')), at('o3', '10:08').blocked], [['10:00', '10:02', '10:04', '10:06', '10:08'], '']);
  assert.match(at('n1', '10:01').blocked, /backwards|timing point/);
  assert.match(o.on(R.time(later(o.edit, 'all'), 'a', 'o3', clock('10:03'))).items[0].blocked, /backwards/);
});
test('a time by hand that would need more than 100 km/h is refused', async () => {
  const f = FEED(); f['stops.txt'] = f['stops.txt'].replace('0004,Loppu,61.5000,23.7300', '0004,Loppu,61.5000,23.8300'); f['shapes.txt'] = f['shapes.txt'].replace('23.7300', '23.8300');
  const o = await open(f);
  assert.match(o.on(R.time(later(o.edit, 'all'), 'a', 'o3', clock('10:05'))).items[0].blocked, /km\/h/);
});
test('a travel time by hand applies to every departure', async () => {
  const o = await open(), e = R.run(later(R.insert(o.edit, 2, POHJOINEN), 'all'), 'o1', 'n1', 180), { items } = o.on(e);
  assert.deepEqual(items.map((i) => hm(i.next.dep[2])), ['10:05', '24:01']);
  assert.deepEqual(items.map((i) => i.next.est[2]), [false, false]);
});
test('all other stops can keep their times if the way allows it', async () => {
  const o = await open(), near = o.on(later(R.insert(o.edit, 2, KESKI), 'hold')).items[0], far = o.on(later(R.insert(o.edit, 2, POHJOINEN), 'hold')).items[0];
  assert.deepEqual([dep(near), near.blocked], [['10:00', '10:02', '10:03', '10:04', '10:06'], '']);
  assert.match(far.blocked, /Tori.*10:04/s);
});
test('the speed for estimates can be set', async () => {
  const o = await open(), e = later(R.insert(o.edit, 2, POHJOINEN), 'all');
  assert.deepEqual(dep(o.on(R.set(e, { speed: 36 })).items[0]), ['10:00', '10:02', '10:04', '10:05', '10:07']);
});
test('a new first stop is served before the old one, and never before the service day starts', async () => {
  const f = FEED(); f['stop_times.txt'] += 'early,00:00:00,00:00:00,0002,1,,0,0,1,\nearly,00:02:00,00:02:00,0003,2,,0,0,1,\nnine,09:00:00,09:00:00,0002,1,,0,0,1,\nnine,09:02:00,09:02:00,0003,2,,0,0,1,\n'; f['trips.txt'] += 'R7,SUN,early,Tori,0,,\nR7,SUN,nine,Tori,0,,\n';
  const o = await open(f), p = o.patterns.find((x) => x.trips[0].id === 'early'), items = R.items(R.insert(R.start(p), 0, ALKU), p, { days: o.days, scope: null, stops: o.stops, shapes: o.shapes, roads: ROADS, type: '3' }).items;
  assert.match(items[0].blocked, /before the start of the service day/);
  assert.equal(items[1].blocked, '');
  assert.ok(items[1].next.dep[0] < clock('9:00') && hm(items[1].next.dep[1]) === '09:00');
});

/* ---------- whole feeds ---------- */
test('one date: the trip is split, everything else keeps its exact text', async () => {
  const before = FEED(), o = await open(before), { items } = o.on(later(R.insert(o.edit, 2, POHJOINEN), 'all'), ['20270106', '20270107']), { files, done } = await save(o, [items[0]]);
  assert.deepEqual(items[0].days, [day('20270106')]);
  for (const n of ['agency.txt', 'stops.txt', 'routes.txt', 'own_data.txt']) assert.equal(files[n], before[n], n);
  for (const n of ['shapes.txt', 'calendar.txt', 'calendar_dates.txt', 'stop_times.txt']) assert.ok(files[n].startsWith(before[n]), n);
  assert.deepEqual(rowsOf(files['trips.txt']).map((t) => [t.trip_id, t.service_id, t.shape_id]), [['a', 'SUN_u1', 'sh'], ['b', 'SUN', 'sh'], ['back', 'SUN', ''], ['c', 'SUN', 'sh'], ['a_u1', 'SUN_u2', 'sh_u1']]);
  assert.deepEqual(rowsOf(files['calendar_dates.txt']).map((r) => [r.service_id, r.date, r.exception_type]).filter(([s]) => s === 'SUN_u2'), [['SUN_u2', '20270106', '1']]);
  const rows = rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'a_u1');
  assert.deepEqual(rows.map((r) => [r.stop_id, r.arrival_time, r.departure_time, r.stop_sequence, r.pickup_type, r.drop_off_type, r.timepoint, r.stop_headsign]), [
    ['0001', '10:00:00', '10:00:00', '1', '0', '1', '1', 'Loppu'], ['0002', '10:02:00', '10:02:00', '2', '3', '0', '0', 'Loppu'], ['0006', '10:04:00', '10:04:00', '3', '', '', '0', 'Loppu'],
    ['0003', '10:07:00', '10:07:00', '4', '0', '0', '0', 'Loppu'], ['0004', '10:09:00', '10:09:00', '5', '1', '0', '0', '']]);
  const d = rows.map((r) => +r.shape_dist_traveled), end = +rowsOf(files['shapes.txt']).at(-1).shape_dist_traveled;
  assert.ok(d.every((x, i) => !i || x > d[i - 1]) && d.at(-1) <= end, String(d));
  assert.deepEqual(done.shapes.map((s) => [s.id, s.from]), [['sh_u1', 'sh']]);
});
test('all dates: edited in place in the right order, with the calendars, IDs and old shape untouched', async () => {
  const before = FEED(), o = await open(before), { items } = o.on(later(R.move(R.remove(R.insert(o.edit, 2, POHJOINEN), 'o0'), 'o2', 1), 'all')), { files, done } = await save(o, [items[0]]);
  assert.deepEqual([items[0].blocked, names(o, items[0])], ['', ['Koulu', 'Pohjoinen', 'Loppu', 'Tori']]);
  for (const n of ['agency.txt', 'stops.txt', 'routes.txt', 'own_data.txt', 'calendar.txt', 'calendar_dates.txt']) assert.equal(files[n], before[n], n);
  assert.deepEqual([done.services, done.added], [[], []]);
  const l = files['stop_times.txt'].split('\n');
  assert.deepEqual(l.slice(1, 5).map((x) => [x.split(',')[0], x.split(',')[3]]), [['a', '0002'], ['a', '0006'], ['a', '0004'], ['a', '0003']]);
  const seq = l.slice(1, 5).map((x) => +x.split(',')[4]);
  assert.ok(seq.every((x, i) => !i || x > seq[i - 1]), String(seq));
  assert.equal(l.slice(5).join('\n'), before['stop_times.txt'].split('\n').slice(5).join('\n'));
  assert.ok(files['shapes.txt'].startsWith(before['shapes.txt']));
});
test('removing a stop from the pattern leaves it in stops.txt and on other lines', async () => {
  const f = FEED(); f['stop_times.txt'] = f['stop_times.txt'].replace('c,07:06:00,07:06:00,0004,2', 'c,07:04:00,07:04:00,0003,2,,0,0,0,1.067\nc,07:06:00,07:06:00,0004,3');
  const o = await open(f), { files } = await save(o, o.on(R.remove(o.edit, 'o2')).items);
  assert.equal(files['stops.txt'], f['stops.txt']);
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.stop_id === '0003').map((r) => r.trip_id), ['c']);
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'a').map((r) => [r.stop_sequence, r.shape_dist_traveled]), [['1', '0'], ['2', '0.533'], ['4', '1.6']], 'numbers may have gaps');
});
test('rows of a trip that are not together, quotes and a missing last line break are handled', async () => {
  const f = FEED(), [head, ...l] = f['stop_times.txt'].trimEnd().split('\n');
  f['stop_times.txt'] = [head, l[0], l[4], l[2], l[5], l[1].replace('0002', '"0002"'), ...l.slice(6), l[3]].join('\n');
  const o = await open(f), { files } = await save(o, [o.on(R.insert(o.edit, 2, KESKI)).items[0]]);
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'a').map((r) => [r.stop_id, r.stop_sequence, r.departure_time]), [['0001', '1', '10:00:00'], ['0002', '2', '10:02:00'], ['0005', '3', '10:03:00'], ['0003', '4', '10:04:00'], ['0004', '5', '10:06:00']]);
  assert.ok(files['stop_times.txt'].includes('"0002"'));
});
test('only approved departures change, and a feed without shapes or timepoints stays without them', async () => {
  const f = FEED({ 'shapes.txt': null }); f['trips.txt'] = f['trips.txt'].replaceAll(',sh\n', ',\n');
  f['stop_times.txt'] = f['stop_times.txt'].split('\n').map((l) => l.split(',').slice(0, 8).join(',')).join('\n');
  const o = await open(f), { items, geo } = o.on(later(R.insert(o.edit, 2, POHJOINEN), 'all')), { files, done } = await save(o, [items[1]]);
  assert.deepEqual([geo.shape, items[0].blocked, done.shapes, files['shapes.txt']], [null, '', [], undefined]);
  assert.match(items[0].notes.join(' '), /no route shape/);
  assert.equal(files['stop_times.txt'].split('\n').slice(0, 5).join('\n'), f['stop_times.txt'].split('\n').slice(0, 5).join('\n'), 'trip a');
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'b').map((r) => r.stop_id), ['0001', '0002', '0006', '0003', '0004']);
});

test('stops without times stay without them, but a new end of the line gets an estimate', async () => {
  const f = FEED(); f['stop_times.txt'] = f['stop_times.txt'].replace('a,10:04:00,10:04:00', 'a,,').replace('a,10:02:00,10:02:00', 'a,,10:02:00');
  const o = await open(f), a = (e) => o.on(e).items[0], on = a(R.insert(o.edit, 2, KESKI));
  assert.deepEqual([on.next.arr.map(hm), on.next.dep.map(hm), on.next.est, on.blocked], [['10:00', null, '10:03', null, '10:06'], ['10:00', '10:02', '10:03', null, '10:06'], [false, false, true, false, false], '']);
  const end = a(R.remove(o.edit, 'o3'));
  assert.deepEqual([dep(end), end.next.est, end.blocked], [['10:00', '10:02', '10:04'], [false, false, true], '']);
  const { files } = await save(o, [on]);
  assert.deepEqual(rowsOf(files['stop_times.txt']).filter((r) => r.trip_id === 'a').map((r) => r.arrival_time + '|' + r.departure_time), ['10:00:00|10:00:00', '|10:02:00', '10:03:00|10:03:00', '|', '10:06:00|10:06:00']);
});
test('an edit without a real difference gives nothing to approve', async () => {
  const o = await open(), e = R.insert(o.edit, 2, KESKI);
  for (const x of [R.time(o.edit, 'a', 'o1', clock('10:02')), R.remove(R.run(e, 'o1', 'n1', 240), 'n1'), R.run(o.edit, 'o1', 'o2', 120)]) assert.deepEqual(o.on(x).items, []);
});

/* ---------- unsafe edits ---------- */
test('frequencies, translations and linked trips are protected', async () => {
  const first = async (files, change, scope) => { const o = await open(FEED(files)); return o.on(change(o.edit), scope).items.find((i) => i.trip.id === 'a').blocked; };
  const transfers = { 'transfers.txt': 'from_stop_id,to_stop_id,transfer_type,from_trip_id,to_trip_id\n0004,0004,4,a,back\n' }, add = (e) => R.insert(e, 2, KESKI);
  assert.match(await first({ 'frequencies.txt': 'trip_id,start_time,end_time,headway_secs\na,06:00:00,09:00:00,600\n' }, add), /frequen/);
  assert.match(await first({ 'translations.txt': 'table_name,field_name,language,translation,record_id,record_sub_id\nstop_times,stop_headsign,sv,Slut,a,4\n' }, add), /translations/);
  assert.equal(await first(transfers, add), '');
  assert.match(await first(transfers, (e) => R.remove(e, 'o3')), /transfers/);
  assert.match(await first(transfers, add, ['20270106']), /some of its dates/);
});
test('a feed whose shape cannot be read blocks changes of the route, but not of times', async () => {
  const o = await open(FEED({ 'shapes.txt': 'shape_id,shape_pt_lat\nsh,61.5\n' }));
  assert.match(o.on(R.insert(o.edit, 2, KESKI)).items[0].blocked, /shape/);
  assert.equal(o.on(R.time(later(o.edit, 'all'), 'a', 'o2', clock('10:05'))).items[0].blocked, '');
});
test('a vehicle that would be in two places loses its block, and a new end of the line gets a note', async () => {
  const f = FEED(); f['trips.txt'] = f['trips.txt'].replace('a,Loppu,0,,', 'a,Loppu,0,K1,').replace('c,Loppu,0,,', 'c,Loppu,0,K1,'); f['stop_times.txt'] = f['stop_times.txt'].replaceAll('07:00:00', '10:07:00').replaceAll('07:06:00', '10:12:00');
  const o = await open(f), { items } = o.on(later(R.insert(o.edit, 2, POHJOINEN), 'all')), { files, done } = await save(o, [items[0]]);
  assert.deepEqual([done.cleared, rowsOf(files['trips.txt'])[0].block_id], [['a'], '']);
  assert.match(o.on(R.remove(o.edit, 'o3')).items[0].notes.join(' '), /vehicle block K1/);
});
test('the writer checks edited trips again and refuses a plan that does not match', async () => {
  const o = await open(), { items } = o.on(later(R.insert(o.edit, 2, POHJOINEN), 'all')), plan = C.plan([items[0]], { days: o.days, weekly: new Set(o.got.weekly), mates: [] }), bad = (change) => o.feed.write({ ...plan, trips: { a: { ...plan.trips.a, ...change } } }, [items[0]], () => {});
  await assert.rejects(bad({ dep: plan.trips.a.dep.map((t) => t + 60) }), /check of the updated feed failed/);
  await assert.rejects(bad({ stops: [0, 1, 4, 2, 3] }), /check of the updated feed failed/);
  await assert.rejects(bad({ along: plan.trips.a.along.map(() => '9') }), /check of the updated feed failed/);
  await assert.rejects(bad({ est: plan.trips.a.est.map(() => false) }), /check of the updated feed failed/);
});
test('approvals are bound to stops, times, geometry and dates', async () => {
  const o = await open(), e = later(R.insert(o.edit, 2, POHJOINEN), 'all'), stamp = (x, scope) => C.stamp(o.on(x, scope).items[0]), base = stamp(e);
  assert.equal(stamp(e), base);
  for (const x of [R.time(e, 'a', 'n1', clock('10:05')), R.way(e, 'o1', 'n1', { mode: 'straight' }), R.remove(e, 'o0'), R.set(e, { speed: 60 })]) assert.notEqual(stamp(x), base);
  assert.notEqual(stamp(e, ['20270106']), base);
});

/* ---------- views and report ---------- */
test('the timetable view shows removed, moved and added stops', async () => {
  const o = await open(), { items: [a] } = o.on(R.remove(R.insert(o.edit, 2, KESKI), 'o1')), g = C.grid([a], () => true), col = g.columns[0].cells.map((c) => [o.stops[c.stop].name, hm(c.before), hm(c.after), c.state]);
  assert.deepEqual(col, [['Alku', '10:00', '10:00', 'same'], ['Koulu', '10:02', null, 'removed'], ['Keski', null, '10:03', 'new'], ['Tori', '10:04', '10:04', 'same'], ['Loppu', '10:06', '10:06', 'same']]);
});
test('the report says exactly what is in the ZIP', async () => {
  const o = await open(), edit = R.time(later(R.remove(R.insert(o.edit, 2, POHJOINEN), 'o0'), 'all'), 'a', 'n1', clock('10:05')), { items, geo } = o.on(edit, ['20270106']), run = await save(o, [items[0]]);
  const log = C.report({ feed: { name: 'feed.zip', bytes: 1 }, timetable: null, updated: 'x.zip', result: { items, outside: [], scope: [day('20270106')] }, items: [items[0]], done: run.done, routes: o.feed.summary.routes, stops: o.stops, edit: R.summary(edit, o.main, geo, o.stops, 'tiet.geojson') });
  const [x] = log.approved, t = rowsOf(run.files['trips.txt']).find((r) => r.trip_id === x.written.trip_id), rows = rowsOf(run.files['stop_times.txt']).filter((r) => r.trip_id === t.trip_id), now = x.stop_times.filter((s) => s.after);
  assert.deepEqual([x.dates, x.written.shape_id, x.written.service_id, x.written.other_dates], [['20270106'], t.shape_id, t.service_id, ['20270103', '20270117']]);
  assert.deepEqual(now.map((s) => [s.stop_id, s.after.arrival, s.after.departure, s.estimated]), rows.map((r) => [r.stop_id, r.arrival_time, r.departure_time, r.timepoint === '0' && r.stop_id !== '0002']));
  assert.deepEqual(x.stop_times.map((s) => [s.stop_id, s.change]), [['0001', 'removed stop'], ['0002', 'unchanged'], ['0006', 'added stop'], ['0003', 'new time'], ['0004', 'new time']]);
  assert.deepEqual(x.stop_times.map((s) => s.set_by_hand), [false, false, true, false, false]);
  assert.deepEqual(log.new_stops, []);
  assert.match(log.new_shapes[0].note, /road/);
  assert.deepEqual(log.route_edit.stops.added.map((s) => s.stop_id), ['0006']);
  assert.deepEqual(log.route_edit.stops.removed.map((s) => s.stop_id), ['0001']);
  assert.deepEqual(log.route_edit.segments.map((s) => s.source), ['road file', 'road file', 'route shape of the feed']);
  assert.deepEqual([log.not_approved.map((n) => n.feed_trip), log.estimated_times], [['b'], 2]);
});
