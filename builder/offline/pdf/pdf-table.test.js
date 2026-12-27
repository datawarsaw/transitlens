'use strict';
// node --test   (no dependencies; positions below are invented, in PDF points)
const test = require('node:test'), assert = require('node:assert/strict');
const T = require('./pdf-table.js');

const COLUMNS = [200, 260, 320, 380];
const at = (s, x, y, more) => ({ s, x, y, w: s.length * 5, h: 10, ...more });
const mid = (s, x, y) => at(s, x - s.length * 2.5, y);
// rows: [name, ...cells]; '' is an empty cell
const page = (rows, { y = 100, pitch = 14, extra = [], columns = COLUMNS } = {}) => ({
  width: 600, height: 800,
  items: [...rows.flatMap(([name, ...cells], i) => [...(name ? [at(name, 40, y + i * pitch)] : []), ...cells.flatMap((c, n) => (c ? [mid(c, columns[n], y + i * pitch)] : []))]), ...extra],
});
const only = (p) => { const r = T.findTables(p); assert.equal(r.problem, null); assert.equal(r.tables.length, 1); return r.tables[0]; };
const grid = (t) => t.rows.map((r) => [r.name, ...r.cells.map((c) => c.value || c.source)]);

const PLAIN = [['Äänekoski', '6:05', '7:05', '8:05'], ['Jyväskylä', '6:50', '7:50', '8:50'], ['Jämsä th', '7:30', '8:30', '9:30']];

