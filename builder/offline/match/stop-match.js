/* StopMatch: compares the stops of a timetable with the stops of a GTFS feed. No DOM, no network.
   A match is "sure" only if the full name is equal AND it is the only such stop on the timetable's own line, in the
   timetable's own stop order, AND the times do not speak against it. Everything else is offered as a choice.
   A name that is equal to a stop the line does not use is a conflict, never a match. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.StopMatch = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const NEAR_M = 100, MAX_OPTIONS = 8;

  /* ---------- names ---------- */
  // Upper and lower case, spaces and footnote signs do not matter. Letters such as ä, ö and å do.
  const nameKey = (s) => s.normalize('NFC').toLowerCase().replace(/[*¹²³†‡#+]+(?=\s|$)/g, '').replace(/\s+/g, ' ').trim();
  // Without a platform at the end: "Pyynikintori C", "Linja-autoasema D", "Kuopio, laituri 12".
  const baseKey = (s) => nameKey(s).replace(/(?:,?\s+(?:laituri|lait\.|platform|pysäkki|stand|st\.))?,?\s+(?:[a-zåäö]|\d{1,3}[a-zåäö]?)$/u, '');
  const foldKey = (s) => nameKey(s).normalize('NFD').replace(/\p{M}/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  const isTemp = (id) => /^TMP\d+$/.test(id);

  function distance(a, b) {
    const r = Math.PI / 180, x = (b.lon - a.lon) * r * Math.cos((+a.lat + +b.lat) / 2 * r), y = (b.lat - a.lat) * r;
    return Math.round(6371000 * Math.hypot(x, y));
  }
  const placed = (e) => e.lat !== '' && e.lon !== '' && Number.isFinite(+e.lat) && Number.isFinite(+e.lon);

  /* ---------- feed index ---------- */
  function indexFeed(stops) {
    const byName = new Map(), byBase = new Map(), byFold = new Map(), byId = new Map();
    const add = (map, key, i) => { if (!key) return; const l = map.get(key); if (!l) map.set(key, [i]); else if (!l.includes(i)) l.push(i); };
    stops.forEach((s, i) => {
      if (s.type !== '0') return; // Stations, entrances and repeated IDs cannot be used by a trip.
      byId.set(s.id, i);
      const names = s.platform ? [s.name, s.name + ' ' + s.platform] : [s.name];
      for (const n of names) { add(byName, nameKey(n), i); add(byBase, baseKey(n), i); add(byFold, foldKey(n), i); }
    });
    return { stops, byName, byBase, byFold, byId };
  }

  /* ---------- the timetable's order on one line ---------- */
  // Longest common order of rows and stops. Returns, for each row, all stops it can have in a best arrangement.
  function arrange(rows, stops, equal) {
    const n = rows.length, m = stops.length;
    const grid = () => Array.from({ length: n + 1 }, () => new Uint16Array(m + 1)), before = grid(), after = grid();
    for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) before[i][j] = Math.max(before[i - 1][j], before[i][j - 1], equal(rows[i - 1], stops[j - 1]) ? before[i - 1][j - 1] + 1 : 0);
    for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) after[i][j] = Math.max(after[i + 1][j], after[i][j + 1], equal(rows[i], stops[j]) ? after[i + 1][j + 1] + 1 : 0);
    const score = before[n][m];
    const places = rows.map((r, i) => { const l = []; for (let j = 0; j < m; j++) if (equal(r, stops[j]) && before[i][j] + 1 + after[i + 1][j + 1] === score) l.push(j); return l; });
    return { score, places };
  }

  /* entries: [{name, id, lat, lon, group}], where entries of one group may share a stop   rows: [{entry, cells: [minute or null]}]   trips: [line number for each column]
     lines: [{label, patterns: [{stops, trips, times}]} or null]   index: indexFeed(...) */
  function match({ entries, rows, trips, lines, index }) {
    const { stops, byName, byBase, byFold, byId } = index;
    const known = entries.map((e) => (e.id && !isTemp(e.id) && byId.has(e.id) ? byId.get(e.id) : -1));
    const exact = entries.map((e) => byName.get(nameKey(e.name)) || []);
    const equal = (row, s) => { const e = rows[row].entry; return known[e] >= 0 ? known[e] === s : exact[e].includes(s); };
    // Same place without its platform, or the last part of "Idänpää, Patterihaka E". Helps to find the order, never a match.
    const loose = entries.map((e, i) => new Set([...exact[i], ...(byBase.get(baseKey(e.name)) || []), ...(byName.get(nameKey(e.name.split(',').pop())) || [])]));
    const alike = (row, s) => { const e = rows[row].entry; return known[e] >= 0 ? known[e] === s : loose[e].has(s); };
    const seen = rows.map(() => ({ found: new Set(), open: false, near: new Map(), checked: false, loose: false }));
    const elsewhere = new Map(); // stop -> labels of checked lines that use it in any order
    const lineStops = new Map(); // stop -> {labels, minutes} on the stop orders that fit this timetable

    const groups = new Map();
    trips.forEach((line, c) => {
      const served = rows.map((r, i) => i).filter((i) => rows[i].entry !== null && rows[i].cells[c] !== null);
      const key = line + ':' + served.join();
      if (served.length > 1) groups.set(key, { line: lines[line], served });
    });
    for (const { line, served } of groups.values()) {
      if (!line || !line.patterns.length) continue;
      const all = new Set(line.patterns.flatMap((p) => p.stops));
      const fit = (same) => {
        const fits = line.patterns.map((p) => ({ p, ...arrange(served, p.stops, same) })), best = Math.max(...fits.map((f) => f.score));
        const could = served.filter((r) => [...all].some((s) => same(r, s))).length;
        return best < 2 || best < could / 2 ? null : { fits, best };
      };
      const strict = fit(equal), { fits, best } = strict || fit(alike) || {};
      if (!fits) continue; // Too little in common to say anything about this line.
      for (const s of all) elsewhere.set(s, (elsewhere.get(s) || new Set()).add(line.label));
      for (const { p, score, places } of fits) {
        if (score !== best) continue;
        p.stops.forEach((s, j) => {
          if (!lineStops.has(s)) lineStops.set(s, { labels: new Set(), minutes: new Set() });
          const l = lineStops.get(s);
          l.labels.add(line.label);
          for (const t of p.times[j]) l.minutes.add(t);
        });
        served.forEach((r, i) => {
          seen[r].checked = true;
          if (!strict) seen[r].loose = true;
          for (const j of places[i]) seen[r].found.add(p.stops[j]);
          if (places[i].length) return;
          seen[r].open = true;
          // Stops of the line between the nearest matched rows.
          let from = -1, to = p.stops.length, a = null, b = null;
          for (let k = i - 1; k >= 0; k--) if (places[k].length) { from = Math.min(...places[k]); a = served[k]; break; }
          for (let k = i + 1; k < served.length; k++) if (places[k].length) { to = Math.max(...places[k]); b = served[k]; break; }
          for (let j = from + 1; j < to; j++) if (!seen[r].near.has(p.stops[j])) seen[r].near.set(p.stops[j], [a, b]);
        });
      }
    }

    const agree = (rowList, s) => {
      const l = lineStops.get(s);
      if (!l || !l.minutes.size) return null;
      const cells = rowList.flatMap((r) => rows[r].cells).filter((t) => t !== null);
      return { ok: cells.filter((t) => l.minutes.has(((t % 1440) + 1440) % 1440)).length, of: cells.length };
    };
    const label = (s) => [...lineStops.get(s).labels].join(', ');
    const away = (s) => (elsewhere.has(s) ? 'Line ' + [...elsewhere.get(s)].join(', ') + ' uses it only in another direction or variant' : 'The line does not use it in this feed');
    const nameOf = (r) => entries[rows[r].entry].name;

    const result = entries.map((entry, e) => {
      const mine = rows.map((r, i) => i).filter((i) => rows[i].entry === e), checked = mine.some((r) => seen[r].checked);
      const options = new Map(), offer = (s, why) => { if (stops[s].type !== '0') return; if (!options.has(s)) options.set(s, { stop: s, why: [] }); if (why && !options.get(s).why.includes(why)) options.get(s).why.push(why); };
      const found = new Set(mine.flatMap((r) => [...seen[r].found])), temp = !entry.id || isTemp(entry.id), notes = [];

      if (known[e] >= 0) {
        const s = known[e], stop = stops[s], sameName = exact[e].includes(s);
        offer(s, 'Same stop ID');
        if (!sameName) notes.push('The feed calls this ID “' + stop.name + '”.');
        if (checked && !lineStops.has(s)) notes.push(away(s) + '.');
        if (!stop.lat) notes.push('The feed has no position for it.');
        const far = placed(entry) && stop.lat ? distance(entry, stop) : 0;
        if (far > NEAR_M) notes.push('The position in the feed is ' + far + ' m away.');
        if (placed(entry) && !notes.length) return { status: 'same', pick: null, options: [...options.values()], notes };
        if (!notes.length) return { status: 'sure', pick: { stop: s }, options: [...options.values()], notes };
      }
      for (const s of exact[e]) offer(s, 'Same name');
      for (const s of found) offer(s, 'On line ' + label(s) + ' in this order');
      if (checked) {
        for (const s of byBase.get(baseKey(entry.name)) || []) if (lineStops.has(s) && !found.has(s)) offer(s, 'Same place, and line ' + label(s) + ' stops here');
        for (const r of mine) {
          for (const [s, [a, b]] of seen[r].near) {
            const t = agree(mine, s);
            if (options.has(s) || (t && t.of && t.ok / t.of >= 0.5)) offer(s, 'Line ' + label(s) + ' stops here ' + (a !== null && b !== null ? 'between ' + nameOf(a) + ' and ' + nameOf(b) : a !== null ? 'after ' + nameOf(a) : 'before ' + nameOf(b)));
          }
        }
      }
      for (const s of (byFold.get(foldKey(entry.name)) || []).slice(0, MAX_OPTIONS)) offer(s, exact[e].includes(s) ? null : 'Name differs only in accents or punctuation');
      if (options.size < 4) for (const s of (byBase.get(baseKey(entry.name)) || []).slice(0, MAX_OPTIONS)) offer(s, exact[e].includes(s) || options.has(s) ? null : 'Same place, other platform');
      for (const o of options.values()) {
        o.times = agree(mine, o.stop);
        o.offLine = checked && !lineStops.has(o.stop);
        if (o.offLine) o.why.push(away(o.stop));
        if (!stops[o.stop].lat) o.why.push('No position in the feed');
        if (placed(entry) && stops[o.stop].lat) o.why.push(distance(entry, stops[o.stop]) + ' m from the current position');
      }
      const list = [...options.values()].sort((a, b) => a.offLine - b.offLine || (b.times ? b.times.ok / (b.times.of || 1) : 0) - (a.times ? a.times.ok / (a.times.of || 1) : 0) || (exact[e].includes(b.stop) - exact[e].includes(a.stop))).slice(0, MAX_OPTIONS);
      const out = { status: list.length ? 'check' : 'none', pick: null, options: list, notes };
      if (known[e] >= 0) return out;
      if (!temp) notes.push('The timetable has another ID, ' + entry.id + ', which this feed does not contain.');

      if (!checked) {
        // A platform can be wrong even if its name is equal, so only places with a single stop can be chosen together.
        if (exact[e].length === 1) { out.nameOnly = temp && byBase.get(baseKey(stops[exact[e][0]].name)).length === 1 && baseKey(entry.name) === nameKey(entry.name) && stops[exact[e][0]].lat !== '' && !(placed(entry) && distance(entry, stops[exact[e][0]]) > NEAR_M); notes.push('Only one stop has this name, but the line was not checked.'); } else if (exact[e].length > 1) notes.push(exact[e].length + ' stops have this name.'); else notes.push(list.length ? 'No stop has exactly this name.' : 'No stop has a similar name.');
        return out;
      }
      if (!found.size) {
        notes.push(exact[e].length ? 'A stop with this name exists, but the line does not use it in this feed. The timetable or the feed may be out of date.' : list.length ? 'No stop has exactly this name.' : 'No stop has a similar name.');
        return out;
      }
      const one = mine.filter((r) => seen[r].checked || rows[r].cells.some((t) => t !== null));
      const clear = one.every((r) => seen[r].found.size === 1 && !seen[r].open);
      if (!exact[e].length) notes.push('No stop has exactly this name.');
      if (!clear) { notes.push(found.size > 1 ? 'Several stops fit the line.' : 'The line and stop order could be checked only for some of the rows.'); return out; }
      const parts = new Map();
      for (const r of one) { const s = [...seen[r].found][0]; parts.set(s, [...(parts.get(s) || []), r]); }
      let sure = temp;
      for (const [s, rs] of parts) {
        const t = agree(rs, s);
        if (!exact[e].includes(s) || rs.some((r) => seen[r].loose)) sure = false;
        if (!stops[s].lat) { sure = false; notes.push('The feed has no position for ' + stops[s].id + '.'); }
        if (placed(entry) && stops[s].lat && distance(entry, stops[s]) > NEAR_M) { sure = false; notes.push('The position in the feed is ' + distance(entry, stops[s]) + ' m away.'); }
        if (t && t.of > 1 && t.ok / t.of < 0.5) { sure = false; notes.push('Only ' + t.ok + ' of ' + t.of + ' times agree with the feed.'); }
        for (const o of lineStops.keys()) if (o !== s && !parts.has(o) && baseKey(stops[o].name) === baseKey(stops[s].name)) { const u = agree(rs, o); if (t && u && u.ok > t.ok) { sure = false; notes.push('The times fit ' + stops[o].id + ' ' + stops[o].name + ' better.'); } }
      }
      const pick = parts.size === 1 ? { stop: [...parts.keys()][0] } : { split: [...parts].map(([stop, rs]) => ({ stop, rows: rs })) };
      if (pick.split) notes.push('This name stands for ' + parts.size + ' stops, one for each direction or visit.');
      out.offer = pick;
      if (temp && !sure && exact[e].length && one.some((r) => seen[r].loose)) notes.push('In one direction the order was found with similar names only, so please confirm.');
      if (sure) { out.status = 'sure'; out.pick = pick; }
      return out;
    });

    // One feed stop cannot be the answer for two different stops of the timetable.
    const users = new Map(), claim = (s, e) => users.set(s, [...(users.get(s) || []), e]);
    result.forEach((r, e) => { if (known[e] >= 0) claim(known[e], e); else if (r.pick) for (const s of picked(r.pick)) claim(s, e); });
    const groupOf = (e) => entries[e].group ?? 'entry ' + e;
    for (const [s, list] of users) if (new Set(list.map(groupOf)).size > 1) for (const e of list) if (result[e].status === 'sure' && known[e] < 0) { result[e].status = 'check'; result[e].pick = null; result[e].notes.push('Stop ' + stops[s].id + ' also fits ' + list.filter((x) => x !== e).map((x) => '“' + entries[x].name + '”').join(' and ') + '.'); }
    return result;
  }
  const picked = (pick) => (pick.split ? pick.split.map((p) => p.stop) : [pick.stop]);

  // Feed lines that are the same as a timetable line: by number and ID, then by number, then by ID.
  function findLines(line, routes) {
    const same = (a, b) => a.trim() !== '' && nameKey(a) === nameKey(b), all = routes.map((r, i) => i);
    for (const test of [(r) => same(line.short, r.short) && line.id.trim() === r.id, (r) => same(line.short, r.short), (r) => line.id.trim() !== '' && line.id.trim() === r.id]) { const l = all.filter((i) => test(routes[i])); if (l.length) return l; }
    return [];
  }
  function search(index, text, max = 8) {
    const words = foldKey(text).split(' ').filter(Boolean), out = [];
    if (index.byId.has(text.trim())) out.push(index.byId.get(text.trim()));
    if (words.length && words.join('').length > 1) for (let i = 0; i < index.stops.length && out.length < max; i++) { const s = index.stops[i]; if (s.type === '0' && !out.includes(i)) { const k = foldKey(s.name + ' ' + s.platform + ' ' + s.id); if (words.every((w) => k.includes(w))) out.push(i); } }
    return out;
  }

  return Object.freeze({ indexFeed, match, findLines, search, picked, nameKey, baseKey, foldKey, isTemp, distance });
}));
