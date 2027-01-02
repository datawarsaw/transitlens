'use strict';
// node --test   (no dependencies; all stops and times are invented)
const test = require('node:test'), assert = require('node:assert/strict'), zlib = require('node:zlib');
const F = require('./feed-reader.js'), M = require('./stop-match.js');

/* ---------- small ZIP writer ---------- */
function zip(files, change = {}) {
  const parts = [], central = [];
  let at = 0;
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content), data = change.store ? raw : zlib.deflateRawSync(raw), id = Buffer.from(name);
    const head = Buffer.alloc(30), dir = Buffer.alloc(46), size = change.size ?? raw.length, crc = change.crc ?? zlib.crc32(raw);
    head.writeUInt32LE(0x04034b50, 0); head.writeUInt16LE(change.store ? 0 : 8, 8); head.writeUInt32LE(crc, 14); head.writeUInt32LE(data.length, 18); head.writeUInt32LE(size, 22); head.writeUInt16LE(id.length, 26);
    dir.writeUInt32LE(0x02014b50, 0); dir.writeUInt16LE(change.flags ?? 0, 8); dir.writeUInt16LE(change.method ?? (change.store ? 0 : 8), 10); dir.writeUInt32LE(crc, 16); dir.writeUInt32LE(data.length, 20); dir.writeUInt32LE(size, 24); dir.writeUInt16LE(id.length, 28); dir.writeUInt32LE(at, 42);
    parts.push(head, id, data); central.push(dir, id); at += 30 + id.length + data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(change.count ?? Object.keys(files).length, 8); end.writeUInt16LE(change.count ?? Object.keys(files).length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(change.start ?? at, 16);
  return new Blob([...parts, dir, end]);
}
const STOPS = 'stop_id,stop_name,stop_lat,stop_lon\n0008,Äänekylä,61.5,23.7\n0029,"Tori, laituri ""E""",61.6,23.8\n';
const feedOf = (files, change) => F.open(zip(files, change), 'feed.zip');
const refused = (blob, name, pattern) => assert.rejects(F.open(blob, name), (e) => e.shown === true && pattern.test(e.message), String(pattern));

