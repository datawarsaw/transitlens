'use strict';
// node --test   (no dependencies; all lines, stops, dates and times are invented)
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const { zip } = require('../match/test-zip.js');
const C = require('../update/update-core.js'), U = require('../update/update-feed.js'), T = require('./times-core.js');

const day = C.toDay, sec = (s) => { const [h, m, x = 0] = s.split(':').map(Number); return h * 3600 + m * 60 + x; }, min = (n) => n * 60;
/* Line R7 towards Loppu: a, b, c serve four stops, "fast" skips Koulu, "night" starts at 23:56. Tori has a stay of one minute in a,
   Koulu has no time in c. Service SUN has an added and a removed date and is shared with line R8. */
const FEED = (change = {}) => ({
  'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\nT,Testi,https://example.com,Europe/Helsinki\n',
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\n0001,Alku,61.5000,23.7000\n0002,Koulu,61.5000,23.7100\n0003,Tori,61.5000,23.7200\n0004,Loppu,61.5000,23.7300\n',
  'routes.txt': 'route_id,agency_id,route_short_name,route_long_name,route_type\nR7,T,7,Pitkä,3\nR8,T,8,Muu,3\n',
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nSUN,0,0,0,0,0,0,1,20270103,20270117\n',
  'calendar_dates.txt': 'service_id,date,exception_type\nSUN,20270106,1\nSUN,20270110,2\nMON,20270104,1\n',
  'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,block_id,trip_short_name\nR7,SUN,a,Loppu,0,V1,11\nR7,SUN,b,Loppu,0,,12\nR7,SUN,c,Loppu,0,,13\nR7,SUN,fast,Loppu,0,,14\nR7,SUN,night,Loppu,0,,15\nR7,MON,early,Loppu,0,,16\nR7,SUN,back,Alku,1,,\nR8,SUN,other,Loppu,0,V1,\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,timepoint,own\n'
    + 'a,7:00:00,7:00:00,0001,5,1,"x, y"\na,7:04:00,7:04:00,0002,6,0,\na,7:08:00,7:09:00,0003,8,1,\na,7:13:00,7:13:00,0004,9,1,\n'
    + 'b,07:30:00,07:30:00,0001,1,1,\nb,07:34:00,07:34:00,0002,2,0,\nb,07:38:00,07:38:00,0003,3,0,\nb,07:42:00,07:42:00,0004,4,1,\n'
    + 'c,08:00:00,08:00:00,0001,1,1,\nc,,,0002,2,0,\nc,08:08:00,08:08:00,0003,3,0,\nc,08:12:00,08:12:00,0004,4,1,\n'
    + 'fast,08:30:00,08:30:00,0001,1,1,\nfast,08:36:00,08:36:00,0003,2,0,\nfast,08:40:00,08:40:00,0004,3,1,\n'
    + 'night,23:56:00,23:56:00,0001,1,1,\nnight,24:00:00,24:00:00,0002,2,0,\nnight,24:04:00,24:04:00,0003,3,0,\nnight,24:08:00,24:08:00,0004,4,1,\n'
    + 'early,00:01:00,00:01:00,0002,1,1,\nearly,00:05:00,00:05:00,0003,2,0,\nearly,00:09:00,00:09:00,0004,3,1,\n'
    + 'back,06:00:00,06:00:00,0004,1,1,\nback,06:06:00,06:06:00,0001,2,1,\nother,07:20:00,07:20:00,0001,1,1,\nother,07:26:00,07:26:00,0004,2,1,\n',
  'own_data.txt': 'x\nä\n', ...change,
});
const SUNDAYS = ['20270103', '20270106', '20270117'];
const zipped = (files) => zip(files);
async function unzip(blob) {
  const { directory, packed } = require('../match/feed-reader.js'), out = {};
  for (const e of await directory(blob)) { const b = Buffer.from(await (await packed(blob, e)).arrayBuffer()); out[e.name] = (e.method ? zlib.inflateRawSync(b) : b).toString('utf8'); }
  return out;
}
async function open(files = FEED()) {
  const feed = await U.open(zipped(files), 'feed.zip'), got = await feed.load([0]), days = new Map(got.days.map(([id, l]) => [id, new Set(l)])), all = T.groups(got.trips), g = all[0], stops = feed.summary.stops;
  const on = (edit, scope = null) => T.items(edit, g, { days, scope: scope && new Set(scope.map(day)), stops, type: '3' });
  const survey = (edit, options = {}, scope = null) => T.survey(edit, g, { days, scope: scope && new Set(scope.map(day)), options: { row: 0, target: null, tolerance: 120, closest: 120, ...options }, mates: got.mates });
  return { files, feed, got, days, all, g, stops, on, survey, edit: T.start() };
}
async function save(o, items) {
  const done = await o.feed.write(C.plan(items, { days: o.days, weekly: new Set(o.got.weekly), mates: o.got.mates }), items, () => {});
  return { done, files: await unzip(done.blob) };
}
const lines = (text, id) => text.split('\n').filter((l) => l.startsWith(id + ',')), times = (o, edit, id) => { const v = T.get(edit, o.g, id); return v.arr.map((a, k) => (a === v.dep[k] ? (a === null ? null : T.hm(a)) : T.hm(a) + '/' + T.hm(v.dep[k]))); };
const dates = (l) => l.map(C.fromDay);

