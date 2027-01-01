/* FeedReader: reads only what stop matching needs from a GTFS ZIP or a single stops.txt. No DOM, no network.
   Files are read as streams with fixed limits, so stop_times.txt never has to fit in memory.
   In a Web Worker it answers messages; the page stops the worker if a step takes too long. */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else {
    root.FeedReader = api; // Also used by ../update, which then answers the messages itself.
    let feed = null;
    root.onmessage = async ({ data }) => {
      const report = (text) => root.postMessage({ progress: text });
      try {
        let result;
        if (data.action === 'open') { feed = await api.open(data.file, data.name, report); result = feed.summary; } else result = await feed.line(data.routes, report);
        root.postMessage({ id: data.id, result });
      } catch (e) { root.postMessage({ id: data.id, error: e && e.shown ? e.message : 'The file could not be read. It may be damaged.' }); }
    };
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const MB = 1048576;
  const LIMIT = {
    file: 300 * MB, entries: 5000, directory: 2 * MB, stops: 300000, routes: 50000, kept: 1500000, patterns: 400, field: 20000, columns: 200,
    size: { 'stops.txt': 80 * MB, 'routes.txt': 40 * MB, 'trips.txt': 600 * MB, 'stop_times.txt': 3000 * MB },
  };
  const fail = (text) => { throw Object.assign(Error(text), { shown: true }); };
  const clean = (s) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim().slice(0, 300);

  /* ---------- CSV ---------- */
  // Quoted fields may contain commas, doubled quotes and line breaks. Rows arrive one at a time.
  // skip(first field) can drop a plain line before it is split. That keeps large files fast.
  const PLAIN = /^(?:"[^"]*"|[^",]*)(?:,(?:"[^"]*"|[^",]*))+\r?$/;
  function csv(name, onRow, skip) {
    let rest = '', row = [], field = '', quoted = false, after = false, first = true;
    const endField = () => { row.push(field); field = ''; after = false; if (row.length > LIMIT.columns) fail(name + ' has too many columns.'); };
    const endRow = () => { endField(); const r = row; row = []; if (r.length > 1 || r[0].trim()) onRow(r); };
    function slow(text) {
      for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (quoted) {
          if (c === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else { quoted = false; after = true; } } else field += c;
          if (field.length > LIMIT.field) fail(name + ' has a field that is too long. A closing quote may be missing.');
        } else if (c === '"' && !after && !field.trim()) { field = ''; quoted = true; } else if (c === ',') endField(); else if (c === '\n') endRow(); else if (c !== '\r' && !(after && c === ' ')) field += c;
      }
    }
    return {
      push(text) {
        if (first) { first = false; if (text.charCodeAt(0) === 0xfeff) text = text.slice(1); }
        text = rest + text; rest = '';
        // Work on whole lines. A quote at the very end may be half of a doubled quote.
        const cut = text.lastIndexOf('\n') + 1;
        if (!cut) { if (text.length > LIMIT.field * 4) fail(name + ' has a line that is too long.'); rest = text; return; }
        const lines = text.slice(0, cut); rest = text.slice(cut);
        for (const line of lines.slice(0, -1).split('\n')) {
          // Lines with a line break inside quotes, or anything unusual, go through the full parser.
          if (quoted) { slow(line + '\n'); continue; }
          if (!line.includes('"')) {
            if (skip && skip(line.slice(0, Math.max(0, line.indexOf(','))))) continue;
            const r = (line.endsWith('\r') ? line.slice(0, -1) : line).split(',');
            if (r.length > LIMIT.columns) fail(name + ' has too many columns.');
            if (r.length > 1 || r[0].trim()) onRow(r);
          } else if (!(skip && PLAIN.test(line) && skip(line[0] === '"' ? line.slice(1, line.indexOf('"', 1)) : line.slice(0, line.indexOf(','))))) slow(line + '\n');
        }
      },
      end() { if (rest) slow(rest); rest = ''; if (quoted) fail(name + ' ends inside a quoted field.'); if (field || row.length || after) endRow(); },
    };
  }
  // Calls onRow with the wanted columns only. Rows with a wrong number of fields are counted, not guessed.
  function table(name, need, want, onRow, wanted) {
    let at = null, width = 0, odd = 0;
    const reader = csv(name, (r) => {
      if (!at) {
        const head = r.map((h) => h.trim().toLowerCase()), gone = need.filter((c) => !head.includes(c));
        if (gone.length) fail(name + ' has no column ' + gone.join(', ') + '.');
        if (new Set(head.filter(Boolean)).size < head.filter(Boolean).length) fail(name + ' has the same column twice.');
        width = r.length;
        at = [...need, ...want].map((c) => head.indexOf(c));
        return;
      }
      if (r.length !== width) { odd++; return; }
      onRow(at.map((i) => (i < 0 ? '' : r[i])));
    }, wanted && ((first) => at !== null && at[0] === 0 && !wanted.has(first)));
    return { push: reader.push, end() { reader.end(); if (!at) fail(name + ' is empty.'); return odd; } };
  }

  /* ---------- ZIP ---------- */
  const crcTable = Array.from({ length: 256 }, (_, c) => { for (let i = 8; i--;) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; return c >>> 0; });
  const view = async (file, from, to) => new DataView(await file.slice(from, to).arrayBuffer());
  async function directory(file) {
    const from = Math.max(0, file.size - 65557), tail = await view(file, from, file.size);
    let end = tail.byteLength - 22;
    while (end >= 0 && tail.getUint32(end, true) !== 0x06054b50) end--;
    if (end < 0) fail('This is not a complete ZIP file.');
    const count = tail.getUint16(end + 10, true), size = tail.getUint32(end + 12, true), start = tail.getUint32(end + 16, true);
    if (count === 0xffff || size === 0xffffffff || start === 0xffffffff) fail('This ZIP uses the ZIP64 format, which is not supported.');
    if (count > LIMIT.entries || size > LIMIT.directory) fail('This ZIP contains too many files.');
    if (start + size > from + end) fail('This ZIP file is damaged.');
    const v = await view(file, start, start + size), bytes = new Uint8Array(v.buffer), text = new TextDecoder(), list = [];
    let p = 0;
    for (let i = 0; i < count; i++) {
      if (p + 46 > v.byteLength || v.getUint32(p, true) !== 0x02014b50) fail('This ZIP file is damaged.');
      const n = v.getUint16(p + 28, true);
      list.push({ name: text.decode(bytes.subarray(p + 46, p + 46 + n)), raw: bytes.slice(p + 46, p + 46 + n), made: v.getUint16(p + 4, true), time: v.getUint32(p + 12, true), external: v.getUint32(p + 38, true), flags: v.getUint16(p + 8, true), method: v.getUint16(p + 10, true), crc: v.getUint32(p + 16, true), packed: v.getUint32(p + 20, true), size: v.getUint32(p + 24, true), at: v.getUint32(p + 42, true) });
      p += 46 + n + v.getUint16(p + 30, true) + v.getUint16(p + 32, true);
    }
    return list;
  }
  // The compressed bytes of one entry.
  async function packed(file, entry, name = entry.name) {
    if (entry.flags & 1) fail('This ZIP is protected with a password.');
    if (entry.method !== 0 && entry.method !== 8) fail(name + ' uses a compression that is not supported.');
    if (entry.size > (LIMIT.size[name] || LIMIT.file) || entry.size === 0xffffffff) fail(name + ' is too large to read here.');
    const head = await view(file, entry.at, entry.at + 30);
    if (head.byteLength < 30 || head.getUint32(0, true) !== 0x04034b50) fail('This ZIP file is damaged.');
    const start = entry.at + 30 + head.getUint16(26, true) + head.getUint16(28, true);
    if (start + entry.packed > file.size) fail('This ZIP file is damaged.');
    return file.slice(start, start + entry.packed);
  }
  const unpack = (part, entry) => (entry.method === 8 ? part.stream().pipeThrough(new DecompressionStream('deflate-raw')) : part.stream());
  async function readEntry(file, entry, name, sink, report) {
    return pump(unpack(await packed(file, entry, name), entry), entry.size, entry.crc, name, sink, report);
  }
  // The same for rewriting: keeps a byte order mark, and waits after each piece until the text is written.
  async function readRaw(file, entry, name, sink, ready, report) {
    const out = await pump(unpack(await packed(file, entry, name), entry), entry.size, entry.crc, name, sink, report, ready);
    await ready();
    return out;
  }
  function crc(bytes, sum) {
    for (let i = 0; i < bytes.length; i++) sum = crcTable[(sum ^ bytes[i]) & 255] ^ (sum >>> 8);
    return sum;
  }
  async function pump(stream, size, want, name, sink, report, ready) {
    const reader = stream.getReader(), text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: Boolean(ready) });
    let sum = 0xffffffff, got = 0, told = 0;
    const decode = (bytes, more) => { try { return text.decode(bytes, { stream: more }); } catch { return fail(name + ' is not UTF-8 text. Export the feed again as UTF-8.'); } };
    for (;;) {
      let step;
      try { step = await reader.read(); } catch { fail(name + ' is damaged in this ZIP.'); }
      if (step.done) break;
      got += step.value.length;
      if (got > size) { await reader.cancel(); fail(name + ' is larger than the ZIP says.'); }
      if (want !== null) sum = crc(step.value, sum);
      sink.push(decode(step.value, true));
      if (ready) await ready();
      if (report && got - told > 8 * MB) { told = got; report('Reading ' + name + ' · ' + Math.round(100 * got / size) + '%'); }
    }
    if (got !== size || (want !== null && (~sum >>> 0) !== want)) fail(name + ' is damaged in this ZIP.');
    decode(new Uint8Array(), false);
    return sink.end();
  }

  /* ---------- feed ---------- */
  const number = (s, max) => { const t = s.trim(); return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(t) && Math.abs(+t) <= max ? t : ''; };
  const minute = (s) => { const m = /^\s*(\d{1,3}):([0-5]\d)(?::[0-5]\d)?\s*$/.exec(s); return m ? (m[1] * 60 + +m[2]) % 1440 : -1; };

  async function open(file, fileName, report = () => {}) {
    if (!file || !file.size) fail('The file is empty.');
    if (file.size > LIMIT.file) fail('Choose a GTFS file up to ' + LIMIT.file / MB + ' MiB.');
    const magic = file.size >= 4 ? (await view(file, 0, 4)).getUint32(0, true) : 0, zip = magic === 0x04034b50 || magic === 0x06054b50;
    if (!zip && !/\.(?:txt|csv)$/i.test(fileName)) fail('Choose a GTFS .zip file or its stops.txt.');
    const stops = [], routes = [], notes = [], index = new Map(), twice = new Set();
    let blank = 0;
    const stopTable = table('stops.txt', ['stop_id', 'stop_name'], ['stop_lat', 'stop_lon', 'platform_code', 'location_type', 'stop_code', 'parent_station'], ([id, name, lat, lon, platform, type, code, parent]) => {
      id = id.trim(); name = clean(name);
      if (!id || !name) { blank++; return; }
      if (index.has(id)) { twice.add(id); return; }
      if (stops.length >= LIMIT.stops) fail('stops.txt has more than ' + LIMIT.stops + ' stops.');
      lat = number(lat, 90); lon = number(lon, 180);
      if (!lat || !lon || (+lat === 0 && +lon === 0)) lat = lon = '';
      index.set(id, stops.length);
      stops.push({ id, name, lat, lon, platform: clean(platform), code: clean(code), parent: clean(parent), type: type.trim() || '0' });
    });
    let files = null, odd = 0;
    if (zip) {
      const list = (await directory(file)).filter((e) => !/(?:^|\/)(?:__MACOSX\/|\.)/.test(e.name));
      const found = list.filter((e) => /(?:^|\/)stops\.txt$/.test(e.name));
      if (!found.length) fail('This ZIP has no stops.txt, so it is not a GTFS feed.');
      if (found.length > 1) fail('This ZIP contains several feeds. Choose a ZIP with one feed.');
      const folder = found[0].name.slice(0, -9);
      files = {};
      for (const name of Object.keys(LIMIT.size)) {
        const same = list.filter((e) => e.name === folder + name);
        if (same.length > 1) fail('This ZIP contains ' + name + ' twice.');
        files[name] = same[0];
      }
      odd = await readEntry(file, files['stops.txt'], 'stops.txt', stopTable, report);
      if (files['routes.txt'] && files['trips.txt'] && files['stop_times.txt']) {
        const bad = await readEntry(file, files['routes.txt'], 'routes.txt', table('routes.txt', ['route_id'], ['route_short_name', 'route_long_name', 'route_type'], ([id, short, long, type]) => {
          if (!id.trim()) return;
          if (routes.length >= LIMIT.routes) fail('routes.txt has too many lines.');
          routes.push({ id: id.trim(), short: clean(short), long: clean(long), type: type.trim() });
        }), report);
        if (bad) notes.push(bad + ' rows in routes.txt have a wrong number of columns and were ignored.');
      } else notes.push('This feed has no complete routes, trips and stop times, so lines cannot be checked.');
    } else {
      if (file.size > LIMIT.size['stops.txt']) fail('stops.txt is too large to read here.');
      odd = await pump(file.stream(), file.size, null, 'stops.txt', stopTable, report);
    }
    if (odd) notes.push(odd + ' rows in stops.txt have a wrong number of columns and were ignored.');
    if (blank) notes.push(blank + ' rows in stops.txt have no ID or name and were ignored.');
    if (twice.size) notes.push('These stop IDs occur more than once and are not used: ' + [...twice].slice(0, 5).join(', ') + (twice.size > 5 ? '…' : '') + '.');
    for (const id of twice) stops[index.get(id)].type = 'duplicate';
    if (!stops.length) fail('stops.txt has no stops.');
    const summary = { stops, routes, notes, lines: routes.length > 0 };

    // Stop order and clock times of the chosen lines. Everything else in stop_times.txt is skipped while reading.
    async function line(chosen, tell = () => {}) {
      const wanted = new Set(chosen.map((i) => routes[i].id)), trips = new Map();
      let oddRows = 0, kept = 0, unknown = 0;
      oddRows += await readEntry(file, files['trips.txt'], 'trips.txt', table('trips.txt', ['route_id', 'trip_id'], [], ([route, trip]) => { if (wanted.has(route.trim())) trips.set(trip, []); }), tell);
      if (trips.size) {
        oddRows += await readEntry(file, files['stop_times.txt'], 'stop_times.txt', table('stop_times.txt', ['trip_id', 'stop_id', 'stop_sequence'], ['departure_time', 'arrival_time'], ([trip, stop, order, leave, arrive]) => {
          const t = trips.get(trip);
          if (!t) return;
          if (++kept > LIMIT.kept) fail('This line has too many stop times to read here.');
          const s = index.get(stop.trim());
          if (s === undefined || !/^\s*\d+\s*$/.test(order)) { unknown++; return; }
          const at = minute(leave);
          t.push([+order, s, at < 0 ? minute(arrive) : at]);
        }, trips), tell);
      }
      const patterns = new Map();
      for (const t of trips.values()) {
        if (t.length < 2) continue;
        t.sort((a, b) => a[0] - b[0]);
        const key = t.map((r) => r[1]).join();
        let p = patterns.get(key);
        if (!p) patterns.set(key, p = { stops: t.map((r) => r[1]), trips: 0, times: t.map(() => new Set()) });
        p.trips++;
        t.forEach((r, i) => { if (r[2] >= 0) p.times[i].add(r[2]); });
      }
      const all = [...patterns.values()].sort((a, b) => b.trips - a.trips), said = [];
      if (all.length > LIMIT.patterns) said.push('Only the ' + LIMIT.patterns + ' most common stop orders of this line were used.');
      if (oddRows) said.push(oddRows + ' rows with a wrong number of columns were ignored.');
      if (unknown) said.push(unknown + ' stop times refer to unknown stops and were ignored.');
      return { trips: trips.size, notes: said, patterns: all.slice(0, LIMIT.patterns).map((p) => ({ stops: p.stops, trips: p.trips, times: p.times.map((t) => [...t]) })) };
    }
    return { summary, line };
  }

  return Object.freeze({ open, csv, LIMIT, directory, readEntry, readRaw, packed, table, clean, fail, crc });
}));