/* ---------- reading ---------- */
test('leading zeros, Finnish letters, quotes, BOM and CRLF', async () => {
  for (const text of [STOPS, '\ufeff' + STOPS, STOPS.replaceAll('\n', '\r\n'), STOPS.trimEnd()]) {
    const { summary } = await feedOf({ 'stops.txt': text });
    assert.deepEqual(summary.stops.map((s) => [s.id, s.name, s.lat]), [['0008', 'Äänekylä', '61.5'], ['0029', 'Tori, laituri "E"', '61.6']]);
  }
  assert.equal((await feedOf({ 'stops.txt': STOPS }, { store: true })).summary.stops.length, 2);
});
test('a single stops.txt works without lines', async () => {
  const { summary } = await F.open(new Blob([STOPS]), 'stops.txt');
  assert.deepEqual([summary.stops.length, summary.lines], [2, false]);
});
test('every way of cutting the text gives the same rows', () => {
  const text = 'a,b\r\n"x\ny","1,2"\r\n"q""q",\r\n,"z"\r\nplain,row';
  const want = [['a', 'b'], ['x\ny', '1,2'], ['q"q', ''], ['', 'z'], ['plain', 'row']];
  for (let i = 0; i <= text.length; i++) for (let j = i; j <= text.length; j++) {
    const rows = [], c = F.csv('t', (r) => rows.push(r));
    for (const part of [text.slice(0, i), text.slice(i, j), text.slice(j)]) c.push(part);
    c.end();
    assert.deepEqual(rows, want, i + ' ' + j);
  }
});
test('unusable rows and values are reported, not guessed', async () => {
  const { summary } = await feedOf({ 'stops.txt': 'stop_id,stop_name,stop_lat,stop_lon,location_type\n1,A,61,23,0\n2,B, no quotes,61,23,0\n3,C,0,0,0\n4,D,95,23,0\n5,,61,23,0\n1,Again,61,23,0\n6,Station,61,23,1\n' });
  assert.deepEqual(summary.stops.map((s) => [s.id, s.lat, s.type]), [['1', '61', 'duplicate'], ['3', '', '0'], ['4', '', '0'], ['6', '61', '1']]);
  assert.match(summary.notes.join(' '), /1 rows in stops\.txt have a wrong number.*1 rows in stops\.txt have no ID.*more than once and are not used: 1/);
  assert.deepEqual([...M.indexFeed(summary.stops).byId.keys()], ['3', '4']);
});
test('invalid files are refused with a reason', async () => {
  const good = { 'stops.txt': STOPS };
  await refused(new Blob([]), 'x.zip', /empty/);
  await refused(new Blob(['hello']), 'x.zip', /Choose a GTFS \.zip/);
  await refused(new Blob([await zip(good).slice(0, 80).arrayBuffer()]), 'x.zip', /not a complete ZIP/);
  await refused(zip({ 'readme.txt': 'x' }), 'x.zip', /no stops\.txt/);
  await refused(zip({ 'a/stops.txt': STOPS, 'b/stops.txt': STOPS }), 'x.zip', /several feeds/);
  await refused(zip(good, { crc: 1 }), 'x.zip', /damaged/);
  await refused(zip(good, { size: 20 }), 'x.zip', /larger than the ZIP says/);
  await refused(zip(good, { size: 90000 }), 'x.zip', /damaged/);
  await refused(zip(good, { size: 90 * 1048576 }), 'x.zip', /too large/);
  await refused(zip(good, { flags: 1 }), 'x.zip', /password/);
  await refused(zip(good, { method: 12 }), 'x.zip', /compression/);
  await refused(zip(good, { count: 0xffff }), 'x.zip', /ZIP64/);
  await refused(zip(good, { count: 6000 }), 'x.zip', /too many files/);
  await refused(zip(good, { start: 9999999 }), 'x.zip', /damaged/);
  await refused(zip({ 'stops.txt': Buffer.from('stop_id,stop_name\n1,\xc4\xe4ni\n', 'latin1') }), 'x.zip', /not UTF-8/);
  await refused(zip({ 'stops.txt': 'id,name\n1,A\n' }), 'x.zip', /no column stop_id, stop_name/);
  await refused(zip({ 'stops.txt': 'stop_id,stop_id,stop_name\n1,2,A\n' }), 'x.zip', /same column twice/);
  await refused(zip({ 'stops.txt': 'stop_id,stop_name\n' }), 'x.zip', /no stops/);
  await refused(zip({ 'stops.txt': 'stop_id,stop_name\n1,"open\n' }), 'x.zip', /inside a quoted field/);
  await refused(zip({ 'stops.txt': 'stop_id,stop_name\n1,"' + 'x\n'.repeat(20000) + '"\n' }), 'x.zip', /too long/);
  await refused(zip({ 'stops.txt': 'stop_id,stop_name' + ',x'.repeat(300) + '\n' }), 'x.zip', /too many columns/);
});
test('a file that expands far beyond its stated size is stopped early', async () => {
  await refused(zip({ 'stops.txt': Buffer.alloc(200 * 1048576, 65) }, { size: 1000 }), 'x.zip', /larger than the ZIP says/);
});
const LINE = {
  'stops.txt': STOPS + '0030,Muu,61.7,23.9\n',
  'routes.txt': 'route_id,route_short_name,route_long_name,route_type\nr7,7,A - B,3\nr70,70,C - D,3\n',
  'trips.txt': 'route_id,service_id,trip_id\nr7,s,t1\nr7,s,t2\nr70,s,t3\n',
};
test('reads the stop order and times of one line only', async () => {
  for (const q of ['', '"']) {
    const row = (...v) => v.map((x) => q + x + q).join(',') + '\n';
    const times = 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n' + row('t1', '7:59:30', '8:00:30', '0008', '5') + row('t1', '8:10:00', '', '0029', '10') + row('t2', '24:05:00', '24:05:00', '0029', '9') + row('t2', '23:55:00', '23:55:00', '0008', '1') + row('t3', '9:00:00', '9:00:00', '0030', '1') + row('t1', '8:20:00', '8:20:00', 'gone', '11');
    const got = await (await feedOf({ ...LINE, 'stop_times.txt': times })).line([0]);
    assert.deepEqual(got.patterns, [{ stops: [0, 1], trips: 2, times: [[480, 1435], [490, 5]] }]);
    assert.match(got.notes.join(), /1 stop times refer to unknown stops/);
  }
});