/* ---------- matrix ---------- */
test('one matrix for a direction: skipped stops and stops without a time keep their places', async () => {
  const { all, g } = await open();
  assert.deepEqual(all.map((x) => [x.direction, x.stops, x.trips.map((t) => t.id)]), [['0', [0, 1, 2, 3], ['early', 'a', 'b', 'c', 'fast', 'night']], ['1', [3, 0], ['back']]]);
  assert.deepEqual([g.rows.get('fast'), g.rows.get('early'), g.rows.get('c')], [[0, 2, 3], [1, 2, 3], [0, 1, 2, 3]]);
});
test('patterns are put together in order, also with branches and a stop served twice', () => {
  const trip = (id, stops, direction = '0') => ({ id, route: 0, direction, service: 'S', stops, arr: stops.map((_, i) => i * 60), dep: stops.map((_, i) => i * 60), headsign: '' });
  const gs = T.groups([trip('a', [1, 2, 3, 4, 1]), trip('b', [1, 2, 3, 4, 1]), trip('c', [0, 1, 2, 9, 4, 1]), trip('d', [4, 3, 2, 1], ''), trip('e', [1, 2, 3, 4], '')]);
  for (const g of gs) for (const t of g.trips) { const r = g.rows.get(t.id); assert.deepEqual(r.map((x) => g.stops[x]), t.stops); assert.ok(r.every((x, i) => !i || x > r[i - 1]), 'rows go down'); }
  assert.equal(gs.length, 3, 'without direction_id, opposite ways are still apart');
  assert.deepEqual(gs[0].stops[0], 0);
});

