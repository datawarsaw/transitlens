'use strict';
// node --test   (no dependencies; all lines, dates and times are invented)
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const { zip } = require('../match/test-zip.js');
const C = require('./update-core.js'), U = require('./update-feed.js');

const day = C.toDay, clock = (s) => { const [h, m, x = 0] = s.split(':').map(Number); return h * 3600 + m * 60 + x; };
const range = [day('20270101'), day('20270331')];
/* ---------- comparison helpers: stops are numbers, times are texts ---------- */
const run = (id, service, stops, times, more) => { const t = times.split(' ').map((x) => (x === '.' ? null : clock(x))); return { id, route: 0, service, stops, arr: [...t], dep: [...t], headsign: 'H', direction: '0', shape: 's', block: '', refs: [], frequency: false, ...more }; };
const want = (key, dates, stops, times, more) => ({ key, route: 0, days: dates.map(day), rows: times.split(' ').map((x, i) => ({ stop: stops[i], time: x === '-' ? null : clock(x) })), exact: false, unknown: [], ...more });
const SUN = ['20270103', '20270110', '20270117', '20270124'], sundays = () => new Set(SUN.map(day));
const DAYS = () => new Map([['SUN', sundays()], ['MON', new Set(['20270104', '20270111'].map(day))]]);
const compare = (updates, trips, more) => C.compare(updates, trips, { days: DAYS(), range, ...more });
const short = (r) => r.items.map((i) => [i.kind, i.update ? i.update.key : null, i.trip ? i.trip.id : null, i.days.length]);
const pick = (r, ...kinds) => r.items.filter((i) => kinds.includes(i.kind));