/* ---------- matching ---------- */
const stop = (id, name, lat = '61.5', lon = '23.7', more) => ({ id, name, lat, lon, platform: '', type: '0', ...more });
const CITY = [stop('0001', 'Asema C'), stop('0002', 'Koulu'), stop('0003', 'Koulu'), stop('0004', 'Tori C'), stop('0005', 'Tori E'), stop('0006', 'Keskusta I'), stop('0007', 'Keskusta H'), stop('0010', 'Äijälä')];
const OUT = { stops: [0, 1, 4, 7, 5], trips: 9, times: [[360], [365], [370], [375], [380]] }, BACK = { stops: [6, 7, 3, 2, 0], trips: 8, times: [[400], [405], [410], [415], [420]] };
const entry = (name, more) => ({ name, id: '', lat: '', lon: '', ...more });
function run(names, times, { patterns = [OUT, { ...BACK, stops: [6, 7, 2, 0] , times: [[400], [405], [415], [420]] }], stops = CITY, line = true } = {}) {
  const entries = names.map((n) => (typeof n === 'string' ? entry(n) : n));
  const rows = entries.map((e, i) => ({ entry: i, cells: [times[i] ?? null] }));
  return M.match({ entries, rows, trips: [0], lines: [line ? { label: '7', patterns } : null], index: M.indexFeed(stops) });
}
const id = (r) => (r.pick ? M.picked(r.pick).map((s) => CITY[s].id).join() : null);