/* ---------- editing ---------- */
test('a whole departure moves with its stays, its empty cells and its night', async () => {
  const o = await open(), e = T.shift(o.edit, o.g, ['a', 'c', 'night'], min(5));
  assert.deepEqual([times(o, e, 'a'), times(o, e, 'c'), times(o, e, 'night')], [['07:05', '07:09', '07:13/07:14', '07:18'], ['08:05', null, '08:13', '08:17'], ['24:01', '24:05', '24:09', '24:13']]);
  assert.deepEqual(T.shift(e, o.g, ['a', 'c', 'night'], -min(5)).trips, {}, 'moving back is no change');
  assert.deepEqual(o.edit, T.start(), 'an edit is never changed');
});
test('one time moves alone, with later stops, or with the whole departure', async () => {
  const o = await open(), set = (k, part, t, reach) => times(o, T.setTime(o.edit, o.g, 'a', k, part, sec(t), reach), 'a');
  assert.deepEqual(set(2, 'stop', '07:11', 'stop'), ['07:00', '07:04', '07:10/07:11', '07:13']);
  assert.deepEqual(set(2, 'stop', '07:11', 'later'), ['07:00', '07:04', '07:10/07:11', '07:15']);
  assert.deepEqual(set(2, 'stop', '07:11', 'trip'), ['07:02', '07:06', '07:10/07:11', '07:15']);
  assert.deepEqual(set(2, 'dep', '07:10', 'stop'), ['07:00', '07:04', '07:08/07:10', '07:13']);
  assert.deepEqual(set(2, 'dep', '07:10', 'later'), ['07:00', '07:04', '07:08/07:10', '07:14']);
  assert.deepEqual(set(2, 'arr', '07:07', 'stop'), ['07:00', '07:04', '07:07/07:09', '07:13']);
  assert.deepEqual(set(2, 'arr', '07:07', 'later'), ['07:00', '07:04', '07:07/07:08', '07:12']);
  assert.equal(T.setTime(o.edit, o.g, 'c', 1, 'stop', sec('08:04'), 'stop'), o.edit, 'a stop without a time stays without one');
});
test('journey time: percent of the travel time, stays keep their length, twice is the same as once', async () => {
  const o = await open(), plan = { bands: [{ from: sec('07:00'), to: sec('07:30'), pct: 150 }], other: 100 };
  const one = T.profile(o.edit, o.g, ['a', 'b'], plan).edit, two = T.profile(one, o.g, ['a', 'b'], plan).edit;
  assert.deepEqual([times(o, one, 'a'), times(o, one, 'b')], [['07:00', '07:06', '07:12/07:13', '07:19'], ['07:30', '07:34', '07:38', '07:42']]);
  assert.deepEqual(two, one);
  assert.deepEqual(T.profile(one, o.g, ['a'], { bands: [], other: 100 }).edit.trips, {}, '100% is the feed again');
  const odd = times(o, T.profile(o.edit, o.g, ['a'], { bands: [], other: 110 }).edit, 'a');
  assert.deepEqual(odd, ['07:00', '07:04', '07:09/07:10', '07:14'], 'whole minutes stay whole, and rounding does not add up');
  assert.deepEqual(times(o, T.profile(T.shift(o.edit, o.g, ['night'], min(4)), o.g, ['night'], { bands: [{ from: sec('24:00'), to: sec('25:00'), pct: 200 }], other: 100 }).edit, 'night'), ['24:00', '24:08', '24:16', '24:24']);
});
test('stay: at one stop or at all stops between, later stops move, and it can be taken back', async () => {
  const o = await open(), at = (row, s) => T.dwell(o.edit, o.g, ['a', 'fast'], row, s);
  assert.deepEqual(times(o, at(2, 180).edit, 'a'), ['07:00', '07:04', '07:08/07:11', '07:15']);
  assert.deepEqual(times(o, at(2, 0).edit, 'a'), ['07:00', '07:04', '07:08', '07:12']);
  assert.deepEqual(times(o, at(null, 30).edit, 'a'), ['07:00', '07:04/07:04:30', '07:08:30/07:09', '07:13']);
  assert.deepEqual(at(1, 60).none, ['fast'], 'a stop that is not served is reported');
  const both = T.profile(at(2, 180).edit, o.g, ['a'], { bands: [], other: 150 }).edit;
  assert.deepEqual(times(o, both, 'a'), ['07:00', '07:06', '07:12/07:15', '07:21']);
});
test('typed times are not overwritten by rules unless the user says so', async () => {
  const o = await open(), hand = T.setTime(o.edit, o.g, 'b', 1, 'stop', sec('07:35'), 'stop'), plan = { bands: [], other: 200 }, soft = T.profile(hand, o.g, ['a', 'b'], plan), hard = T.profile(hand, o.g, ['a', 'b'], plan, true);
  assert.deepEqual([soft.skipped, times(o, soft.edit, 'b')], [['b'], ['07:30', '07:35', '07:38', '07:42']]);
  assert.deepEqual([hard.skipped, times(o, hard.edit, 'b')], [[], ['07:30', '07:38', '07:46', '07:54']]);
});