test('service days: weekdays, additions, removals and services with dates only', () => {
  const rows = [{ id: 'W', days: [1, 1, 1, 1, 1, 0, 0], start: day('20270104'), end: day('20270117') }];
  const s = C.serviceDays(rows, [{ id: 'W', day: day('20270106'), type: 2 }, { id: 'W', day: day('20270110'), type: 1 }, { id: 'D', day: day('20270102'), type: 1 }, { id: 'D', day: day('20270103'), type: 2 }]);
  assert.deepEqual([...s.get('W')].sort((a, b) => a - b).map(C.fromDay), ['20270104', '20270105', '20270107', '20270108', '20270110', '20270111', '20270112', '20270113', '20270114', '20270115']);
  assert.deepEqual([...s.get('D')].map(C.fromDay), ['20270102']);
  assert.deepEqual([C.toDay('20270229'), C.toDay('2027-01-01'), C.weekday(day('20270104')), C.weekday(day('20270110'))], [null, null, 0, 6]);
});
test('a feed trip fits only with the same stops in the same order', () => {
  const rows = (text) => text.split(' ').map((x) => ({ stop: +x.replace('-', ''), time: x.startsWith('-') ? null : 0 }));
  assert.deepEqual(C.fit(rows('1 3 5'), [1, 2, 3, 4, 5]), [0, 2, 4]);
  assert.equal(C.fit(rows('5 3 1'), [1, 2, 3, 4, 5]), null, 'other direction');
  assert.equal(C.fit(rows('1 -3 5'), [1, 2, 3, 4, 5]), null, 'the timetable says that stop 3 is not served');
  assert.deepEqual(C.fit(rows('1 -3 5'), [1, 2, 4, 5]), [0, 3]);
  assert.deepEqual(C.fit(rows('1 5 -5 -3 -1'), [1, 2, 3, 5]), [0, 3], 'rows of the other direction below');
  assert.equal(C.fit(rows('-0 1 5'), [0, 1, 5]), null, 'the feed trip starts earlier');
  assert.equal(C.fit(rows('1 3'), [1, 2, 1, 3]), 'many');
  assert.deepEqual(C.fit(rows('1 2 1'), [1, 2, 1]), [0, 1, 2]);
});
test('changed, new, only in the feed, unchanged and not compared', () => {
  const trips = [run('a', 'SUN', [1, 2, 3], '4:00:00 4:05:30 4:10:59'), run('b', 'SUN', [1, 2, 3], '5:00 5:05 5:10'), run('c', 'SUN', [1, 2, 3], '6:00 6:05 6:10'), run('back', 'SUN', [3, 2, 1], '7:00 7:05 7:10'), run('m', 'MON', [1, 2, 3], '8:00 8:05 8:10')];
  const r = compare([want('T1', SUN, [1, 3], '4:00 4:10'), want('T2', SUN, [1, 3], '5:03 5:13'), want('T3', SUN, [1, 3], '6:40 6:50')], trips);
  assert.deepEqual(short(r), [['changed', 'T2', 'b', 4], ['added', 'T3', null, 4], ['missing', null, 'c', 4], ['same', 'T1', 'a', 4]]);
  assert.deepEqual(r.outside.map((o) => [o.trip.id, o.why]), [['back', 'stops']]);
  assert.equal(r.scope.length, 4, 'Mondays are not touched');
});
test('dates without a timetable trip are never compared, so nothing can go missing there', () => {
  const r = compare([want('T1', SUN.slice(0, 1), [1, 2], '4:00 4:10')], [run('a', 'SUN', [1, 2], '4:00 4:10'), run('b', 'SUN', [1, 2], '9:00 9:10')]);
  assert.deepEqual(short(r), [['missing', null, 'b', 1], ['same', 'T1', 'a', 1]]);
});
test('more dates are offered only where the feed has exactly the same trips', () => {
  const days = DAYS(); days.set('X', new Set([day('20270117')]));
  const trips = [run('a', 'SUN', [1, 2], '4:00 4:10'), run('x', 'X', [1, 2], '4:30 4:40')], u = [want('T1', SUN.slice(0, 1), [1, 2], '4:02 4:12')];
  const own = C.compare(u, trips, { days, range }), all = C.compare(u, trips, { days, range, more: true });
  assert.deepEqual(own.more.map(C.fromDay), ['20270110', '20270124']);
  assert.deepEqual([own.items[0].days.length, all.items[0].days.length], [1, 3]);
});
test('a timetable date with other trips blocks spreading an unclear day', () => {
  const u = [want('T1', ['20270103'], [1, 2], '4:02 4:12'), want('T2', ['20270110'], [1, 2], '4:05 4:15')];
  assert.deepEqual(compare(u, [run('a', 'SUN', [1, 2], '4:00 4:10')]).more, []);
});
test('dates outside the feed are reported and left alone', () => {
  const r = compare([want('T1', ['20270103', '20270601'], [1, 2], '4:00 4:10')], [run('a', 'SUN', [1, 2], '4:00 4:10')]);
  assert.deepEqual([r.beyond.map(C.fromDay), r.items[0].days.length], [['20270601'], 1]);
});
test('an unclear pair is a conflict until the user decides', () => {
  const trips = [run('a', 'SUN', [1, 2], '4:00 4:10'), run('b', 'SUN', [1, 2], '4:10 4:20')], u = [want('T1', SUN, [1, 2], '4:05 4:15')];
  const r = compare(u, trips);
  assert.deepEqual(short(r), [['conflict', 'T1', null, 4], ['missing', null, 'a', 4], ['missing', null, 'b', 4]]);
  assert.deepEqual(r.items[0].options, ['a', 'b']);
  assert.throws(() => C.plan([r.items[0]], { days: DAYS(), weekly: new Set() }), /cannot be applied/);
  assert.deepEqual(short(compare(u, trips, { links: { T1: { to: 'b' } } })), [['changed', 'T1', 'b', 4], ['missing', null, 'a', 4]]);
  assert.deepEqual(short(compare(u, trips, { links: { T1: { like: '' } } })), [['added', 'T1', null, 4], ['missing', null, 'a', 4], ['missing', null, 'b', 4]]);
});
test('a small shift of a frequent line is clear, a large one is not guessed', () => {
  const trips = [0, 10, 20, 30].map((m) => run('t' + m, 'SUN', [1, 2], `4:${String(m).padStart(2, 0)} 4:5${m / 10}`));
  const at = (by) => [0, 10, 20, 30].map((m) => want('T' + m, SUN, [1, 2], `4:${String(m + by).padStart(2, 0)} 4:5${m / 10}`));
  assert.deepEqual(pick(compare(at(2), trips), 'changed').map((i) => [i.update.key, i.trip.id]), [['T0', 't0'], ['T10', 't10'], ['T20', 't20'], ['T30', 't30']]);
  assert.ok(pick(compare(at(5), trips), 'conflict').length > 0);
  assert.deepEqual(short(compare([want('T1', SUN, [1, 2], '4:21 4:31')], [run('a', 'SUN', [1, 2], '4:00 4:10')])).map((x) => x[0]), ['added', 'missing'], 'more than 20 minutes');
});
test('service after midnight belongs to one service day', () => {
  const night = run('n', 'SUN', [1, 2], '24:10 24:20');
  assert.equal(compare([want('T1', SUN, [1, 2], '24:10 24:20')], [night]).items[0].kind, 'same');
  assert.deepEqual(C.move(night, [0, 1], [300, 300]).dep, [clock('24:15'), clock('24:25')]);
  const r = compare([want('T1', ['20270104'], [1, 2], '0:10 0:20')], [night]);
  assert.deepEqual([r.items[0].kind, r.items[0].reason], ['conflict', 'midnight']);
  assert.match(r.items[0].blocked, /trip n, which the feed counts as 24:10/);
  const same = compare([want('T1', SUN, [1, 2], '0:10 0:20')], [night]);
  assert.deepEqual(same.items.map((i) => [i.kind, Boolean(i.blocked)]), [['conflict', true], ['missing', true]], 'neither a new trip nor a removal');
  const early = run('e', 'SUN', [1, 2], '0:10 0:20');
  assert.equal(compare([want('T1', SUN, [1, 2], '24:10 24:20')], [early]).items[0].reason, 'midnight');
});
test('stops that the feed does not have, or in a new order, cannot be applied', () => {
  const r = compare([want('T1', SUN, [1, -1], '4:00 4:10', { unknown: ['9 Uusi'] }), want('T2', SUN, [2, 1], '5:00 5:10')], [run('a', 'SUN', [1, 2], '4:00 4:10')]);
  assert.ok(pick(r, 'conflict').length === 2 && pick(r, 'conflict').every((i) => i.blocked && !i.options.length));
  assert.equal(pick(r, 'missing').length, 0, 'no trip goes missing because of stops that cannot be compared');
});
test('several variants with the listed stops need a choice', () => {
  const trips = [run('a', 'SUN', [1, 5, 2], '4:00 4:04 4:10'), run('b', 'SUN', [1, 6, 7, 2], '5:00 5:03 5:06 5:10')], u = [want('T1', SUN, [1, 2], '9:00 9:10')];
  assert.deepEqual(compare(u, trips).items[0].likes, ['a', 'b']);
  assert.deepEqual(compare(u, trips, { links: { T1: { like: 'a' } } }).items[0].next.dep.map((t) => t / 60 - 540), [0, 4, 10]);
});
test('stops between listed stops move in proportion, seconds are kept', () => {
  const t = run('a', 'S', [1, 2, 3, 4, 5], '4:00:15 4:04:15 4:08:15 . 4:20:45'); t.dep[2] = clock('4:09:15');
  const m = C.move(t, [0, 2, 4], [0, 240, 240]);
  assert.deepEqual([m.arr, m.estimated, m.ok], [[clock('4:00:15'), clock('4:06:15'), clock('4:12:15'), null, clock('4:24:45')], 1, true]);
  assert.equal(m.dep[2], clock('4:13:15'));
  assert.equal(C.move(t, [0, 2, 4], [0, 900, 0]).ok, false, 'backwards');
});
test('approvals are bound to what was shown', () => {
  const t = run('a', 'SUN', [1, 2], '4:00 4:10'), one = compare([want('T1', SUN, [1, 2], '4:02 4:12')], [t]).items[0];
  const stamp = C.stamp(one);
  assert.equal(C.stamp(compare([want('T1', SUN, [1, 2], '4:02 4:12')], [t]).items[0]), stamp);
  for (const u of [want('T1', SUN, [1, 2], '4:03 4:12'), want('T1', SUN.slice(1), [1, 2], '4:02 4:12')]) assert.notEqual(C.stamp(compare([u], [t]).items[0]), stamp);
  assert.notEqual(C.stamp(compare([want('T1', SUN, [1, 2], '4:02 4:12')], [{ ...t, arr: [clock('4:00'), clock('4:09')] }]).items[0]), stamp);
});
test('a plan edits in place on all dates and gives the trip its own service on some dates', () => {
  const t = run('a', 'SUN', [1, 2], '4:00 4:10'), ctx = { days: DAYS(), weekly: new Set(['SUN']) };
  const full = C.plan(compare([want('T1', SUN, [1, 2], '4:02 4:12')], [t]).items, ctx);
  assert.deepEqual([full.services, full.added, full.trips.a.service], [[], [], 'SUN']);
  const part = C.plan(compare([want('T1', SUN.slice(0, 1), [1, 2], '4:02 4:12')], [t]).items, ctx);
  assert.deepEqual(part.services.map((s) => [s.from, s.minus, s.days.map(C.fromDay)]), [['SUN', true, ['20270103']], ['SUN', false, ['20270103']]]);
  assert.deepEqual([part.trips.a.service, part.trips.a.arr, part.added[0].service], ['*0', undefined, '*1']);
  const drop = pick(compare([want('T1', SUN, [1, 2], '9:00 9:10')], [t]), 'missing');
  assert.deepEqual(C.plan(drop, ctx).trips, { a: { drop: true } });
  assert.throws(() => C.plan([...drop, ...drop], ctx), /overlap/);
});
test('trips used by other files or by frequency are protected', () => {
  const t = (more) => run('a', 'SUN', [1, 2], '4:00 4:10', more), some = [want('T1', SUN.slice(0, 1), [1, 2], '4:02 4:12')], all = [want('T1', SUN, [1, 2], '4:02 4:12')], none = [want('T1', SUN, [1, 2], '9:00 9:10')];
  assert.match(compare(some, [t({ refs: ['transfers.txt: 2'] })]).items[0].blocked, /transfers\.txt: 2/);
  assert.equal(compare(all, [t({ refs: ['transfers.txt: 2'] })]).items[0].blocked, '');
  assert.match(pick(compare(none, [t({ refs: ['transfers.txt: 2'] })]), 'missing')[0].blocked, /cannot be removed/);
  assert.match(compare(all, [t({ frequency: true })]).items[0].blocked, /frequency/);
});
test('a vehicle block is removed only if the new times would overlap', () => {
  const t = run('a', 'SUN', [1, 2], '4:00 4:10', { block: 'v' }), mate = { id: 'm', block: 'v', service: 'SUN', span: [clock('4:15'), clock('4:30')] };
  const plan = (time, m = mate) => C.plan(compare([want('T1', SUN, [1, 2], time)], [t]).items, { days: DAYS(), weekly: new Set(['SUN']), mates: [m] });
  assert.deepEqual(plan('4:05 4:15').cleared, []);
  assert.deepEqual([plan('4:06 4:16').cleared, plan('4:06 4:16').trips.a.noBlock], [['a'], true]);
  assert.deepEqual(plan('4:06 4:16', { ...mate, service: 'MON' }).cleared, [], 'other dates');
});
test('the final check notices any change that was not approved', () => {
  const t = [run('a', 'SUN', [1, 2], '4:00 4:10'), run('b', 'SUN', [1, 2], '5:00 5:10')], items = pick(compare([want('T1', SUN, [1, 2], '4:02 4:12'), want('T2', SUN, [1, 2], '5:00 5:10')], t), 'changed');
  const feed = (...trips) => ({ trips, days: DAYS() }), good = run('a', 'SUN', [1, 2], '4:02 4:12');
  assert.deepEqual(C.verify(items, feed(...t), feed(good, t[1])).wrong, []);
  assert.equal(C.verify(items, feed(...t), feed(...t)).wrong.length, 4, 'not applied');
  assert.equal(C.verify(items, feed(...t), feed(good)).wrong.length, 4, 'another trip lost');
  assert.equal(C.verify(items, feed(...t), { trips: [good, t[1]], days: DAYS().set('SUN', new Set(SUN.slice(1).map(day))) }).wrong.length, 1, 'a date lost');
});