test('a full name, the line, its order and the times together make a match', () => {
  const r = run(['Asema C', 'Koulu*', 'Äijälä'], [360, 365, 375]);
  assert.deepEqual(r.map((x) => [x.status, id(x)]), [['sure', '0001'], ['sure', '0002'], ['sure', '0010']]);
});
test('the direction decides between two stops with one name', () => {
  assert.equal(id(run(['Äijälä', 'Koulu', 'Asema C'], [405, 415, 420])[1]), '0003');
});
test('an equal name on a stop the line does not use is a conflict', () => {
  const r = run(['Asema C', 'Koulu', 'Tori C', 'Äijälä'], [360, 365, 370, 375])[2];
  assert.deepEqual([r.status, r.pick], ['check', null]);
  assert.match(r.notes.join(), /line does not use it/);
  assert.equal(CITY[r.options[0].stop].id, '0005');
  assert.deepEqual(r.options[0].times, { ok: 1, of: 1 });
  assert.ok(r.options.some((o) => CITY[o.stop].id === '0004' && o.offLine));
});
test('a name without its platform is never filled in', () => {
  const r = run(['Asema C', 'Koulu', 'Keskusta'], [360, 365, 380])[2];
  assert.deepEqual([r.status, r.pick, CITY[r.options[0].stop].id], ['check', null, '0006']);
});
test('accents matter: Aijala is not Äijälä', () => {
  const r = run(['Asema C', 'Koulu', 'Aijala'], [360, 365, 375])[2];
  assert.deepEqual([r.status, r.pick], ['check', null]);
  assert.equal(M.nameKey('A\u0308ija\u0308la\u0308'), M.nameKey('ÄIJÄLÄ'));
});
test('without the line nothing is matched, and platforms are not offered together', () => {
  const r = run(['Asema C', 'Koulu', 'Äijälä', 'Tori C'], [360, 365, 375, 370], { line: false });
  assert.ok(r.every((x) => x.pick === null));
  assert.deepEqual(r.map((x) => Boolean(x.nameOnly)), [false, false, true, false]);
});
test('times that disagree stop a match', () => {
  const entries = [entry('Asema C'), entry('Koulu')], rows = [{ entry: 0, cells: [360, 1, 2, 3] }, { entry: 1, cells: [365, 366, 367, 368] }];
  const r = M.match({ entries, rows, trips: [0, 0, 0, 0], lines: [{ label: '7', patterns: [OUT] }], index: M.indexFeed(CITY) });
  assert.deepEqual(r.map((x) => x.status), ['check', 'check']);
  assert.match(r[1].notes.join(), /Only 1 of 4 times agree/);
});
test('a line with too little in common says nothing', () => {
  assert.ok(run(['Asema C', 'Muualla', 'Toisaalla'], [360, 365, 370]).every((x) => x.pick === null));
});
test('similar names show the order but are never filled in', () => {
  const stops = [stop('1', 'Asema C'), stop('2', 'Kylä, Metsä P'), stop('3', 'Metsä P'), stop('4', 'Keskusta I')], patterns = [{ stops: [0, 2, 3], trips: 1, times: [[360], [365], [380]] }];
  const r = run(['Asema', 'Kylä, Metsä P', 'Keskusta'], [360, 365, 380], { stops, patterns });
  assert.ok(r.every((x) => x.status === 'check' && x.pick === null));
  assert.deepEqual(r.map((x) => stops[x.options[0].stop].id), ['1', '3', '4']);
  assert.match(r[0].notes.join(), /No stop has exactly this name/);
});
test('one name for both directions is split by row', () => {
  const entries = ['Asema C', 'Koulu', 'Äijälä'].map((n) => entry(n)), rows = [[0, 360, null], [1, 365, null], [2, 375, null], [2, null, 405], [1, null, 415], [0, null, 420]].map(([e, a, b]) => ({ entry: e, cells: [a, b] }));
  const r = M.match({ entries, rows, trips: [0, 0], lines: [{ label: '7', patterns: [OUT, { ...BACK, stops: [6, 7, 2, 0], times: [[400], [405], [415], [420]] }] }], index: M.indexFeed(CITY) });
  assert.deepEqual(r[1].pick, { split: [{ stop: 1, rows: [1] }, { stop: 2, rows: [4] }] });
  assert.deepEqual([id(r[0]), id(r[2])], ['0001', '0010']);
});
test('existing values are kept unless the user chooses otherwise', () => {
  const near = { lat: '61.5', lon: '23.7' };
  const r = run([entry('Asema C', { id: '0001', ...near }), entry('Koulu', { id: '900', ...near }), entry('Äijälä', { id: '0010' }), entry('Keskusta I', { lat: '60', lon: '24' })], [360, 365, 375, 380]);
  assert.deepEqual(r.map((x) => x.status), ['same', 'check', 'sure', 'check']);
  assert.match(r[1].notes.join(), /another ID, 900/);
  assert.match(r[3].notes.join(), /m away/);
  assert.equal(run([entry('Asema C'), entry('Koulu', { id: 'TMP02' })], [360, 365])[1].status, 'sure');
});
test('an existing ID with another name or a distant position is reported', () => {
  const r = run([entry('Satama', { id: '0001' }), entry('Koulu', { id: '0002', lat: '61.6', lon: '23.7' })], [360, 365]);
  assert.deepEqual(r.map((x) => x.status), ['check', 'check']);
  assert.match(r[0].notes.join(), /calls this ID “Asema C”/);
  assert.match(r[1].notes.join(), /11\d\d\d m away/);
});
test('two timetable stops cannot take one feed stop', () => {
  const r = run(['Asema C', 'Koulu', 'KOULU', 'Äijälä'], [360, 365, 365, 375]);
  assert.ok(r.slice(1, 3).every((x) => x.pick === null));
});
test('stops without a position, stations and separate platform codes', () => {
  const stops = [...CITY]; stops[7] = stop('0010', 'Äijälä', '', '');
  assert.match(run(['Asema C', 'Koulu', 'Äijälä'], [360, 365, 375], { stops })[2].notes.join(), /no position/);
  stops[7] = stop('0010', 'Äijälä', '61', '23', { type: '1' });
  assert.ok(run(['Asema C', 'Koulu', 'Äijälä'], [360, 365, 375], { stops })[2].options.every((o) => o.stop !== 7));
  stops[7] = stop('0010', 'Äijälä', '61', '23', { platform: '2' });
  assert.equal(run(['Asema C', 'Koulu', 'Äijälä 2'], [360, 365, 375], { stops })[2].status, 'sure');
});
test('finding lines and searching stops', () => {
  const routes = [{ id: 'a', short: '3' }, { id: 'b', short: '3K' }, { id: 'c', short: '3' }, { id: '3', short: '9' }];
  assert.deepEqual([M.findLines({ id: 'c', short: '3' }, routes), M.findLines({ id: '', short: '3' }, routes), M.findLines({ id: '3', short: '' }, routes), M.findLines({ id: '', short: '' }, routes)], [[2], [0, 2], [3], []]);
  const index = M.indexFeed(CITY);
  assert.deepEqual([M.search(index, '0005'), M.search(index, 'aijala'), M.search(index, 'tori'), M.search(index, 'x')], [[4], [7], [3, 4], []]);
});