test('a time that was typed while the whole departure moves is typed too', async () => {
  const o = await open(), e = T.setTime(o.edit, o.g, 'b', 2, 'stop', sec('07:40'), 'trip'), plan = { bands: [], other: 200 };
  assert.deepEqual([times(o, e, 'b'), T.get(e, o.g, 'b').how], [['07:32', '07:36', '07:40', '07:44'], ['moved', 'moved', 'hand', 'moved']]);
  assert.deepEqual([T.profile(e, o.g, ['b'], plan).skipped, T.dwell(e, o.g, ['b'], 1, 60).skipped, T.profile(e, o.g, ['b'], plan, true).skipped], [['b'], ['b'], []]);
  const { edit, made } = T.copies(o.edit, o.g, 'b', [sec('09:00')], { days: o.days, scope: null });
  assert.deepEqual(T.profile(T.setTime(edit, o.g, made[0], 2, 'stop', sec('09:10'), 'trip'), o.g, made, plan).skipped, made);
});

/* ---------- new departures ---------- */
test('a copy of a departure with a journey time does not stretch it twice', async () => {
  const o = await open(), opt = { days: o.days, scope: null }, plan = { bands: [], other: 150 }, long = T.dwell(T.profile(o.edit, o.g, ['b'], plan).edit, o.g, ['b'], 1, 60).edit, at = (more) => { const { edit, made } = T.copies(long, o.g, 'b', [sec('09:00')], { ...opt, ...more }); return [times(o, edit, made[0]), T.get(edit, o.g, made[0]).pct]; };
  const want = [['09:00', '09:06/09:07', '09:13', '09:19'], 150];
  assert.deepEqual([at({}), at({ plan })], [want, want]);
  assert.deepEqual(at({ plan: { bands: [], other: 100 } }), [['09:00', '09:04/09:05', '09:09', '09:13'], 100]);
});
test('a departure in the same minute counts as already there', async () => {
  const o = await open(FEED({ 'stop_times.txt': FEED()['stop_times.txt'].replaceAll(/^(b,.*?:.*?:)00(,.*?:.*?:)00/gm, '$120$220') })), got = T.generate(o.edit, o.g, 'b', { from: sec('07:30'), to: sec('07:45'), every: min(15) }, { days: o.days, scope: null });
  assert.deepEqual([times(o, o.edit, 'b')[0], got.skipped.map(T.hm), got.made.length], ['07:30:20', ['07:30'], 1]);
});
test('departures every 15, 30 and 60 minutes, without putting one on top of another', async () => {
  const o = await open(), opt = { days: o.days, scope: null }, at = (every, to = '08:30') => T.generate(o.edit, o.g, 'b', { from: sec('07:00'), to: sec(to), every: min(every) }, opt);
  const got = at(15);
  assert.deepEqual(got.skipped.map(T.hm), ['07:00', '07:30', '08:00'], 'fast leaves at 08:30 too, but has other stops');
  assert.deepEqual(got.made.map((id) => times(o, got.edit, id)[0]), ['07:15', '07:45', '08:15', '08:30']);
  assert.deepEqual([at(30, '09:30').made.length, at(60, '10:00').made.length, at(7, '07:20').made.length], [3, 2, 2]);
  assert.throws(() => at(1, '23:00'), /Up to 200/);
  assert.throws(() => at(15, '06:00'), /must not be before/);
  const again = T.generate(got.edit, o.g, 'b', { from: sec('07:00'), to: sec('08:30'), every: min(15) }, opt);
  assert.deepEqual(again.made, [], 'the same step again adds nothing');
  const night = T.generate(o.edit, o.g, 'night', { from: sec('23:30'), to: sec('25:00'), every: min(30) }, opt);
  assert.deepEqual(times(o, night.edit, night.made.at(-1)), ['25:00', '25:04', '25:08', '25:12']);
});
test('a copy takes the times that are shown, and a journey time profile by its own first departure', async () => {
  const o = await open(), e = T.dwell(o.edit, o.g, ['b'], 1, 120).edit, opt = { days: o.days, scope: null, plan: { bands: [{ from: sec('08:00'), to: sec('09:00'), pct: 150 }], other: 100 } };
  const got = T.generate(e, o.g, 'b', { from: sec('07:45'), to: sec('08:15'), every: min(30) }, opt);
  assert.deepEqual(got.made.map((id) => times(o, got.edit, id)), [['07:45', '07:49/07:51', '07:55', '07:59'], ['08:15', '08:21/08:23', '08:29', '08:35']]);
});
test('moving a new departure onto an existing one cannot be approved', async () => {
  const o = await open(), { edit, made } = T.copies(o.edit, o.g, 'b', [sec('07:40')], { days: o.days, scope: null });
  assert.equal(o.on(edit)[0].blocked, '');
  assert.match(o.on(T.shift(edit, o.g, made, -min(10)))[0].blocked, /already there \(trip b\)/);
});