/* ---------- whole feeds ---------- */
const FEED = (change = {}) => ({
  'agency.txt': 'agency_id,agency_name,agency_url,agency_timezone\nT,Testi,https://example.com,Europe/Helsinki\n',
  'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon\n0008,Äänekylä,61.5,23.7\n0029,Tori,61.6,23.8\n0030,Satama,61.7,23.9\n',
  'routes.txt': 'route_id,agency_id,route_short_name,route_long_name,route_type,route_color\nR7,T,7,Pitkä,3,1a4a8f\nR8,T,8,Muu,3,\n',
  'calendar.txt': 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date,own\nSUN,0,0,0,0,0,0,1,20270103,20270124,x\nWK,1,1,1,1,1,0,0,20270104,20270122,\n',
  'calendar_dates.txt': '\ufeff"service_id","date","exception_type"\r\n"SUN","20270106","1"\r\n"WK","20270106","2"\r\n"SUN","20270117","2"\r\n',
  'trips.txt': 'route_id,service_id,trip_id,trip_headsign,direction_id,block_id,shape_id,extra\nR7,SUN,a,"Tori, ranta",0,v1,,"q""1"\n"R7","SUN","b","Satama","0","","",""\nR8,SUN,c,Muu,0,v1,,"two\nlines"\nR7,WK,d,Satama,0,,,\n',
  'stop_times.txt': 'trip_id,arrival_time,departure_time,stop_id,stop_sequence,service_id\na,04:00:00,04:00:00,0008,1,SUN\na,04:05:30,04:05:30,0029,5,SUN\na,04:10:00,04:10:00,0030,9,SUN\n"b"," 5:00:00","05:00:00","0008","1","SUN"\n"b","05:05:00","05:05:00","0029","2","SUN"\n"b","05:10:00","05:10:00","0030","3","SUN"\nc,06:00:00,06:00:00,0030,1,SUN\nc,06:10:00,06:10:00,0008,2,SUN\nd,04:00:00,04:00:00,0008,1,WK\nd,04:05:00,04:05:00,0029,2,WK\nd,04:10:00,04:10:00,0030,3,WK\n',
  'own_data.txt': 'x\nä\n', 'notes/readme.md': 'keep me', ...change,
});
const zipped = (files, change) => zip(Object.fromEntries(Object.entries(files).filter(([, v]) => v !== null)), change);
async function unzip(blob) {
  const { directory, packed } = require('../match/feed-reader.js'), out = {};
  for (const e of await directory(blob)) { const b = Buffer.from(await (await packed(blob, e)).arrayBuffer()); out[e.name] = (e.method ? zlib.inflateRawSync(b) : b).toString('utf8'); assert.equal(zlib.crc32(Buffer.from(out[e.name])), e.crc); }
  return out;
}
const ALL = ['20270103', '20270106', '20270110', '20270124'];
async function update(files, updates, choose = () => true, options = {}) {
  const feed = await U.open(zipped(files), 'feed.zip'), got = await feed.load([0]), days = new Map(got.days.map(([id, l]) => [id, new Set(l)]));
  const r = C.compare(updates, got.trips, { days, range: feed.summary.range, ...options }), items = r.items.filter((i) => ['changed', 'added', 'missing'].includes(i.kind) && choose(i));
  const done = await feed.write(C.plan(items, { days, weekly: new Set(got.weekly), mates: got.mates }), items, () => {});
  return { feed, items, done, files: await unzip(done.blob), r };
}
const T = (key, dates, times) => want(key, dates, [0, 1, 2], times);
const lines = (text) => text.split('\n').filter(Boolean);
const refused = (files, pattern, name = 'feed.zip') => assert.rejects(async () => { const f = await U.open(files instanceof Blob ? files : zipped(files), name); await f.load([0]); }, (e) => e.shown === true && pattern.test(e.message), String(pattern));

