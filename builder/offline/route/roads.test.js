'use strict';
// node --test   (no dependencies; all roads are invented)
const test = require('node:test'), assert = require('node:assert/strict');
const R = require('./roads.js');

const line = (points, properties = {}) => ({ type: 'Feature', properties, geometry: { type: 'LineString', coordinates: points.map(([lat, lon]) => [lon, lat]) } });
const all = (...features) => ({ type: 'FeatureCollection', features });
// A square: 0.01 degrees of longitude are 531 m, 0.002 degrees of latitude are 223 m.
const S = [61.5, 23.70], E = [61.5, 23.71], NE = [61.502, 23.71], NW = [61.502, 23.70], at = ([lat, lon]) => ({ lat, lon });
const metres = (w) => Math.round(w.metres);

test('the way follows roads, starts and ends on them, and counts their length', () => {
  const g = R.build(all(line([S, E]), line([E, NE], { highway: 'residential' })));
  const w = R.way(g, { lat: 61.5001, lon: 23.702 }, { lat: 61.501, lon: 23.7101 });
  assert.equal(w.ok, true);
  assert.deepEqual(w.points.map((p) => p.map((x) => +x.toFixed(6))), [[61.5, 23.702], [61.5, 23.71], [61.501, 23.71]]);
  assert.ok(Math.abs(w.metres - (425 + 111)) < 2, String(w.metres));
});
test('both ends on the same road need no other point', () => {
  const g = R.build(all(line([S, E]))), w = R.way(g, { lat: 61.5, lon: 23.708 }, { lat: 61.5, lon: 23.702 });
  assert.deepEqual([w.ok, w.points.length, metres(w)], [true, 2, 319]);
});
test('one-way streets are followed, also against the direction of the line and for buses that may ignore them', () => {
  const loop = (p) => R.build(all(line([S, E], p), line([E, NE, NW, S])));
  const east = [{ lat: 61.5, lon: 23.702 }, { lat: 61.5, lon: 23.708 }], back = [...east].reverse();
  assert.equal(metres(R.way(loop({ oneway: 'yes' }), ...east)), 319);
  assert.ok(R.way(loop({ oneway: 'yes' }), ...back).metres > 1100, 'round the block');
  assert.ok(R.way(loop({ oneway: '-1' }), ...east).metres > 1100);
  assert.ok(R.way(loop({ junction: 'roundabout' }), ...back).metres > 1100);
  for (const p of [{ oneway: 'no' }, { oneway: 'yes', 'oneway:bus': 'no' }, { oneway: 'yes', 'oneway:psv': 'no' }]) assert.equal(metres(R.way(loop(p), ...back)), 319, JSON.stringify(p));
  const only = R.way(R.build(all(line([S, E], { oneway: 'yes' }))), ...back);
  assert.deepEqual([only.ok, only.points], [false, undefined]);
  assert.match(only.why, /One-way streets/);
});
test('roads that do not connect give a reason and never a line', () => {
  const g = R.build(all(line([S, E]), line([[61.51, 23.70], [61.51, 23.71]])));
  const w = R.way(g, at(S), { lat: 61.51, lon: 23.705 });
  assert.deepEqual([w.ok, w.points], [false, undefined]);
  assert.match(w.why, /not connected/);
  assert.match(R.way(g, at(S), { lat: 61.505, lon: 23.705 }).why, /no road within 50 m/);
});
test('roads that cross without a common point, such as a bridge, are not joined', () => {
  const g = R.build(all(line([[61.5, 23.70], [61.5, 23.71]]), line([[61.499, 23.705], [61.501, 23.705]])));
  assert.equal(R.way(g, { lat: 61.5, lon: 23.701 }, { lat: 61.501, lon: 23.705 }).ok, false);
});
test('footpaths, closed and private roads are left out, unless buses may use them', () => {
  const use = (p) => R.build(all(line([S, E], p), line([NW, NE], { highway: 'primary' }))).lines.length - 1;
  for (const p of [{ highway: 'footway' }, { highway: 'cycleway' }, { highway: 'steps' }, { highway: 'construction' }, { highway: 'service', access: 'private' }, { highway: 'residential', motor_vehicle: 'no' }]) assert.equal(use(p), 0, JSON.stringify(p));
  for (const p of [{}, { highway: 'service' }, { highway: 'busway' }, { highway: 'pedestrian', bus: 'yes' }, { highway: 'service', access: 'no', psv: 'designated' }]) assert.equal(use(p), 1, JSON.stringify(p));
});
test('a nearer road that leads nowhere does not hide the connected one', () => {
  const g = R.build(all(line([S, E]), line([E, NE]), line([[61.5002, 23.702], [61.5002, 23.7025]])));
  assert.equal(R.way(g, { lat: 61.50018, lon: 23.7022 }, at(NE)).ok, true);
});
test('the way passes the chosen points in order, and turning round is reported', () => {
  const g = R.build(all(line([S, E]), line([E, NE, NW, S]))), from = { lat: 61.5, lon: 23.702 }, to = { lat: 61.5, lon: 23.708 };
  const round = R.way(g, from, to, [{ lat: 61.502, lon: 23.705 }]);
  assert.ok(round.metres > 1000 && round.points.some(([lat, lon]) => lat === 61.502 && Math.abs(lon - 23.705) < 1e-6));
  assert.equal(round.turns, 0);
  assert.equal(R.way(g, from, to, [{ lat: 61.5, lon: 23.7095 }]).turns, 1);
  assert.match(R.way(g, from, to, [{ lat: 61.51, lon: 23.705 }]).why, /chosen point/);
});
test('files that are not roads in longitude and latitude are refused', () => {
  for (const [data, why] of [[null, /GeoJSON/], [{ type: 'Topology' }, /GeoJSON/], [all(), /no road/], [all(line([S, E], { highway: 'footway' })), /no road/],
    [{ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[327000, 6822000], [327100, 6822000]] } }] }, /longitude and latitude/],
    [{ type: 'Feature', geometry: { type: 'LineString', coordinates: [['a', 1], [2, 3]] } }, /longitude and latitude/]]) assert.throws(() => R.build(data), why);
});
test('several lines, a single feature and a bare geometry can be read', () => {
  const g = R.build({ type: 'MultiLineString', coordinates: [[[23.7, 61.5], [23.71, 61.5]], [[23.71, 61.5], [23.71, 61.502]]] });
  assert.deepEqual([g.lines.length, g.oneway], [2, false]);
  assert.equal(R.way(g, at(S), at(NE)).ok, true);
  assert.equal(R.build(line([S, E], { oneway: 'yes' })).oneway, true, 'knows about one-way streets');
});
test('a long way through many roads is the shortest one', () => {
  const lines = [], n = 40, p = (i, j) => [61.5 + i * 0.001, 23.7 + j * 0.002];
  for (let i = 0; i < n; i++) { lines.push(line(Array.from({ length: n }, (_, j) => p(i, j)))); lines.push(line(Array.from({ length: n }, (_, j) => p(j, i)))); }
  const w = R.way(R.build(all(...lines)), at(p(0, 0)), at(p(n - 1, n - 1)));
  assert.ok(Math.abs(w.metres - (39 * 111.32 + 39 * 0.002 * 111320 * Math.cos(61.52 * Math.PI / 180))) < 15, String(w.metres));
});