test('reads names with Finnish letters, and dot or colon times', () => {
  const t = only(page([['Äänekoski', '6.05', '07:05'], ['Jyväskylä', '6.50', '07:50'], ['Hyvinkää P', '8.30', '10:00']]));
  assert.deepEqual(grid(t), [['Äänekoski', '06:05', '07:05'], ['Jyväskylä', '06:50', '07:50'], ['Hyvinkää P', '08:30', '10:00']]);
  assert.deepEqual([t.flags, t.notes], [[], []]);
});
test('empty cells stay in their own column', () => {
  const t = only(page([['A-kylä', '', '7:05', '8:05'], ['B-kylä', '6:50', '', '8:50'], ['C-kylä', '7:30', '8:30', '']]));
  assert.deepEqual(grid(t), [['A-kylä', '', '07:05', '08:05'], ['B-kylä', '06:50', '', '08:50'], ['C-kylä', '07:30', '08:30', '']]);
});
test('columns may be left, centre or right aligned', () => {
  for (const shift of [0, 0.5, 1]) {
    const rows = [['Eka', '9:05', '10:05'], ['Toka', '9:55', '10:55'], ['Kolmas', '10:20', '11:20']];
    const items = rows.flatMap(([n, ...c], i) => [at(n, 40, 100 + 14 * i), ...c.map((s, k) => at(s, COLUMNS[k] - s.length * 5 * shift, 100 + 14 * i))]);
    assert.deepEqual(grid(only({ width: 600, height: 800, items })).map((r) => r.slice(1)), [['09:05', '10:05'], ['09:55', '10:55'], ['10:20', '11:20']]);
  }
});
test('signs are kept as signs, also in a row without any time', () => {
  const t = only(page([['Iisalmi', '6:05', '14:40'], ['Marjahaka', 'I', '|'], ['Taipale', '6:16', '14:53'], ['Kuopio', '7:55', '–']]));
  assert.deepEqual(grid(t)[1], ['Marjahaka', 'I', '|']);
  assert.ok(t.rows[1].cells.every((c) => c.mark && c.value === ''));
  assert.equal(t.rows[3].cells[1].mark, true);
});
test('notes on times are separated and reported', () => {
  const t = only(page([['Kuopio', '7:55', '16:15'], ['KYS piha', '7:59 T', '17:55T'], ['Savilahti', '8:10', '18:10']]));
  assert.deepEqual(t.rows[1].cells.map((c) => [c.value, c.note]), [['07:59', 'T'], ['17:55', 'T']]);
  assert.equal(t.notes.length, 2);
});
test('unknown text in a cell is flagged, never read as a time', () => {
  const t = only(page([['Eka', '6:05', '7:05'], ['Toka', 'x', '25h'], ['Kolmas', '7:30', '8:30']]));
  assert.deepEqual(t.flags.map((f) => [f.kind, f.row, f.col, f.text]), [['unread', 1, 0, 'x'], ['unread', 1, 1, '25h']]);
  assert.equal(t.rows[1].cells[0].value, '');
});
test('impossible times are not accepted', () => {
  for (const s of ['6:75', '45:10', '12.12.2026', '7:5', '123:45']) assert.equal(T.readTime(s), null, s);
  assert.deepEqual(T.readTime('0.05'), { value: '00:05', note: '' });
});
test('a time between two columns is flagged as a doubtful column', () => {
  const p = page([['Eka', '6:05', '7:05', '8:05'], ['Toka', '6:20', '7:20', '8:20'], ['Kolmas', '6:30', '', '8:30']]);
  p.items.push(mid('7:30', 290, 128));
  assert.deepEqual(only(p).flags.map((f) => [f.kind, f.text]), [['column', '7:30']]);
});
test('two values in one place are flagged and left empty', () => {
  const p = page([['Eka', '6:05', '7:05'], ['Toka', '6:20', '7:20'], ['Kolmas', '6:30', '7:30']]);
  p.items.push(mid('6:31', 203, 131));
  const t = only(p), cell = t.rows[2].cells[0];
  assert.equal(cell.value, '');
  assert.ok(t.flags.some((f) => f.kind === 'two'));
});
test('rows without a name, and names without times, stay visible', () => {
  const t = only(page([['Eka', '6:05', '7:05'], ['', '6:10', '7:10'], ['Toka pysäkki,', '', ''], ['Keskusta', '6:20', '7:20'], ['Kolmas', '6:30', '7:30']]));
  assert.deepEqual(grid(t).map((r) => r[0]), ['Eka', '', 'Toka pysäkki,', 'Keskusta', 'Kolmas']);
});
test('names slightly above their times join the right row', () => {
  const p = page(PLAIN, { pitch: 24 });
  p.items.filter((i) => i.x === 40).forEach((i) => { i.y -= 3.5; });
  assert.deepEqual(grid(only(p)), grid(only(page(PLAIN))));
});
test('a symbol left of a stop name is a note, not part of the name', () => {
  const p = page(PLAIN);
  p.items.push(at('V', 35.6, 128, { w: 4.2 }));
  const t = only(p);
  assert.equal(t.rows[2].name, 'Jämsä th');
  assert.deepEqual(t.notes.map((n) => [n.row, n.text]), [[2, 'V']]);
});
test('stacked tables are separate, with their own columns', () => {
  const p = page(PLAIN), q = page([['Äänekoski', '9:00', '23:40'], ['Jyväskylä', '9:45', '0:25'], ['Jämsä th', '10:25', '1:05']], { y: 200 });
  const r = T.findTables({ ...p, items: [...p.items, ...q.items] });
  assert.deepEqual(r.tables.map((t) => [t.rows.length, t.columns]), [[3, 3], [3, 2]]);
});
test('tables side by side are separate', () => {
  const p = page(PLAIN.map((r) => r.slice(0, 3))), items = p.items.concat(p.items.map((i) => ({ ...i, x: i.x + 290 })));
  const r = T.findTables({ width: 700, height: 800, items });
  assert.deepEqual(r.tables.map(grid), [grid(only(p)), grid(only(p))]);
});
test('labels above the columns belong to their trips, other lines are titles', () => {
  const t = only(page(PLAIN, { extra: [mid('M-P', 200, 84), mid('M-P+', 260, 84), mid('L', 320, 84), at('Äänekoski - Jämsä 10.8.2026 – 6.6.2027', 40, 60)] }));
  assert.deepEqual(t.headers.map((h) => h.labels), [['M-P', 'M-P+', 'L']]);
  assert.match(t.above.flat().join(' '), /10\.8\.2026/);
});
test('text outside the table is returned for the reader', () => {
  const r = T.findTables(page(PLAIN, { extra: [at('T = ajetaan tarvittaessa', 40, 300)] }));
  assert.deepEqual(r.text, ['T = ajetaan tarvittaessa']);
});
test('unsupported pages are refused with a reason', () => {
  const code = (items) => T.findTables({ width: 600, height: 800, items }).problem.code;
  assert.equal(code([]), 'no-text');
  assert.equal(code(PLAIN.flatMap((_, i) => ['05', '21', '41'].map((s, n) => at(s, 60 + 20 * n, 100 + 14 * i)))), 'minutes');
  assert.equal(code([at('Tervetuloa bussiin', 40, 100)]), 'no-table');
  assert.equal(code([at('\ufffd\ufffd\ue001\ue002 abc', 40, 100)]), 'garbled');
  assert.equal(code(Array.from({ length: 12 }, (_, i) => at('07' + (10 + i), 60, 100 + 14 * i))), 'four-digit');
  assert.equal(code(Array.from({ length: T.LIMIT.items + 1 }, () => at('7:10', 60, 100))), 'too-large');
});
test('midnight is recognised, other backward times are reported as errors', () => {
  const rows = [['A', '23:50', '7:55'], ['B', '0:05', '7:35'], ['C', '0:20', '7:38']].map(([name, ...c]) => ({ name, cells: c.map((v) => ({ value: T.readTime(v).value })) }));
  const d = T.drops(rows);
  assert.deepEqual(d.map((x) => [x.col, x.row, x.midnight]), [[0, 1, true], [1, 1, false]]);
  T.pastMidnight(rows, d[0]);
  assert.deepEqual(rows.map((r) => r.cells[0].value), ['23:50', '24:05', '24:20']);
  assert.deepEqual(rows.map((r) => r.cells[1].value), ['07:55', '07:35', '07:38']);
  assert.equal(T.drops(rows).length, 1);
});
test('joining: same stops add trips, other stops add rows', () => {
  const a = only(page(PLAIN)), b = only(page(PLAIN)), c = only(page([...PLAIN].reverse()));
  const same = T.join(a, b), other = T.join(a, c);
  assert.deepEqual([same.same, same.rows.length, same.columns], [true, 3, 6]);
  assert.deepEqual([other.same, other.rows.length, other.columns], [false, 6, 6]);
  assert.deepEqual(other.rows[0].cells.map((x) => x.value), ['06:05', '07:05', '08:05', '-', '-', '-']);
});
test('day labels', () => {
  const days = { 'M-P': '1111100', 'Ma–Pe': '1111100', 'maanantai - perjantai': '1111100', 'M-P++': '1111100', L: '0000010', lauantaisin: '0000010', 'La': '0000010', SS: '0000001', 'Sunnuntai / Sunday': '0000001', 'M-S': '1111111', 'L-S': '0000011', 'M-K,L': '1110010', 'ma-to': '1111000', 'to-pe': '0001100', pe: '0000100', 'Monday - Friday': '1111100', 'P-M': '1000111' };
  for (const [text, want] of Object.entries(days)) assert.equal((T.readDays(text) || []).join(''), want, text);
  for (const text of ['', '1A', 'huomautukset', 'Koulupäivinä', 'M-P loma-aikana', '8765']) assert.equal(T.readDays(text), null, text);
});
test('validity dates', () => {
  assert.deepEqual(T.readDates('10.8.2026– 6.6.2027'), { start: '20260810', end: '20270606' });
  assert.deepEqual(T.readDates('++ = ajetaan 1.6.- 2.8.2026'), { start: '20260601', end: '20260802' });
  assert.deepEqual(T.readDates('voimassa 15.12. - 6.1.2027'), { start: '20261215', end: '20270106' });
  for (const text of ['Alkaen 1.11.2026', '31.2.2026 - 6.6.2026', '6.6.2027 - 10.8.2026']) assert.equal(T.readDates(text), null, text);
});