test('an update on all dates changes only the rows of that trip', async () => {
  const before = FEED(), { files, done } = await update(before, [T('T1', ALL, '4:02 4:08 4:12'), T('T2', ALL, '5:00 5:05 5:10')]);
  for (const name of Object.keys(before)) if (name !== 'stop_times.txt') assert.equal(files[name], before[name], name);
  assert.equal(files['stop_times.txt'], before['stop_times.txt'].replaceAll('04:00:00,04:00:00,0008,1,SUN', '04:02:00,04:02:00,0008,1,SUN').replace('04:05:30,04:05:30', '04:08:30,04:08:30').replace('a,04:10:00,04:10:00', 'a,04:12:00,04:12:00'));
  assert.deepEqual([done.check.wrong, done.services, done.added], [undefined, [], []]);
});
test('an update on one date splits the trip and leaves the shared service alone', async () => {
  const before = FEED(), { files, done } = await update(before, [T('T1', ['20270106'], '4:02 4:07 4:12'), T('T2', ['20270106'], '5:00 5:05 5:10')]);
  assert.deepEqual(done.services.map((s) => s.id), ['SUN_u1', 'SUN_u2']);
  assert.equal(files['calendar.txt'], before['calendar.txt'] + 'SUN_u1,0,0,0,0,0,0,1,20270103,20270124,x\n');
  assert.equal(files['calendar_dates.txt'], before['calendar_dates.txt'] + '"SUN_u1","20270117","2"\r\n"SUN_u2","20270106","1"\r\n');
  assert.deepEqual(lines(files['trips.txt']).slice(1, 2), ['R7,SUN_u1,a,"Tori, ranta",0,v1,,"q""1"']);
  assert.equal(lines(files['trips.txt']).at(-1), 'R7,SUN_u2,a_u1,"Tori, ranta",0,v1,,"q""1"');
  assert.ok(files['stop_times.txt'].includes('a,04:05:30,04:05:30,0029,5,SUN_u1\n') && files['stop_times.txt'].endsWith('a_u1,04:02:00,04:02:00,0008,1,SUN_u2\na_u1,04:07:30,04:07:30,0029,5,SUN_u2\na_u1,04:12:00,04:12:00,0030,9,SUN_u2\n'));
  assert.ok(files['trips.txt'].includes('R8,SUN,c,Muu,0,v1,,"two\nlines"\n'), 'the other line keeps the shared service and its exact text');
});
test('only approved items are written', async () => {
  const u = [T('T1', ALL, '4:02 4:07 4:12'), T('T9', ALL, '9:00 9:05 9:10')], before = FEED();
  assert.equal((await update(before, u, (i) => i.kind === 'missing')).r.items[0].likes.length, 2, 'two headsigns, so the new trip needs a choice');
  const like = { links: { T9: { like: 'a' } } }, one = await update(before, u, (i) => i.kind === 'added', like);
  assert.deepEqual(one.r.items.map((i) => i.kind), ['changed', 'added', 'missing']);
  assert.ok(one.files['stop_times.txt'].startsWith(before['stop_times.txt']), 'nothing else changed');
  assert.equal(lines(one.files['trips.txt']).at(-1), 'R7,SUN,a_u1,"Tori, ranta",0,,,"q""1"', 'a new trip has no vehicle block');
  const gone = await update(before, u, (i) => i.kind === 'missing', like);
  assert.equal(gone.files['trips.txt'], before['trips.txt'].replace('"R7","SUN","b","Satama","0","","",""\n', ''));
  assert.equal(gone.files['stop_times.txt'], before['stop_times.txt'].replace(/^"b".*\n/gm, ''));
});
test('feeds with calendar_dates.txt only, or without it', async () => {
  const only = FEED({ 'calendar.txt': null, 'calendar_dates.txt': 'service_id,date,exception_type\nSUN,20270103,1\nSUN,20270110,1\nSUN,20270124,1\nWK,20270104,1\n' });
  const a = await update(only, [T('T1', ['20270103'], '4:02 4:07 4:12'), T('T2', ['20270103'], '5:00 5:05 5:10')]);
  assert.equal(a.files['calendar_dates.txt'], only['calendar_dates.txt'] + 'SUN_u1,20270110,1\nSUN_u1,20270124,1\nSUN_u2,20270103,1\n');
  assert.equal('calendar.txt' in a.files, false);
  const b = await update(FEED({ 'calendar_dates.txt': null }), [T('T1', ['20270117'], '4:02 4:07 4:12'), T('T2', ['20270117'], '5:00 5:05 5:10')]);
  assert.equal(b.files['calendar_dates.txt'], 'service_id,date,exception_type\nSUN_u1,20270117,2\nSUN_u2,20270117,1\n');
});
test('columns in another order, folders, and a file without a last line break', async () => {
  const f = FEED({ 'trips.txt': 'trip_id,route_id,service_id\nb,R7,SUN\na,R7,SUN\nc,R8,SUN\nd,R7,WK', 'stop_times.txt': FEED()['stop_times.txt'].split('\n').filter(Boolean).map((l) => { const [a, ...r] = l.split(','); return [...r, a].join(','); }).join('\n') });
  const inside = Object.fromEntries(Object.entries(f).filter(([k]) => k !== 'notes/readme.md').map(([k, v]) => ['feed/' + k, v]));
  const { files } = await update(inside, [T('T1', ['20270103'], '4:02 4:07 4:12'), T('T2', ['20270103'], '5:00 5:05 5:10')]);
  assert.equal(files['feed/trips.txt'], 'trip_id,route_id,service_id\nb,R7,SUN\na,R7,SUN_u1\nc,R8,SUN\nd,R7,WK\na_u1,R7,SUN_u2\n');
  assert.ok(files['feed/stop_times.txt'].endsWith('04:12:00,04:12:00,0030,9,SUN_u2,a_u1\n'));
});
test('the vehicle check covers trips of the same line and of other lines', async () => {
  const f = FEED({ 'trips.txt': FEED()['trips.txt'].replace('"b","Satama","0",""', '"b","Satama","0","v1"') });
  f['stop_times.txt'] = f['stop_times.txt'].replace(/^"b".*\n/gm, '') + 'b,04:12:00,04:12:00,0008,1,SUN\nb,04:17:00,04:17:00,0029,2,SUN\nb,04:22:00,04:22:00,0030,3,SUN\n';
  const feed = await U.open(zipped(f), 'feed.zip'), got = await feed.load([0]);
  assert.deepEqual(got.mates.map((m) => m.id).sort(), ['a', 'b', 'c']);
  const { done, files } = await update(f, [T('T1', ALL, '4:05 4:10 4:15'), T('T2', ALL, '4:12 4:17 4:22')], (i) => i.update && i.update.key === 'T1');
  assert.deepEqual(done.cleared, ['a']);
  assert.ok(files['trips.txt'].includes('R7,SUN,a,"Tori, ranta",0,,,"q""1"\n') && files['trips.txt'].includes('"b","Satama","0","v1"'));
});
test('new IDs never repeat existing ones', async () => {
  const f = FEED(); f['trips.txt'] += 'R8,WK,a_u1,Muu,0,,,\n'; f['calendar_dates.txt'] += '"SUN_u1","20270104","1"\r\n';
  const { done } = await update(f, [T('T1', ['20270103'], '4:02 4:07 4:12'), T('T2', ['20270103'], '5:00 5:05 5:10')]);
  assert.deepEqual([done.added[0].id, done.services.map((s) => s.id)], ['a_u2', ['SUN_u2', 'SUN_u3']]);
});
test('files that refer to a trip are found, whatever they are called', async () => {
  const refs = { 'transfers.txt': 'from_stop_id,to_stop_id,from_trip_id,to_trip_id,transfer_type\n0008,0029,a,c,1\n', 'trip_notes.txt': 'trip_id,description\na,Huom\na,Toinen\n', 'translations.txt': 'table_name,field_name,language,translation,record_id\ntrips,trip_headsign,sv,Torget,a\n', 'frequencies.txt': 'trip_id,start_time,end_time,headway_secs\nb,05:00:00,06:00:00,600\n' };
  const feed = await U.open(zipped(FEED(refs)), 'feed.zip'), t = Object.fromEntries((await feed.load([0])).trips.map((x) => [x.id, x]));
  assert.deepEqual([t.a.refs.sort(), t.a.frequency, t.b.refs, t.b.frequency], [['transfers.txt: 1', 'translations.txt: 1', 'trip_notes.txt: 2'], false, [], true]);
});
test('feeds that cannot be updated safely are refused', async () => {
  await refused(new Blob([FEED()['stops.txt']]), /complete GTFS ZIP/, 'stops.txt');
  await refused(FEED({ 'calendar.txt': null, 'calendar_dates.txt': null }), /neither calendar/);
  await refused(FEED({ 'trips.txt': FEED()['trips.txt'] + 'R7,SUN,a,x,0,,,\n' }), /trip a twice/);
  await refused(FEED({ 'trips.txt': FEED()['trips.txt'] + 'R7,GONE,z,x,0,,,\n' }), /no calendar/);
  await refused(FEED({ 'trips.txt': FEED()['trips.txt'] + 'R7,SUN,z,a, b,0,,,\n' }), /wrong number of columns/);
  await refused(FEED({ 'stop_times.txt': FEED()['stop_times.txt'] + 'a,7:61:00,07:00:00,0008,10,SUN\n' }), /invalid time/);
  await refused(FEED({ 'stop_times.txt': FEED()['stop_times.txt'] + 'a,07:00:00,07:00:00,nope,10,SUN\n' }), /not in stops\.txt/);
  await refused(FEED({ 'stop_times.txt': FEED()['stop_times.txt'] + 'a,07:00:00,07:00:00,0008,9,SUN\n' }), /same stop_sequence twice/);
  await refused(FEED({ 'calendar.txt': FEED()['calendar.txt'] + 'SUN,1,0,0,0,0,0,0,20270103,20270124,\n' }), /service SUN twice/);
  await refused(FEED({ 'calendar.txt': FEED()['calendar.txt'].replace('20270122', '20270199') }), /invalid row for service WK/);
  await refused(FEED({ 'calendar_dates.txt': FEED()['calendar_dates.txt'] + '"SUN","20270106","2"\r\n' }), /twice/);
});
test('a plan that does not fit the loaded feed is refused', async () => {
  const feed = await U.open(zipped(FEED()), 'feed.zip'), got = await feed.load([0]), days = new Map(got.days.map(([id, l]) => [id, new Set(l)]));
  const items = pick(C.compare([T('T1', ALL, '4:02 4:07 4:12'), T('T2', ALL, '5:00 5:05 5:10')], got.trips, { days, range: feed.summary.range }), 'changed'), plan = C.plan(items, { days, weekly: new Set(got.weekly), mates: got.mates });
  await assert.rejects(feed.write({ ...plan, expect: { a: 'old' } }, items, () => {}), /not the same as in the comparison/);
  await assert.rejects(feed.write({ ...plan, trips: { ...plan.trips, b: { drop: true } }, expect: { ...plan.expect, b: C.proof(got.trips.find((t) => t.id === 'b')) } }, items, () => {}), /check of the updated feed failed/);
});
