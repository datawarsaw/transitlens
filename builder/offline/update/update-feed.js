/* UpdateFeed: loads the lines to compare from a GTFS ZIP and writes the updated ZIP. Needs FeedReader and UpdateCore.
   Files without changes are copied as compressed bytes. In changed files every other row keeps its exact text.
   The finished ZIP is read again and compared with the original for every service day before it is handed over. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(require('../match/feed-reader.js'), require('./update-core.js')); return; }
  const api = factory(root.FeedReader, root.UpdateCore);
  let feed = null;
  root.onmessage = async ({ data }) => {
    const report = (text) => root.postMessage({ progress: text });
    try {
      let result;
      if (data.action === 'open') { feed = null; feed = await api.open(data.file, data.name, report); result = feed.summary; } else if (data.action === 'load') result = await feed.load(data.routes, report); else result = await feed.write(data.plan, data.approved, report);
      root.postMessage({ id: data.id, result });
    } catch (e) { root.postMessage({ id: data.id, error: e && e.shown ? e.message : 'The feed could not be processed. The file may be damaged or may have changed on disk.' }); }
  };
}(typeof self !== 'undefined' ? self : this, function (FeedReader, Core) {
  'use strict';

  const { directory, readEntry, table, clean, fail } = FeedReader;
  const KNOWN = new Set(['agency.txt', 'stops.txt', 'routes.txt', 'trips.txt', 'stop_times.txt', 'calendar.txt', 'calendar_dates.txt', 'shapes.txt', 'fare_attributes.txt', 'fare_rules.txt', 'levels.txt', 'pathways.txt', 'feed_info.txt']);
  const LIMIT = { trips: 20000, mates: 100000, times: 1500000, span: 3700, points: 1000000, other: 300 * 1048576, output: 4000 * 1048576 };
  const WEEK = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];
  const seconds = (s) => { const m = /^\s*(\d{1,3}):([0-5]\d):([0-5]\d)\s*$/.exec(s); return m ? m[1] * 3600 + m[2] * 60 + +m[3] : null; };
  const pad = (n) => String(n).padStart(2, '0');
  const clock = (t) => pad(Math.floor(t / 3600)) + ':' + pad(Math.floor(t / 60) % 60) + ':' + pad(t % 60);

  async function open(file, fileName, report = () => {}) {
    const { summary } = await FeedReader.open(file, fileName, report); // Checks the ZIP, stops.txt and routes.txt.
    if (!summary.lines) fail('An update needs a complete GTFS ZIP with routes, trips and stop times.');
    if (summary.notes.some((n) => /wrong number of columns|more than once/.test(n))) fail('This feed has damaged or repeated rows, so it cannot be updated safely. ' + summary.notes.join(' '));
    const entries = await directory(file), top = entries.find((e) => /(?:^|\/)stops\.txt$/.test(e.name) && !/(?:^|\/)(?:__MACOSX\/|\.)/.test(e.name)).name.slice(0, -9);
    const at = (name) => entries.find((e) => e.name === top + name);
    const read = async (name, need, want, onRow, wanted) => {
      const e = at(name);
      if (!e) return;
      const odd = await readEntry(file, e, name, table(name, need, want, onRow, wanted), report);
      if (odd) fail(name + ' has ' + odd + ' rows with a wrong number of columns, so this feed cannot be updated safely.');
    };
    if (!at('calendar.txt') && !at('calendar_dates.txt')) fail('This feed has neither calendar.txt nor calendar_dates.txt.');
    const rows = [], exceptions = [], weekly = new Set(), seen = new Set();
    await read('calendar.txt', ['service_id', ...WEEK, 'start_date', 'end_date'], [], ([id, ...v]) => {
      const start = Core.toDay(v[7].trim()), end = Core.toDay(v[8].trim());
      if (weekly.has(id)) fail('calendar.txt contains service ' + id + ' twice.');
      if (!id || start === null || end === null || end - start > LIMIT.span || v.slice(0, 7).some((x) => !/^\s*[01]\s*$/.test(x))) fail('calendar.txt has an invalid row for service ' + id + '.');
      weekly.add(id);
      rows.push({ id, days: v.slice(0, 7).map(Number), start, end });
    });
    await read('calendar_dates.txt', ['service_id', 'date', 'exception_type'], [], ([id, date, type]) => {
      const day = Core.toDay(date.trim()), key = id + '\n' + date.trim();
      if (!id || day === null || !/^\s*[12]\s*$/.test(type)) fail('calendar_dates.txt has an invalid row for service ' + id + '.');
      if (seen.has(key)) fail('calendar_dates.txt contains service ' + id + ' and date ' + date + ' twice.');
      seen.add(key);
      exceptions.push({ id, day, type: +type });
    });
    const days = Core.serviceDays(rows, exceptions);
    let first = Infinity, last = -Infinity;
    for (const set of days.values()) for (const d of set) { if (d < first) first = d; if (d > last) last = d; }
    if (first === Infinity) fail('No service in this feed runs on any day.');
    const index = new Map(summary.stops.map((s, i) => [s.id, i]));
    const info = { ...summary, range: [first, last], files: entries.filter((e) => e.name.startsWith(top) && !e.name.endsWith('/')).map((e) => e.name.slice(top.length)) };

    /* ---------- the lines to compare ---------- */
    let loaded = null;
    async function load(chosen, tell = report) {
      const wanted = new Map(chosen.map((i) => [summary.routes[i].id, i])), trips = new Map(), all = new Set(), blocks = new Map(), mates = new Map();
      await read('trips.txt', ['route_id', 'service_id', 'trip_id'], ['trip_headsign', 'direction_id', 'shape_id', 'block_id'], ([route, service, id, headsign, direction, shape, block]) => {
        if (!id || all.has(id)) fail('trips.txt contains trip ' + id + ' twice.');
        all.add(id);
        const r = wanted.get(route.trim());
        if (r === undefined) { if (block) { if (!blocks.has(block)) blocks.set(block, []); blocks.get(block).push([id, service, route.trim(), clean(headsign), direction.trim()]); } return; }
        if (!days.has(service)) fail('Trip ' + id + ' uses service ' + service + ', which has no calendar.');
        if (trips.size >= LIMIT.trips) fail('These lines have more than ' + LIMIT.trips + ' trips.');
        trips.set(id, { id, route: r, service, headsign: clean(headsign), direction: direction.trim(), shape, block, refs: [], frequency: false, stops: [], arr: [], dep: [], seq: [], tp: [], dist: [] });
      });
      // Other trips sharing vehicle blocks on any line. When the whole feed fits inside LIMIT.mates, include
      // other-line blocks too so manual reassignment onto another line's block is checked for overlaps.
      const used = new Set([...trips.values()].map((t) => t.block).filter(Boolean));
      let totalMateCount = 0;
      for (const list of blocks.values()) totalMateCount += list.length;
      const blockKeys = totalMateCount <= LIMIT.mates ? blocks.keys() : used;
      for (const b of blockKeys) for (const [id, service, routeId, headsign, direction] of blocks.get(b) || []) { if (mates.size >= LIMIT.mates) fail('Too many trips share the vehicle blocks of these lines.'); mates.set(id, { id, block: b, service, routeId, headsign, direction, span: [Infinity, -Infinity], firstSeq: Infinity, lastSeq: -Infinity, firstStop: -1, lastStop: -1 }); }
      const both = { has: (id) => trips.has(id) || mates.has(id) };
      let kept = 0;
      await read('stop_times.txt', ['trip_id', 'arrival_time', 'departure_time', 'stop_id', 'stop_sequence'], ['timepoint', 'shape_dist_traveled'], ([id, arrive, leave, stop, order, tp, dist]) => {
        const t = trips.get(id), m = mates.get(id), a = seconds(arrive), d = seconds(leave);
        if (m) {
          const s = index.get(stop.trim()), ord = /^\s*\d+\s*$/.test(order) ? +order : NaN;
          for (const x of [a, d]) if (x !== null) { if (x < m.span[0]) m.span[0] = x; if (x > m.span[1]) m.span[1] = x; }
          if (s !== undefined && !Number.isNaN(ord)) {
            if (ord < m.firstSeq) { m.firstSeq = ord; m.firstStop = s; }
            if (ord > m.lastSeq) { m.lastSeq = ord; m.lastStop = s; }
          }
          return;
        }
        if (!t) return;
        if (++kept > LIMIT.times) fail('These lines have too many stop times.');
        const s = index.get(stop.trim());
        if (!/^\s*\d+\s*$/.test(order) || (a === null && arrive.trim()) || (d === null && leave.trim())) fail('stop_times.txt has an invalid time or order for trip ' + id + '.');
        if (s === undefined) fail('Trip ' + id + ' uses stop ' + stop + ', which is not in stops.txt.');
        t.stops.push(s); t.arr.push(a); t.dep.push(d); t.seq.push(+order); t.tp.push(tp.trim()); t.dist.push(dist.trim());
      }, both);
      for (const t of trips.values()) {
        const o = t.seq.map((x, i) => i).sort((x, y) => t.seq[x] - t.seq[y]);
        for (const k of ['stops', 'arr', 'dep', 'seq', 'tp', 'dist']) t[k] = o.map((i) => t[k][i]);
        if (t.seq.some((x, i) => i && x === t.seq[i - 1])) fail('Trip ' + t.id + ' has the same stop_sequence twice.');
      }
      // Any other file that mentions a trip, including files that are not part of the GTFS standard.
      for (const name of info.files.filter((n) => /^[^/]+\.txt$/.test(n) && !KNOWN.has(n))) {
        const e = at(name);
        if (e.size > LIMIT.other) fail(name + ' is too large to check here.');
        const head = await firstRow(e, name), cols = head.filter((c) => /(?:^|_)trip_id$/.test(c)), record = head.includes('record_id') ? ['record_id'] : [];
        if (!cols.length && !record.length) continue;
        const count = new Map();
        await read(name, [...cols, ...record], [], (r) => { for (const id of new Set(r)) if (trips.has(id)) count.set(id, (count.get(id) || 0) + 1); });
        for (const [id, n] of count) if (name === 'frequencies.txt') trips.get(id).frequency = true; else trips.get(id).refs.push(name + ': ' + n);
      }
      const shapes = await readShapes(new Set([...trips.values()].map((t) => t.shape).filter(Boolean)));
      loaded = { trips, mates, all, routes: chosen, shapes };
      return {
        shapes: [...shapes],
        trips: [...trips.values()].map(({ seq, ...t }) => t),
        days: [...days].map(([id, set]) => [id, Core.sorted(set)]),
        weekly: [...weekly],
        allBlocks: [...new Set([...blocks.keys(), ...used])],
        mates: [
          ...[...mates.values()].filter((m) => m.span[0] < Infinity).map(({ firstSeq, lastSeq, ...m }) => m),
          ...[...trips.values()].filter((t) => t.block && [...t.arr, ...t.dep].some((x) => x !== null)).map((t) => ({ id: t.id, block: t.block, service: t.service, routeId: summary.routes[t.route].id, headsign: t.headsign, direction: t.direction, span: Core.span(t), firstStop: t.stops[0], lastStop: t.stops[t.stops.length - 1] })),
        ],
      };
    }
    // The shapes of these trips, as text. Only the map and new stops need them, so a damaged shapes.txt is no reason to stop.
    async function readShapes(wanted) {
      const out = new Map();
      let count = 0;
      if (!wanted.size || !at('shapes.txt')) return out;
      try {
        await read('shapes.txt', ['shape_id', 'shape_pt_lat', 'shape_pt_lon', 'shape_pt_sequence'], ['shape_dist_traveled'], ([id, lat, lon, order, dist]) => {
          if (!wanted.has(id)) return;
          if (++count > LIMIT.points || !/^\s*\d+\s*$/.test(order) || [lat, lon].some((x) => !/^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(x))) fail('shapes.txt cannot be used.');
          if (!out.has(id)) out.set(id, []);
          out.get(id).push({ lat: lat.trim(), lon: lon.trim(), dist: dist.trim(), order: +order });
        }, wanted);
      } catch (e) { if (!e.shown) throw e; return new Map(); }
      for (const [id, l] of out) out.set(id, l.sort((a, b) => a.order - b.order).map(({ order, ...p }) => p));
      return out;
    }
    async function firstRow(entry, name) {
      let row = null;
      const stop = {}, sink = { push(text) { this.text = (this.text || '') + text; const end = this.text.indexOf('\n'); if (end >= 0 || this.text.length > 100000) { row = this.text.slice(0, end); throw stop; } }, end() { row = this.text || ''; } };
      try { await readEntry(file, entry, name, sink); } catch (e) { if (e !== stop) throw e; }
      return (row || '').replace(/^\ufeff/, '').split(',').map((c) => c.replace(/["\r]/g, '').trim().toLowerCase());
    }

    /* ---------- writing ---------- */
    // Splits a row into fields and remembers which were quoted, so that a changed row keeps its style.
    function parse(line) {
      const out = [];
      let i = 0;
      const text = line.replace(/\r?\n?$/, '');
      for (;;) {
        if (text[i] === '"') {
          let v = '';
          for (i++; ; i++) { if (i >= text.length) fail('A changed row has an open quote.'); if (text[i] === '"') { if (text[i + 1] === '"') { v += '"'; i++; } else break; } else v += text[i]; }
          i++;
          while (i < text.length && text[i] !== ',') i++;
          out.push({ v, q: true });
        } else { let e = text.indexOf(',', i); if (e < 0) e = text.length; out.push({ v: text.slice(i, e), q: false }); i = e; }
        if (i >= text.length) return out;
        i++;
      }
    }
    const join = (cells) => cells.map(({ v, q }) => (q || /[",\r\n]/.test(v) ? '"' + v.replaceAll('"', '""') + '"' : v)).join(',');

    // edit(cells, columns) returns true to keep the row text, null to drop it, LATER to hold it back, changed cells, or
    // {before, cells, after} with new rows around it. extra() returns new rows for the end. stats.same says that all old text is there, unchanged and first.
    async function rewrite(entry, name, key, wanted, edit, extra, tell, addCol) {
      const packer = new CompressionStream('deflate-raw'), writer = packer.writable.getWriter(), encoder = new TextEncoder(), parts = [];
      let crc = 0xffffffff, size = 0, packed = 0;
      const collect = (async () => { const r = packer.readable.getReader(); for (;;) { const { done, value } = await r.read(); if (done) return; parts.push(value); packed += value.length; } })();
      const queue = [];
      const put = (text) => { if (!text) return; const b = encoder.encode(text); crc = FeedReader.crc(b, crc); size += b.length; queue.push(b); };
      let rest = '', columns = null, at = -1, eol = '\n', style = [], ended = true;
      const stats = { kept: 0, changed: 0, dropped: 0, added: 0 };
      function handle(record) {
        if (!columns) {
          const cells = parse(record.replace(/^\ufeff/, ''));
          if (addCol && !cells.some((c) => c.v.trim().toLowerCase() === addCol)) {
            cells.push({ v: addCol, q: false });
            columns = Object.fromEntries(cells.map((c, i) => [c.v.trim().toLowerCase(), i]));
            at = columns[key]; eol = /\r\n$/.test(record) ? '\r\n' : '\n'; style = cells;
            const end = (/(\r?\n)$/.exec(record) || [''])[0];
            return (/^\ufeff/.test(record) ? '\ufeff' : '') + join(cells) + end;
          }
          columns = Object.fromEntries(cells.map((c, i) => [c.v.trim().toLowerCase(), i]));
          at = columns[key]; eol = /\r\n$/.test(record) ? '\r\n' : '\n'; style = cells;
          return record;
        }
        const padEnd = (rec) => {
          if (!addCol) return rec;
          const end = (/(\r?\n)$/.exec(rec) || [''])[0];
          const body = end ? rec.slice(0, -end.length) : rec;
          return body + ',' + end;
        };
        if (at === 0 && !addCol) {
          const id = record[0] === '"' ? record.slice(1, record.indexOf('"', 1)) : record.slice(0, record.search(/[,\r\n]|$/));
          if (!wanted.has(id) && !(record[0] === '"' && record[record.indexOf('"', 1) + 1] === '"')) { stats.kept++; return record; }
        }
        if (!record.trim()) return record;
        const cells = parse(record);
        if (addCol && cells.length < style.length) while (cells.length < style.length) cells.push({ v: '', q: false });
        if (!wanted.has(cells[at].v)) { stats.kept++; return padEnd(record); }
        const done = edit(cells, columns);
        if (done === LATER) return ''; // Comes back with the last row of the trip.
        if (done === true) { stats.kept++; return padEnd(record); }
        if (done === null) { stats.dropped++; return ''; }
        if (done.count) for (const k of ['kept', 'changed', 'dropped']) stats[k] += done.count[k]; else stats.changed++;
        const end = (/(\r?\n)$/.exec(record) || [''])[0];
        if (!done.cells) return join(done) + end;
        stats.added += done.count ? done.count.added : done.before.length + done.after.length;
        return [...done.before, done.cells, ...done.after].map(join).join(end || eol) + end;
      }
      const sink = {
        push(text) {
          text = rest + text;
          const lines = text.split('\n'), out = [];
          rest = lines.pop();
          let open = '';
          for (const l of lines) {
            const line = open + l + '\n';
            // An odd number of quotes means that a quoted field continues on the next line.
            if (line.includes('"') && !PLAIN.test(line) && (line.split('"').length - 1) % 2) { open = line; if (open.length > 1e6) fail(name + ' has a row that is too long.'); continue; }
            open = ''; out.push(handle(line));
          }
          rest = open + rest;
          put(out.join(''));
        },
        end() {
          if (rest) { put(handle(rest)); ended = false; }
          stats.same = ~crc >>> 0 === entry.crc && size === entry.size;
          const rows = extra ? extra(columns, style) : [];
          if (rows.length && !ended) put(eol);
          for (const r of rows) { put(join(r) + eol); stats.added++; }
        },
      };
      // Back-pressure: the reader waits until the packer has taken the queued text.
      await FeedReader.readRaw(file, entry, name, sink, async () => { while (queue.length) await writer.write(queue.shift()); }, tell);
      await writer.close();
      await collect;
      return { blob: new Blob(parts), size, packed, crc: ~crc >>> 0, stats };
    }
    const LATER = Symbol('later');
    const PLAIN = /^(?:"[^"]*"|[^",]*)(?:,(?:"[^"]*"|[^",]*))*\r?\n$/;
    function created(text) {
      const b = new TextEncoder().encode(text);
      return { blob: new Blob([b]), size: b.length, packed: b.length, crc: ~FeedReader.crc(b, 0xffffffff) >>> 0, stored: true, stats: { kept: 0, changed: 0, dropped: 0, added: text.split('\n').length - 2 } };
    }

    async function write(plan, approved, tell = report) {
      if (!loaded) fail('Load the lines again before writing.');
      const { trips, all } = loaded, names = new Set(days.keys());
      for (const [id, proof] of Object.entries(plan.expect)) if (!trips.has(id) || Core.proof(trips.get(id)) !== proof) fail('Trip ' + id + ' is not the same as in the comparison. Compare again.');
      const again = await directory(file).catch(() => fail('The GTFS file has changed or is no longer available. Choose it again.'));
      if (JSON.stringify(again) !== JSON.stringify(entries)) fail('The GTFS file has changed since the comparison. Choose it again.');

      // New IDs are built from the original ones and never repeat an existing ID.
      const unique = (base, taken) => { for (let n = 1; ; n++) { const id = base + '_u' + n; if (!taken.has(id)) { taken.add(id); return id; } } };
      const fresh = plan.stops || [], drawn = plan.shapes || [], count = summary.stops.length;
      for (const s of fresh) { const { problems } = Core.checkStop(s, summary.stops); if (problems.length || fresh.some((x) => x !== s && x.id === s.id)) fail('The new stop ' + s.id + ' cannot be added. ' + problems.join(' ')); }
      const place = new Map(fresh.map((s, i) => [s.stop, count + i])), positions = (list) => list.map((i) => (i < count ? i : place.get(i))), stopId = (i) => (i < count ? summary.stops[i].id : fresh[place.get(i) - count].id);
      const shapeIds = new Map(), usedShapes = new Set();
      const service = new Map(), serviceId = (k) => service.get(k) || k;
      for (const s of plan.services) service.set(s.key, unique(s.from, names));
      const added = plan.added.map((a) => ({ ...a, id: unique(a.like, all), service: serviceId(a.service) })), edits = new Map(Object.entries(plan.trips));
      const copies = new Map();
      for (const a of added) copies.set(a.like, [...(copies.get(a.like) || []), a]);
      const wanted = new Set([...edits.keys(), ...copies.keys()]), files = new Map(), later = [];
      const set = (cells, columns, name, v) => { if (columns[name] !== undefined && cells[columns[name]]) cells[columns[name]] = { ...cells[columns[name]], v }; };
      const copy = (cells) => cells.map((c) => ({ ...c })), blank = (style, columns, values) => { const n = style.map((c) => ({ v: '', q: c.q })); for (const [k, v] of Object.entries(values)) if (columns[k] !== undefined) n[columns[k]].v = v; return n; };
      let empty = [];

      if (fresh.length) files.set('stops.txt', await rewrite(at('stops.txt'), 'stops.txt', 'stop_id', new Set(), () => true, (col, style) => {
        const rows = fresh.map((s) => blank(style, col, { stop_id: s.id, stop_name: clean(s.name), stop_lat: s.lat, stop_lon: s.lon }));
        empty = Object.keys(col).filter((c) => !['stop_id', 'stop_name', 'stop_lat', 'stop_lon'].includes(c));
        return rows;
      }, tell));
      if (drawn.length) {
        await read('shapes.txt', ['shape_id'], [], ([id]) => usedShapes.add(id));
        for (const s of drawn) shapeIds.set(s.key, unique(s.from, usedShapes));
        files.set('shapes.txt', await rewrite(at('shapes.txt'), 'shapes.txt', 'shape_id', new Set(), () => true, (col, style) => drawn.flatMap((s) => s.points.map((p, i) => blank(style, col, { shape_id: shapeIds.get(s.key), shape_pt_lat: p.lat, shape_pt_lon: p.lon, shape_pt_sequence: String(i + 1), shape_dist_traveled: p.dist }))), tell));
      }

      if (wanted.size) {
        const tripsHead = await firstRow(at('trips.txt'), 'trips.txt');
        const needsBlockCol = !tripsHead.includes('block_id') && ([...edits.values()].some((e) => e.block) || added.some((a) => a.block));
        files.set('trips.txt', await rewrite(at('trips.txt'), 'trips.txt', 'trip_id', wanted, (cells, col) => {
          const id = cells[col.trip_id].v, e = edits.get(id);
          for (const a of copies.get(id) || []) { const n = copy(cells); set(n, col, 'trip_id', a.id); set(n, col, 'service_id', a.service); if (a.block !== undefined) set(n, col, 'block_id', a.block); else if (a.noBlock) set(n, col, 'block_id', ''); if (a.shape) set(n, col, 'shape_id', shapeIds.get(a.shape)); later.push(n); }
          if (!e) return true;
          if (e.drop) return null;
          const next = serviceId(e.service);
          const wantBlock = e.block !== undefined ? e.block : (e.noBlock ? '' : undefined);
          const blockChanged = wantBlock !== undefined && col.block_id !== undefined && cells[col.block_id].v !== wantBlock;
          if (next === cells[col.service_id].v && !e.shape && !blockChanged) return true;
          set(cells, col, 'service_id', next); if (wantBlock !== undefined) set(cells, col, 'block_id', wantBlock); if (e.shape) set(cells, col, 'shape_id', shapeIds.get(e.shape));
          return cells;
        }, () => later.splice(0), tell, needsBlockCol ? 'block_id' : null));
        const held = new Map(), collect = (id, i, cells) => { if (!((edits.get(id) || {}).edit || (copies.get(id) || []).some((a) => a.edit))) return null; if (!held.has(id)) held.set(id, new Map()); const h = held.get(id); h.set(i, copy(cells)); return h.size === trips.get(id).seq.length ? h : null; };
        const spot = new Map([...wanted].map((id) => [id, new Map(trips.get(id).seq.map((q, i) => [q, i]))])), rows = new Map(added.map((a) => [a.id, []]));
        files.set('stop_times.txt', await rewrite(at('stop_times.txt'), 'stop_times.txt', 'trip_id', wanted, (cells, col) => {
          const id = cells[col.trip_id].v, e = edits.get(id), i = spot.get(id).get(+cells[col.stop_sequence].v), whole = collect(id, i, cells);
          for (const a of copies.get(id) || []) if (a.edit) { if (whole) rebuilt(whole, col, trips.get(id), a).rows.forEach((n, j) => { set(n, col, 'trip_id', a.id); set(n, col, 'service_id', a.service); rows.get(a.id).push([j, n]); }); } else for (const [j, n] of versionRows(cells, col, trips.get(id), a, i)) { set(n, col, 'trip_id', a.id); set(n, col, 'service_id', a.service); rows.get(a.id).push([j, n]); }
          if (!e) return true;
          if (e.drop) return null;
          if (e.edit) {
            if (!whole) return LATER;
            const { rows: list, count } = rebuilt(whole, col, trips.get(id), e), next = serviceId(e.service);
            for (const n of list) set(n, col, 'service_id', next);
            return { before: list.slice(0, -1), cells: list.at(-1), after: [], count };
          }
          const next = serviceId(e.service), other = col.service_id !== undefined && cells[col.service_id].v !== next;
          if (!e.arr && !other) return true;
          if (!e.arr) { set(cells, col, 'service_id', next); return cells; }
          const list = versionRows(cells, col, trips.get(id), e, i), own = list.findIndex(([j]) => !e.from || e.from[j] === i);
          for (const [, n] of list) set(n, col, 'service_id', next);
          if (e.exact && JSON.stringify(list[own][1]) === JSON.stringify(cells)) return true;
          return { before: list.slice(0, own).map((r) => r[1]), cells: list[own][1], after: list.slice(own + 1).map((r) => r[1]) };
        }, () => [...rows.values()].flatMap((l) => l.sort((a, b) => a[0] - b[0]).map((r) => r[1])), tell));
      }
      // All rows of a trip that ../route has edited, in their new order. Old rows keep their other columns.
      function rebuilt(old, col, trip, v) {
        const count = { kept: 0, changed: 0, dropped: trip.seq.length - v.from.filter((k) => k >= 0).length, added: 0 }, kept = v.from.filter((k) => k >= 0), same = kept.every((k, i) => !i || k > kept[i - 1]);
        // Numbers stay where the order allows it. After a new order, the old numbers are used again from the start.
        const free = [...trip.seq], numbers = [];
        v.from.forEach((k, j) => numbers.push(Math.max(same ? (k >= 0 ? trip.seq[k] : 0) : free[j] ?? 0, j ? numbers[j - 1] + 1 : same && k < 0 ? Math.max(0, trip.seq[0] - v.from.findIndex((x) => x >= 0)) : 0)));
        const rows = v.stops.map((s, j) => {
          const k = v.from[j];
          let n;
          if (k >= 0) n = copy(old.get(k)); else {
            const beside = old.get(v.from.slice(0, j).findLast((x) => x >= 0) ?? kept[0]);
            n = blank(beside, col, { trip_id: trip.id, stop_id: stopId(s), timepoint: '1' });
            if (col.stop_headsign !== undefined) n[col.stop_headsign].v = beside[col.stop_headsign].v; // The bus still shows the sign of the stop before.
          }
          const before = JSON.stringify(n);
          if (v.arr[j] !== null) set(n, col, 'arrival_time', clock(v.arr[j])); if (v.dep[j] !== null) set(n, col, 'departure_time', clock(v.dep[j]));
          if (v.est[j]) set(n, col, 'timepoint', '0');
          if (k < 0 || +n[col.stop_sequence].v !== numbers[j]) set(n, col, 'stop_sequence', String(numbers[j]));
          if (v.along && v.along[j] !== null) set(n, col, 'shape_dist_traveled', v.along[j]);
          count[k < 0 ? 'added' : JSON.stringify(n) === before ? 'kept' : 'changed']++;
          return n;
        });
        return { rows, count };
      }
      // One old row in its new version, with the rows of new stops that follow it. New stops at the start come before the first row.
      function versionRows(cells, col, trip, v, i) {
        const row = copy(cells), order = v.from || trip.stops.map((_, k) => k), at = order.indexOf(i), out = [[at, row]];
        const same = (mine, old, j) => v.exact && mine[j] === old[i]; // Keeps the text of ../times, such as 7:05:00, where the time stays.
        const time = (c, j) => { if (v.arr[j] !== null && !same(v.arr, trip.arr, j)) set(c, col, 'arrival_time', clock(v.arr[j])); if (v.dep[j] !== null && !same(v.dep, trip.dep, j)) set(c, col, 'departure_time', clock(v.dep[j])); if (v.est[j]) set(c, col, 'timepoint', '0'); };
        time(row, at);
        if (!v.from) return out;
        // Numbers stay as they are where there is room; otherwise the following ones move up.
        const numbers = [], start = Math.max(0, trip.seq[0] - order.findIndex((k) => k >= 0));
        for (const k of order) numbers.push(Math.max(k >= 0 ? trip.seq[k] : 0, numbers.length ? numbers.at(-1) + 1 : start));
        if (numbers[at] !== trip.seq[i]) set(row, col, 'stop_sequence', String(numbers[at]));
        const far = v.along && v.along[at], old = col.shape_dist_traveled !== undefined && cells[col.shape_dist_traveled].v.trim();
        if (far && far.add && /^\d+(?:\.\d+)?$/.test(old)) set(row, col, 'shape_dist_traveled', (+old + far.add).toFixed(Math.max(far.digits, (old.split('.')[1] || '').length)));
        const add = (j) => {
          const n = blank(cells, col, { trip_id: trip.id, stop_id: stopId(v.stops[j]), stop_sequence: String(numbers[j]), timepoint: '1', shape_dist_traveled: v.along ? v.along[j].at : '' });
          // The bus still shows the sign of the stop before.
          if (col.stop_headsign !== undefined) n[col.stop_headsign].v = cells[col.stop_headsign].v;
          time(n, j); out.push([j, n]);
        };
        for (let j = at + 1; j < order.length && order[j] < 0; j++) add(j);
        if (order.slice(0, at).every((k) => k < 0)) for (let j = 0; j < at; j++) add(j);
        return out.sort((a, b) => a[0] - b[0]);
      }
      // New services. "minus" copies a weekly service with its exceptions and takes days out; otherwise the days are listed.
      const minus = new Map();
      for (const s of plan.services) if (s.minus) minus.set(s.from, [...(minus.get(s.from) || []), s]);
      if (minus.size) {
        const out = [];
        files.set('calendar.txt', await rewrite(at('calendar.txt'), 'calendar.txt', 'service_id', minus, (cells, col) => { for (const s of minus.get(cells[col.service_id].v)) { const n = copy(cells); set(n, col, 'service_id', serviceId(s.key)); out.push(n); } return true; }, () => out, tell));
      }
      if (plan.services.length) {
        const list = [], row = new Map(rows.map((r) => [r.id, r]));
        for (const s of plan.services) {
          const id = serviceId(s.key), target = new Set(s.minus ? [...days.get(s.from)].filter((d) => !s.days.includes(d)) : s.days);
          if (!s.minus) { for (const d of Core.sorted(target)) list.push([id, d, 1]); continue; }
          const r = row.get(s.from);
          const normal = (d) => d >= r.start && d <= r.end && r.days[Core.weekday(d)] === 1;
          for (let d = r.start; d <= r.end; d++) if (normal(d) && !target.has(d)) list.push([id, d, 2]);
          for (const d of Core.sorted(target)) if (!normal(d)) list.push([id, d, 1]);
        }
        if (at('calendar_dates.txt')) {
          files.set('calendar_dates.txt', await rewrite(at('calendar_dates.txt'), 'calendar_dates.txt', 'service_id', new Set(), () => true, (col, style) => list.map(([id, d, type]) => { const n = style.map((c) => ({ v: '', q: c.q })); n[col.service_id].v = id; n[col.date].v = Core.fromDay(d); n[col.exception_type].v = String(type); return n; }), tell));
        } else files.set('calendar_dates.txt', created('service_id,date,exception_type\n' + list.map(([id, d, type]) => join([{ v: id }, { v: Core.fromDay(d) }, { v: String(type) }]) + '\n').join('')));
      }

      tell('Writing the ZIP');
      const blob = await assemble(files);
      const seen = approved.map((it) => (it.next ? { ...it, next: { ...it.next, stops: positions(it.next.stops) } } : it));
      const { check, got } = await verify(blob, files, seen, added, shapeIds, tell);
      // What the finished ZIP really contains for each approved change.
      const running = new Map(got.days), applied = approved.map((it) => {
        const now = it.kind === 'missing' ? null : added.find((a) => a.item === it.id) || { id: it.trip.id }, t = now && got.trips.find((x) => x.id === now.id), old = it.trip && (!now || now.id !== it.trip.id) && got.trips.find((x) => x.id === it.trip.id);
        return { item: it.id, trip: t ? t.id : null, service: t ? t.service : null, shape: t ? t.shape : null, block: t ? (t.block || '') : null, days: t ? running.get(t.service) : [], stops: t ? t.stops.map((i) => got.stops[i].id) : [], arr: t ? t.arr : [], dep: t ? t.dep : [], rest: old ? running.get(old.service) : [] };
      });
      return { blob, check, applied, source: await hash(file), sha256: await hash(blob), stops: fresh.map(({ id, name, lat, lon }) => ({ id, name: clean(name), lat, lon, empty })), shapes: drawn.map((s) => ({ id: shapeIds.get(s.key), from: s.from, ...(s.note ? { note: s.note } : {}) })), files: [...files].map(([name, f]) => ({ name, ...f.stats })), added: added.map((a) => ({ id: a.id, like: a.like, service: a.service })), services: plan.services.map((s) => ({ id: serviceId(s.key), from: s.from })), cleared: plan.cleared };
    }

    // Pages without a secure address have no crypto.subtle. The report then has no hash.
    async function hash(blob) {
      if (typeof crypto === 'undefined' || !crypto.subtle) return null;
      return [...new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()))].map((b) => b.toString(16).padStart(2, '0')).join('');
    }
    async function assemble(files) {
      const parts = [], central = [], list = [...entries], utf8 = new TextEncoder();
      for (const name of files.keys()) if (!at(name)) list.push({ name: top + name, created: true, time: at('trips.txt').time });
      let offset = 0;
      for (const e of list) {
        const f = e.name.startsWith(top) ? files.get(e.name.slice(top.length)) : undefined, name = e.created ? utf8.encode(e.name) : e.raw;
        const size = f ? f.size : e.size, packed = f ? f.packed : e.packed, crc = f ? f.crc : e.crc, method = f ? (f.stored ? 0 : 8) : e.method, flags = e.created ? 0x800 : e.flags & ~8;
        const local = new DataView(new ArrayBuffer(30)), dir = new DataView(new ArrayBuffer(46));
        const shared = (v, p) => { v.setUint16(p, 20, true); v.setUint16(p + 2, flags, true); v.setUint16(p + 4, method, true); v.setUint32(p + 6, e.time, true); v.setUint32(p + 10, crc, true); v.setUint32(p + 14, packed, true); v.setUint32(p + 18, size, true); v.setUint16(p + 22, name.length, true); };
        local.setUint32(0, 0x04034b50, true); shared(local, 4);
        dir.setUint32(0, 0x02014b50, true); dir.setUint16(4, e.made ?? 788, true); shared(dir, 6); dir.setUint32(38, e.external ?? 0x81a40000, true); dir.setUint32(42, offset, true);
        const body = f ? f.blob : await FeedReader.packed(file, e);
        parts.push(local, name, body); central.push(dir, name);
        offset += 30 + name.length + packed;
        if (offset > LIMIT.output) fail('The updated ZIP would be too large.');
      }
      const length = central.reduce((n, p) => n + p.byteLength, 0), end = new DataView(new ArrayBuffer(22));
      end.setUint32(0, 0x06054b50, true); end.setUint16(8, list.length, true); end.setUint16(10, list.length, true); end.setUint32(12, length, true); end.setUint32(16, offset, true);
      return new Blob([...parts, ...central, end], { type: 'application/zip' });
    }

    async function verify(blob, files, approved, added, shapeIds, tell) {
      tell('Checking the updated feed');
      const wrong = (what) => fail('The check of the updated feed failed (' + what + '), so nothing was saved. Please report this.');
      const now = new Map((await directory(blob)).map((e) => [e.name, e]));
      for (const e of entries) {
        const n = now.get(e.name);
        if (!n) wrong(e.name + ' is missing');
        if (!files.has(e.name.slice(top.length)) && (n.crc !== e.crc || n.size !== e.size)) wrong(e.name + ' changed');
      }
      const before = { trips: [...loaded.trips.values()], days };
      const copyOf = await open(blob, 'updated.zip', () => {}), got = await copyOf.load(loaded.routes, tell);
      for (const name of ['stops.txt', 'shapes.txt', 'calendar.txt', 'calendar_dates.txt']) if (files.has(name) && at(name) && !files.get(name).stats.same) wrong(name + ' lost or changed old rows');
      // Old stops are the same, and only stops of approved departures are new.
      const stopText = (s) => JSON.stringify([s.id, clean(s.name), s.lat, s.lon]), stops = copyOf.summary.stops, allowed = new Set(approved.flatMap((it) => (it.next ? it.next.added.map(stopText) : [])));
      if (JSON.stringify(stops.slice(0, summary.stops.length)) !== JSON.stringify(summary.stops)) wrong('old stops');
      const extra = stops.slice(summary.stops.length).map(stopText);
      if (extra.length !== allowed.size || extra.some((s) => !allowed.has(s))) wrong('new stops');
      const shapes = new Map(got.shapes), keys = new Map([...shapeIds].map(([key, id]) => [id, key]));
      for (const [id, points] of loaded.shapes) if (shapes.has(id) && JSON.stringify(shapes.get(id)) !== JSON.stringify(points)) wrong('shape ' + id);
      for (const it of approved) if (it.next && it.next.shape && JSON.stringify(shapes.get(shapeIds.get(it.next.shape.key))) !== JSON.stringify(it.next.shape.points)) wrong('a new route shape');
      const result = Core.verify(approved, before, { trips: got.trips.map((t) => ({ ...t, shape: keys.get(t.shape) || t.shape })), days: new Map(got.days.map(([id, l]) => [id, new Set(l)])) });
      if (result.wrong.length) wrong('service on ' + Core.fromDay(result.wrong[0]));
      // Services that existed before must run on the same days as before.
      const after = new Map(got.days);
      for (const [id, set] of days) if (JSON.stringify(after.get(id)) !== JSON.stringify(Core.sorted(set))) wrong('service ' + id);
      if (got.trips.length !== before.trips.length + added.length - approvedDrops(files)) wrong('number of trips');
      // Edited trips: estimates are marked, and distances grow along the shape and end on it.
      for (const it of approved) {
        if (!it.next || !it.next.edit) continue;
        const a = added.find((x) => x.item === it.id), t = got.trips.find((x) => x.id === (a ? a.id : it.trip.id)), end = +(shapes.get(t.shape) || [{}]).at(-1).dist, dist = t.dist.filter((d) => d !== '').map(Number);
        if (it.next.est.some((e, j) => e && t.tp[j] !== '0' && it.trip.tp.some(Boolean))) wrong('estimates of trip ' + t.id);
        if (it.next.along && dist.some((d, i) => !(d >= (i ? dist[i - 1] : 0)) || d > end * 1.001 + 0.001)) wrong('distances of trip ' + t.id);
      }
      return { check: { days: result.days, trips: got.trips.length, untouched: entries.length - [...files.keys()].filter((n) => at(n)).length }, got: { trips: got.trips, days: got.days, stops } };
    }
    const approvedDrops = (files) => (files.has('trips.txt') ? files.get('trips.txt').stats.dropped : 0);

    return { summary: info, load, write };
  }

  return Object.freeze({ open, seconds, clock });
}));