/* ---------- conflicts ---------- */
test('intervals: a change of the timetable is regular, a single odd gap is not', () => {
  const run = (id, t) => ({ id, trip: { stops: [0, 1] }, rows: [0, 1], arr: [t, t + 300], dep: [t, t + 300] }), look = (list, more) => T.headways(list.map((m, i) => run('t' + String(i).padStart(2, '0'), min(m))), { row: 0, ...more }).gaps.map((g) => g.state);
  assert.deepEqual(look([0, 15, 30, 60, 90, 120]), ['ok', 'ok', 'ok', 'ok', 'ok']);
  assert.deepEqual(look([0, 15, 30, 50, 60, 75, 90]), ['ok', 'ok', 'irregular', 'irregular', 'ok', 'ok']);
  assert.deepEqual(look([0, 15, 31, 46]), ['ok', 'ok', 'ok']);
  assert.deepEqual(look([0, 15, 31, 46, 61], { tolerance: 0 }), ['irregular', 'irregular', 'ok', 'ok']);
  assert.deepEqual(look([0, 15, 30, 60], { target: min(15) }), ['ok', 'ok', 'irregular']);
  assert.deepEqual(look([0, 1, 15]), ['close', 'irregular']);
});
test('conflicts: overtaking, same times, too close, same vehicle, and only new ones are "fresh"', async () => {
  const o = await open(), kinds = (l) => l.filter((c) => c.fresh && c.type !== 'gap').map((c) => [c.type, ...c.ids]);
  assert.deepEqual(kinds(o.survey(o.edit)), []);
  const slow = T.setTime(T.setTime(o.edit, o.g, 'a', 3, 'stop', sec('07:50'), 'stop'), o.g, 'a', 2, 'stop', sec('07:36'), 'stop');
  assert.deepEqual(kinds(o.survey(slow)), [['pass', 'a', 'b'], ['block', 'a', 'other']]);
  assert.deepEqual(kinds(o.survey(T.shift(o.edit, o.g, ['b'], min(30) - 60))), [['close', 'b', 'c']]);
  const { edit, made } = T.copies(o.edit, o.g, 'b', [sec('07:40')], { days: o.days, scope: null });
  assert.deepEqual(kinds(o.survey(T.shift(edit, o.g, made, -min(10)))), [['twin', '+1', 'b']]);
});
test('departures after midnight are compared with the next service day', async () => {
  const o = await open(), found = o.survey(T.shift(o.edit, o.g, ['night'], min(3))).filter((c) => c.before);
  assert.deepEqual(found, [], 'at Alku nothing leaves early');
  const e = T.shift(o.edit, o.g, ['night'], min(1)), tight = o.survey(e, { row: 1 }).filter((c) => c.type === 'close');
  assert.deepEqual(tight.map((c) => [c.ids, c.before, dates(c.days), c.gap]), [[['early', 'night'], 'night', ['20270104'], 0]]);
});
test('conflicts have their dates, and dates outside the scope keep the feed', async () => {
  const o = await open(), close = T.shift(o.edit, o.g, ['b'], min(29));
  assert.deepEqual(dates(o.survey(close).find((c) => c.type === 'close').days), SUNDAYS);
  assert.deepEqual(dates(o.survey(close, {}, ['20270106']).find((c) => c.type === 'close').days), ['20270106']);
});
test('impossible times are named and cannot be approved', async () => {
  const o = await open(), why = (id, k, part, t) => o.on(T.setTime(o.edit, o.g, id, k, part, sec(t), 'stop'))[0].blocked;
  assert.match(why('b', 1, 'stop', '07:39'), /backwards from Koulu 07:39 to Tori 07:38/);
  assert.match(why('a', 2, 'dep', '07:07'), /departure 07:07 is before the arrival 07:08/);
  assert.match(o.on(T.shift(o.edit, o.g, ['early'], -min(2)))[0].blocked, /before the start of the service day/);
  const far = await open(FEED({ 'stops.txt': FEED()['stops.txt'].replace('0003,Tori,61.5000', '0003,Tori,61.8000') }));
  assert.match(far.on(T.setTime(far.edit, far.g, 'b', 1, 'stop', sec('07:36'), 'stop'))[0].blocked, /more than 100 km\/h/);
  assert.equal(far.on(T.shift(far.edit, far.g, ['b'], 60))[0].blocked, '', 'what the feed says already is no reason');
});
test('typing: night times, seconds and slips over midnight', () => {
  assert.deepEqual(['7:05', '24:10', '07.05', '7:05:30', '7:5', '48:00', 'x', ''].map(T.read), [sec('7:05'), sec('24:10'), sec('7:05'), sec('7:05:30'), null, null, null, null]);
  assert.deepEqual([T.slip(sec('24:08'), sec('00:10')), T.slip(sec('00:08'), sec('24:10')), T.slip(sec('14:00'), sec('01:00')), T.slip(sec('23:50'), sec('24:10'))], [sec('24:10'), sec('00:10'), null, null]);
});

/* ---------- ZIP ---------- */
test('the ZIP has exactly the approved times, and everything else keeps its text', async () => {
  const o = await open(), e = T.setTime(T.shift(o.edit, o.g, ['c'], 60), o.g, 'a', 3, 'stop', sec('07:14'), 'stop'), { done, files } = await save(o, o.on(e));
  const want = o.files['stop_times.txt'].replace('a,7:13:00,7:13:00', 'a,07:14:00,07:14:00').replace('c,08:00:00,08:00:00', 'c,08:01:00,08:01:00').replace('c,08:08:00,08:08:00', 'c,08:09:00,08:09:00').replace('c,08:12:00,08:12:00', 'c,08:13:00,08:13:00');
  assert.equal(files['stop_times.txt'], want);
  for (const name of Object.keys(o.files)) if (name !== 'stop_times.txt') assert.equal(files[name], o.files[name], name);
  assert.deepEqual(done.files.find((f) => f.name === 'stop_times.txt'), { name: 'stop_times.txt', kept: 22, changed: 4, dropped: 0, added: 0, same: false });
});
test('new departures: own IDs, the same service, all columns of the copied trip, no vehicle', async () => {
  const o = await open(), { edit } = T.generate(o.edit, o.g, 'a', { from: sec('24:30'), to: sec('24:45'), every: min(15) }, { days: o.days, scope: null }), { done, files } = await save(o, o.on(edit));
  assert.ok(files['trips.txt'].startsWith(o.files['trips.txt']) && files['stop_times.txt'].startsWith(o.files['stop_times.txt']));
  assert.deepEqual(lines(files['trips.txt'], 'R7').slice(-2), ['R7,SUN,a_u1,Loppu,0,,11', 'R7,SUN,a_u2,Loppu,0,,11']);
  assert.deepEqual(lines(files['stop_times.txt'], 'a_u2'), ['a_u2,24:45:00,24:45:00,0001,5,1,"x, y"', 'a_u2,24:49:00,24:49:00,0002,6,0,', 'a_u2,24:53:00,24:54:00,0003,8,1,', 'a_u2,24:58:00,24:58:00,0004,9,1,']);
  assert.deepEqual([files['calendar.txt'], files['calendar_dates.txt'], done.services], [o.files['calendar.txt'], o.files['calendar_dates.txt'], []]);
});
test('only on a holiday: own service, the shared one and the other dates stay', async () => {
  const o = await open(), e = T.copies(T.shift(o.edit, o.g, ['b'], min(2)), o.g, 'c', [sec('09:00')], { days: o.days, scope: new Set([day('20270106')]) }).edit, { files } = await save(o, o.on(e, ['20270106']));
  const back = await (await U.open(zipped(files), 'x.zip')).load([0, 1]), days = new Map(back.days), on = (d) => back.trips.filter((t) => t.direction === '0' && days.get(t.service).includes(day(d))).map((t) => T.hm(T.begin(t))).sort();
  assert.deepEqual([on('20270106'), on('20270103')], [['07:00', '07:20', '07:32', '08:00', '08:30', '09:00', '23:56'], ['07:00', '07:20', '07:30', '08:00', '08:30', '23:56']]);
  assert.deepEqual(dates(days.get('SUN')), SUNDAYS);
  assert.ok(files['calendar.txt'].startsWith(o.files['calendar.txt']) && files['calendar_dates.txt'].startsWith(o.files['calendar_dates.txt']));
});
test('a trip whose vehicle would be needed twice loses its block, as announced', async () => {
  const o = await open(), e = T.shift(o.edit, o.g, ['a'], min(10)), { done, files } = await save(o, o.on(e));
  assert.deepEqual([o.survey(e).filter((c) => c.type === 'block').map((c) => c.ids), done.cleared], [[['a', 'other']], ['a']]);
  assert.match(files['trips.txt'], /R7,SUN,a,Loppu,0,,11/);
  assert.match(files['trips.txt'], /R8,SUN,other,Loppu,0,V1,/);
});
test('trips by frequency and trips that other files refer to are protected', async () => {
  const o = await open(FEED({ 'frequencies.txt': 'trip_id,start_time,end_time,headway_secs\nb,07:30:00,08:30:00,600\n', 'transfers.txt': 'from_stop_id,to_stop_id,transfer_type,from_trip_id\n0001,0002,1,c\n' }));
  assert.match(o.on(T.shift(o.edit, o.g, ['b'], 60))[0].blocked, /frequencies/);
  assert.match(o.on(T.copies(o.edit, o.g, 'b', [sec('09:00')], { days: o.days, scope: null }).edit)[0].blocked, /cannot be copied/);
  const c = T.shift(o.edit, o.g, ['c'], 60);
  assert.match(o.on(c, ['20270106'])[0].blocked, /transfers.txt: 1/);
  assert.deepEqual([o.on(c)[0].blocked, o.on(c)[0].notes.length], ['', 2]);
});
test('an approval belongs to exact times', async () => {
  const o = await open(), stamp = (e) => C.stamp(o.on(e)[0]), e = T.shift(o.edit, o.g, ['b'], 60);
  assert.equal(stamp(e), stamp(T.shift(T.shift(o.edit, o.g, ['b'], 120), o.g, ['b'], -60)));
  assert.notEqual(stamp(e), stamp(T.shift(e, o.g, ['b'], 1)));
  assert.deepEqual(Object.keys(T.only(T.shift(e, o.g, ['a'], 60), new Set(['a'])).trips), ['a']);
});
test('the report says who set each time and agrees with the ZIP', async () => {
  const o = await open(), e = T.copies(T.setTime(o.edit, o.g, 'b', 1, 'stop', sec('07:35'), 'later'), o.g, 'a', [sec('09:00')], { days: o.days, scope: null }).edit, items = o.on(e), { done } = await save(o, items);
  const log = C.report({ feed: { name: 'f', bytes: 1 }, timetable: null, updated: 'g', result: { items, outside: [], scope: [] }, items, done, routes: o.feed.summary.routes, stops: o.stops, studio: { x: 1 } });
  assert.deepEqual(log.approved.map((a) => [a.type, a.written.trip_id, a.stop_times.map((s) => [s.after.departure, s.set_by])]), [['changed', 'b', [['07:30:00', 'feed'], ['07:35:00', 'hand'], ['07:39:00', 'moved'], ['07:43:00', 'moved']]], ['added', 'a_u1', [['09:00:00', 'copied'], ['09:04:00', 'copied'], ['09:09:00', 'copied'], ['09:13:00', 'copied']]]]);
  assert.deepEqual([log.timetable_edit, log.estimated_times], [{ x: 1 }, 0]);
});

test('sameEdit compares meaningful state including metadata and manual protection', async () => {
  const o = await open(), s0 = T.start();
  const plusMinus = T.setTime(T.setTime(s0, o.g, 'b', 0, 'stop', sec('07:31'), 'stop'), o.g, 'b', 0, 'stop', sec('07:30'), 'stop');
  assert.notEqual(plusMinus, s0);
  assert.equal(T.sameEdit(plusMinus, s0), true, 'manual revert to feed values equals initial state');

  const made = T.copies(s0, o.g, 'b', [sec('09:00')], { days: o.days, scope: null });
  assert.equal(T.sameEdit(made.edit, s0), false, 'added departure differs');
  const discarded = T.discard(made.edit, made.made);
  assert.equal(T.sameEdit(discarded, s0), true, 'discarding added departure restores initial state even with higher count');

  const shifted = T.shift(s0, o.g, ['b'], min(1));
  const shiftBack = T.shift(shifted, o.g, ['b'], -min(1));
  assert.equal(T.sameEdit(shiftBack, s0), true, 'shift back to feed values equals initial state');

  const savedShift = T.shift(s0, o.g, ['b'], min(5));
  assert.equal(T.sameEdit(T.shift(T.shift(savedShift, o.g, ['b'], min(1)), o.g, ['b'], -min(1)), savedShift), true, 'shift and revert matches saved snapshot');
  const handOnSaved = T.setTime(T.setTime(savedShift, o.g, 'b', 0, 'stop', sec('07:36'), 'stop'), o.g, 'b', 0, 'stop', sec('07:35'), 'stop');
  assert.equal(T.sameEdit(handOnSaved, savedShift), false, 'manual protection change (moved -> hand) is retained as different');

  const prof = T.profile(s0, o.g, ['a'], { bands: [], other: 120 }).edit;
  const dwelled = T.dwell(prof, o.g, ['a'], 2, 120).edit;
  assert.equal(T.sameEdit(dwelled, prof), false, 'dwell change differs');
  const sameDwellDifferentOrder = { ...dwelled, trips: { a: { ...dwelled.trips.a, dwell: { 2: 120, 1: 60 } } } };
  const sameDwellOrderA = { ...dwelled, trips: { a: { ...dwelled.trips.a, dwell: { 1: 60, 2: 120 } } } };
  assert.equal(T.sameEdit(sameDwellDifferentOrder, sameDwellOrderA), true, 'dwell key order does not matter');
  const pctChanged = { ...prof, trips: { a: { ...prof.trips.a, pct: 125 } } };
  assert.equal(T.sameEdit(pctChanged, prof), false, 'pct metadata change differs');
});
