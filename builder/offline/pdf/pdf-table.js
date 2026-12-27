/* PdfTable: finds stop-by-trip timetables in positioned PDF text. No DOM, no network, no dependencies.
   Input is one page: {width, height, items: [{s, x, y, w, h, turned}]}, with y growing downwards at the text baseline.
   Nothing is dropped silently: text that is not understood is returned as a flag, a note or a page problem. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PdfTable = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const LIMIT = { items: 20000, trips: 128, rows: 400 };
  const TIME = /^(\d{1,2})[:.](\d{2})$/;
  const TIME_NOTE = /^([^\d\s]{0,3})\s*(\d{1,2}[:.]\d{2})\s*([^\d\s][^\d]{0,5})?$/;
  const MARK = /^(?:[|¦Il↓⇂\-–—−]|\.{2,3}|…)$/;
  const LETTERS = /\p{L}{3,}/u;

  function readTime(text) {
    const m = TIME_NOTE.exec(text.trim());
    if (!m) return null;
    const [, h, min] = TIME.exec(m[2]);
    if (+h > 29 || +min > 59) return null;
    return { value: h.padStart(2, '0') + ':' + min, note: (m[1] + (m[3] || '')).trim() };
  }
  const seconds = (v) => { const m = /^(\d{1,2}):(\d{2})$/.exec(v); return m ? m[1] * 3600 + m[2] * 60 : null; };
  const clock = (t) => String(Math.floor(t / 3600)).padStart(2, '0') + ':' + String(Math.floor(t / 60) % 60).padStart(2, '0');
  const median = (list) => { const a = [...list].sort((p, q) => p - q); return a.length ? a[a.length >> 1] : 0; };
  const clean = (s) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, '').replace(/\s+/g, ' ').trim();

  /* ---------- text pieces -> cells ---------- */
  function cells(items) {
    const pieces = [];
    for (const it of items) {
      if (it.turned || !it.s.trim()) continue;
      const words = [...it.s.matchAll(/\S+/g)];
      // One piece may hold several columns. Positions inside it are then estimated from character counts.
      const several = words.filter((w) => readTime(w[0])).length > 1 || (words.length > 2 && words.every((w) => readTime(w[0]) || MARK.test(w[0])));
      if (several) for (const w of words) pieces.push({ s: w[0], x: it.x + it.w * w.index / it.s.length, y: it.y, w: it.w * w[0].length / it.s.length, h: it.h, estimated: true });
      else {
        const lead = it.s.length - it.s.trimStart().length, body = it.s.trim();
        pieces.push({ s: body, x: it.x + it.w * lead / it.s.length, y: it.y, w: it.w * body.length / it.s.length, h: it.h });
      }
    }
    pieces.sort((a, b) => a.y - b.y || a.x - b.x);
    const lines = [];
    for (const p of pieces) {
      const line = lines[lines.length - 1];
      if (line && p.y - line.y <= 0.35 * Math.min(p.h, line.h)) line.parts.push(p);
      else lines.push({ y: p.y, h: p.h, parts: [p] });
    }
    const out = [];
    for (const line of lines) {
      line.parts.sort((a, b) => a.x - b.x);
      let last = null;
      for (const p of line.parts) {
        const gap = last ? p.x - (last.x + last.w) : Infinity, em = Math.min(p.h, last ? last.h : p.h);
        const apart = last && (readTime(last.s) || MARK.test(last.s)) && (readTime(p.s) || MARK.test(p.s));
        // Text drawn twice at one place (bold effect) counts once.
        if (last && p.s === last.s && Math.abs(p.x - last.x) < 0.15 * em) continue;
        if (last && !apart && gap < 0.6 * em && gap > -0.5 * em) {
          last.s += (gap > 0.12 * em ? ' ' : '') + p.s;
          last.w = p.x + p.w - last.x;
          last.parts.push({ s: p.s, x: p.x });
          last.estimated = last.estimated || p.estimated;
        } else { last = { ...p, parts: [{ s: p.s, x: p.x }] }; out.push(last); }
      }
    }
    for (const c of out) { c.s = clean(c.s); c.time = readTime(c.s); c.mark = !c.time && MARK.test(c.s); c.mid = c.x + c.w / 2; }
    return out.filter((c) => c.s);
  }

  /* ---------- page problems ---------- */
  function problem(page, list) {
    const text = page.items.map((i) => i.s).join('');
    if (!text.trim()) return { code: 'no-text', message: 'This page has no text, only pictures or drawings. It is probably a scan. Text in pictures cannot be read here.' };
    if (page.items.length > LIMIT.items) return { code: 'too-large', message: 'This page has too much text to read safely.' };
    const bad = (text.match(/[\ufffd\ue000-\uf8ff\u0000-\u0008]/g) || []).length;
    if (bad > 0.1 * text.replace(/\s/g, '').length) return { code: 'garbled', message: 'The text on this page is stored without readable characters, so times and names cannot be trusted.' };
    const times = list.filter((c) => c.time).length;
    if (times < 4) {
      const lines = new Map();
      for (const c of list) for (const n of c.s.match(/(?<!\S)\d{2}(?!\S)/g) || []) lines.set(Math.round(c.y), (lines.get(Math.round(c.y)) || 0) + (n ? 1 : 0));
      if ([...lines.values()].filter((n) => n >= 3).length >= 3) return { code: 'minutes', message: 'This page lists minutes under each hour, not full times for each trip. This layout is not supported.' };
      if (list.filter((c) => c.s.match(/^([01]\d|2[0-3])[0-5]\d$/)).length > 11) return { code: 'four-digit', message: 'Times on this page have no colon or dot (for example 0730). This layout is not supported.' };
      return { code: 'no-table', message: 'No timetable with stops in rows and trips in columns was found on this page.' };
    }
    return null;
  }

  /* ---------- rows and tables ---------- */
  function findTables(page) {
    const all = cells(page.items);
    const stop = problem(page, all);
    if (stop) return { tables: [], problem: stop, cells: all, text: [], turned: 0 };
    const tables = [];
    for (const part of sideBySide(all)) for (const group of stacked(part)) {
      const t = buildTable(group, part, page);
      if (t) tables.push(t);
    }
    // Everything outside the tables stays visible to the reader: legends, footnotes, validity dates.
    const taken = new Set(tables.flatMap((t) => [...t.used])), text = [];
    for (const t of tables) delete t.used;
    for (const c of all) if (!taken.has(c)) { const l = text[text.length - 1]; if (l && Math.abs(l.y - c.y) <= 0.35 * c.h) l.s += '   ' + c.s; else text.push({ y: c.y, s: c.s }); }
    const turned = page.items.filter((i) => i.turned && i.s.trim()).length;
    tables.sort((a, b) => a.box.y0 - b.box.y0 || a.box.x0 - b.box.x0);
    return { tables, problem: tables.length ? null : { code: 'no-table', message: 'This page has times, but no table with stop names on the left and one column for each trip.' }, cells: all, text: text.map((l) => l.s), turned };
  }

  function rowsOf(list) {
    const rows = [];
    for (const c of list.filter((e) => e.time).sort((a, b) => a.y - b.y)) {
      const r = rows[rows.length - 1];
      if (r && c.y - r.y <= 0.45 * Math.min(c.h, r.h)) { r.times.push(c); r.y = (r.y * (r.times.length - 1) + c.y) / r.times.length; } else rows.push({ y: c.y, h: c.h, times: [c] });
    }
    return rows;
  }

  // Two tables next to each other: most rows have a second stop name to the right of some times and left of others.
  function sideBySide(list) {
    const rows = rowsOf(list), cuts = [];
    for (const r of rows) {
      const min = Math.min(...r.times.map((c) => c.x)), max = Math.max(...r.times.map((c) => c.x));
      const names = list.filter((c) => !c.time && LETTERS.test(c.s) && c.x > min && c.x < max && Math.abs(c.y - r.y) <= 0.8 * r.h);
      if (names.length) cuts.push(names.sort((a, b) => a.x - b.x)[0].x);
    }
    if (cuts.length < 3 || cuts.length < 0.5 * rows.length) return [list];
    const cut = median(cuts) - 1;
    if (cuts.filter((x) => Math.abs(x - cut) < 12).length < 0.8 * cuts.length) return [list];
    return [list.filter((c) => c.x < cut), ...sideBySide(list.filter((c) => c.x >= cut))];
  }

  function stacked(list) {
    const rows = rowsOf(list);
    if (rows.length < 2) return [];
    const gaps = rows.slice(1).map((r, i) => r.y - rows[i].y), groups = [[rows[0]]];
    const usual = median(gaps);
    rows.slice(1).forEach((r, i) => {
      const above = rows[i];
      // Rows without times (for example "passes without stopping") may sit between two rows with times.
      const between = list.filter((c) => c.mark && c.y > above.y + 0.5 * r.h && c.y < r.y - 0.5 * r.h);
      const steps = new Set(between.map((c) => Math.round((c.y - above.y) / Math.max(1, usual)))).size;
      const names = list.filter((c) => LETTERS.test(c.s) && !c.time && c.x + c.w < Math.min(...r.times.map((e) => e.x)) && c.y > above.y + 0.6 * usual && c.y < r.y - 0.6 * usual);
      const single = names.length && names.every((n) => !list.some((c) => c !== n && Math.abs(c.y - n.y) < 0.4 * n.h && c.x > n.x && LETTERS.test(c.s)));
      const allowed = usual * (1.7 + steps + (single && gaps[i] < 2.6 * usual ? 1 : 0));
      if (gaps[i] > allowed) groups.push([]);
      groups[groups.length - 1].push(r);
    });
    return groups.filter((g) => g.length >= 2);
  }

  function columnsOf(rows) {
    const near = [];
    for (const r of rows) { const m = r.times.map((c) => c.mid).sort((a, b) => a - b); for (let i = 1; i < m.length; i++) near.push(m[i] - m[i - 1]); }
    const step = near.length ? median(near) : Infinity, tight = near.length ? Math.min(...near) : Infinity;
    const tol = Math.min(step * 0.4, Math.max(tight * 0.5, step * 0.12), 14);
    const mids = rows.flatMap((r) => r.times.map((c) => c.mid)).sort((a, b) => a - b), groups = [];
    for (const m of mids) { const g = groups[groups.length - 1]; if (g && m - g[g.length - 1] <= tol && m - g[0] <= 2 * tol) g.push(m); else groups.push([m]); }
    return { step, tol, columns: groups.map((g) => ({ mid: g.reduce((a, b) => a + b, 0) / g.length, count: g.length })) };
  }

  function buildTable(rows, list, page) {
    const { columns, step, tol } = columnsOf(rows);
    if (columns.length > LIMIT.trips || rows.length > LIMIT.rows) return null;
    const first = Math.min(...rows.flatMap((r) => r.times.map((c) => c.x)));
    const last = Math.max(...rows.flatMap((r) => r.times.map((c) => c.x + c.w)));
    const half = Number.isFinite(step) ? step / 2 : 20;
    const pitch = median(rows.slice(1).map((r, i) => r.y - rows[i].y)) || rows[0].h * 1.5;
    const inColumns = (c) => c.mid > first - Math.min(half, 12) && c.mid < last + Math.min(half, 12);
    const marks = list.filter((c) => c.mark && inColumns(c));
    const body = rows.map((r) => ({ y: r.y, h: r.h, cells: [...r.times] }));
    const top = rows[0].y, bottom = rows[rows.length - 1].y;
    const nearest = (y) => body.reduce((best, r) => (Math.abs(r.y - y) < Math.abs(best.y - y) ? r : best));
    // Marks join their row. A line of marks alone is a row of its own.
    for (const c of marks.sort((a, b) => a.y - b.y)) {
      if (c.y < top - 1.6 * pitch || c.y > bottom + 1.6 * pitch) continue;
      const r = nearest(c.y);
      if (Math.abs(r.y - c.y) <= 0.7 * r.h) r.cells.push(c);
      else if (list.some((n) => LETTERS.test(n.s) && n.x + n.w < first && Math.abs(n.y - c.y) <= 0.7 * c.h)) body.push({ y: c.y, h: c.h, cells: [c] });
    }
    body.sort((a, b) => a.y - b.y);
    const y0 = body[0].y, y1 = body[body.length - 1].y;

    // Stop names: text left of the first column. Names a little above or below their times still join them.
    const left = list.filter((c) => !c.time && c.x < first - 1 && c.mid < first && c.y > y0 - 0.9 * rows[0].h && c.y < y1 + 0.9 * rows[0].h);
    const used = new Set(body.flatMap((r) => r.cells)), stray = [];
    for (const c of left) {
      if (used.has(c)) continue;
      const r = nearest(c.y);
      used.add(c);
      if (Math.abs(r.y - c.y) <= Math.min(0.9 * r.h, 0.62 * pitch)) (r.names ||= []).push(c);
      else stray.push(c);
    }
    for (const c of stray.sort((a, b) => a.y - b.y)) {
      const r = body.find((e) => !e.cells.length && Math.abs(e.y - c.y) <= 0.5 * c.h);
      if (r) r.names.push(c); else { body.push({ y: c.y, h: c.h, cells: [], names: [c] }); body.sort((a, b) => a.y - b.y); }
    }
    const named = body.filter((r) => r.names);
    if (named.length < 2 || named.length < 0.4 * body.length) return null;
    const edge = median(named.map((r) => Math.min(...r.names.filter((c) => LETTERS.test(c.s)).map((c) => c.x), Infinity)).filter(Number.isFinite));

    const notes = [], flags = [];
    const table = { rows: [], notes, flags, headers: [], above: [], beside: [], columns: columns.length, box: { x0: Math.min(edge, first), x1: last, y0, y1 } };
    body.forEach((r, i) => {
      const names = (r.names || []).sort((a, b) => a.y - b.y > 0.5 * r.h ? 1 : b.y - a.y > 0.5 * r.h ? -1 : a.x - b.x);
      // A symbol outside the left edge of the names is not part of the name.
      const signs = names.filter((c) => c.s.length <= 2 && c.x + c.w <= edge + 1);
      for (const c of names) {
        const [a, b] = c.parts;
        if (b && a.s.length <= 2 && a.x < edge - 1.5 && Math.abs(b.x - edge) <= 1.5) { signs.push({ s: a.s }); c.s = clean(c.s.slice(a.s.length)); }
      }
      let name = clean(names.filter((c) => !signs.includes(c)).map((c) => c.s).join(' '));
      for (const c of signs) notes.push({ row: i, text: c.s, about: 'symbol left of the stop name' });
      const out = { name, cells: columns.map(() => ({ value: '', source: '' })) };
      for (const c of r.cells.sort((a, b) => a.x - b.x)) {
        const by = columns.map((k, n) => [Math.abs(k.mid - c.mid), n]).sort((a, b) => a[0] - b[0]);
        const [away, n] = by[0], cell = out.cells[n];
        if (cell.source) { cell.source += ' ' + c.s; cell.value = ''; cell.flag = 'two'; flags.push({ kind: 'two', row: i, col: n, text: cell.source }); continue; }
        cell.source = c.s;
        if (c.time) {
          cell.value = c.time.value;
          if (c.time.note) { cell.note = c.time.note; notes.push({ row: i, col: n, text: c.time.note, about: c.time.value }); }
        } else cell.mark = true;
        if (away > tol * 1.5 || (c.mark && away > half)) cell.flag = 'position';
        if (c.estimated) cell.flag = 'position';
        if (cell.flag) flags.push({ kind: cell.flag, row: i, col: n, text: c.s });
      }
      table.rows.push(out);
    });
    // A column much closer to its neighbour than the others may be a shifted time, not a trip.
    columns.forEach((k, n) => {
      const next = [columns[n - 1], columns[n + 1]].filter(Boolean).sort((a, b) => Math.abs(a.mid - k.mid) - Math.abs(b.mid - k.mid))[0];
      if (next && Math.abs(next.mid - k.mid) < 0.7 * step && k.count < next.count) flags.push({ kind: 'column', col: n, text: table.rows.map((r) => r.cells[n].source).filter(Boolean).join(', ') });
    });
    // Text inside the grid that is neither a time nor a known sign.
    for (const c of list) {
      if (used.has(c) || c.mark || c.time || c.y < y0 - 0.5 * rows[0].h || c.y > y1 + 0.5 * rows[0].h) continue;
      const r = nearest(c.y), i = body.indexOf(r);
      if (!inColumns(c)) { if (c.x > last) table.beside.push(c.s); continue; }
      const n = columns.map((k, m) => [Math.abs(k.mid - c.mid), m]).sort((a, b) => a[0] - b[0])[0][1], cell = table.rows[i].cells[n];
      used.add(c);
      if (Math.abs(r.y - c.y) <= 0.7 * r.h && !cell.source) { cell.source = c.s; cell.flag = 'unread'; }
      flags.push({ kind: 'unread', row: i, col: n, text: c.s });
    }
    table.used = used;
    heading(table, columns, list, { y0, first, last, half, pitch, h: rows[0].h });
    return table;
  }

  // Lines above the table: values lined up with the trip columns are column labels, the rest is a title.
  function heading(table, columns, list, at) {
    const above = list.filter((c) => c.y < at.y0 - 0.5 * at.h && c.y > at.y0 - Math.max(9 * at.pitch, 110)).sort((a, b) => b.y - a.y);
    const lines = [];
    for (const c of above) { const l = lines[lines.length - 1]; if (l && Math.abs(l.y - c.y) <= 0.5 * c.h) l.list.push(c); else lines.push({ y: c.y, list: [c] }); }
    for (const l of lines) {
      if (l.list.filter((c) => c.time).length > 1) break; // The table above this one.
      const labels = columns.map(() => ''); let label = '', rest = [], hits = 0;
      for (const c of l.list.sort((a, b) => a.x - b.x)) {
        const n = columns.map((k, m) => [Math.abs(k.mid - c.mid), m]).sort((a, b) => a[0] - b[0])[0];
        if (n[0] <= at.half * 0.8 && c.w <= Math.max(at.half * 2.2, 14) && !labels[n[1]]) { labels[n[1]] = c.s; hits++; } else if (c.x < at.first && c.mid < at.first) label += (label ? ' ' : '') + c.s; else rest.push(c.s);
      }
      if (hits && (hits > rest.length || label) && table.headers.length < 6) { table.headers.unshift({ label, labels }); if (rest.length) table.above.unshift(rest); } else table.above.unshift(l.list.map((c) => c.s));
    }
  }

  /* ---------- suggestions, always shown for confirmation ---------- */
  const DAY = { ma: 0, m: 0, maanantai: 0, mon: 0, monday: 0, pn: 0, mo: 0, ti: 1, tiistai: 1, tue: 1, tuesday: 1, wt: 1, di: 1, ke: 2, k: 2, keskiviikko: 2, wed: 2, wednesday: 2, 'śr': 2, mi: 2, to: 3, torstai: 3, thu: 3, thursday: 3, czw: 3, do: 3, pe: 4, p: 4, perjantai: 4, fri: 4, friday: 4, pt: 4, fr: 4, la: 5, l: 5, lauantai: 5, sat: 5, saturday: 5, sob: 5, sa: 5, su: 6, s: 6, ss: 6, sunnuntai: 6, sun: 6, sunday: 6, nd: 6, so: 6 };
  const dayOf = (w) => { const k = w.toLowerCase().replace(/\.$/, ''); return [k, ...['sin', 'isin', 'na', 's'].filter((e) => k.endsWith(e)).map((e) => k.slice(0, -e.length))].map((e) => (Object.hasOwn(DAY, e) ? DAY[e] : undefined)).find((d) => d !== undefined); };
  function readDays(text) {
    const t = clean(text).split(/\s*\/\s*/)[0].replace(/[+*¹²³()\d]+$/, '').trim();
    if (/^(?:päivittäin|joka päivä|daily|codziennie)$/i.test(t)) return [1, 1, 1, 1, 1, 1, 1];
    if (!t || t.length > 40) return null;
    const days = [0, 0, 0, 0, 0, 0, 0];
    for (const part of t.split(/\s*(?:,|\bja\b|&|\band\b)\s*/)) {
      const ends = part.split(/\s*[-–—]\s*/).map(dayOf);
      if (!part || ends.length > 2 || ends.some((d) => d === undefined)) return null;
      const [a, b = a] = ends;
      for (let d = a; ; d = (d + 1) % 7) { days[d] = 1; if (d === b) break; }
    }
    return days;
  }
  function readDates(text) {
    const m = /(\d{1,2})\.(\d{1,2})\.(\d{4})?\s*[-–—]\s*(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(clean(text));
    if (!m) return null;
    const make = (d, mo, y) => { const x = new Date(Date.UTC(y, mo - 1, d)); return x.getUTCDate() === +d && x.getUTCMonth() === mo - 1 ? x.toISOString().slice(0, 10).replaceAll('-', '') : null; };
    const startYear = m[3] || (+m[2] > +m[5] || (+m[2] === +m[5] && +m[1] > +m[4]) ? m[6] - 1 : m[6]);
    const start = make(m[1], m[2], startYear), end = make(m[4], m[5], m[6]);
    return start && end && start <= end ? { start, end } : null;
  }

  /* ---------- checks on the reviewed grid ---------- */
  // A drop from evening to early morning is probably midnight. Any other drop is an error in the source or the reading.
  function drops(grid) {
    const out = [], width = grid.length ? grid[0].cells.length : 0;
    for (let c = 0; c < width; c++) {
      let prev = null, day = 0;
      grid.forEach((r, i) => {
        const t = seconds(r.cells[c].value);
        if (t === null) return;
        if (prev !== null && t + day < prev.t) {
          const midnight = prev.t % 86400 >= 18 * 3600 && t < 6 * 3600 && prev.t - t - day > 12 * 3600;
          out.push({ col: c, row: i, from: prev.v, to: r.cells[c].value, midnight });
          if (midnight) day += 86400;
        }
        prev = { t: t + day, v: r.cells[c].value };
      });
    }
    return out;
  }
  function pastMidnight(grid, drop) {
    for (let i = drop.row; i < grid.length; i++) { const t = seconds(grid[i].cells[drop.col].value); if (t !== null && t < 86400) grid[i].cells[drop.col].value = clock(t + 86400); }
  }
  // Same stops in the same order: more trips. Otherwise: more rows, where the other table's trips do not stop.
  function join(a, b) {
    const same = a.rows.length === b.rows.length && a.rows.every((r, i) => r.name && r.name === b.rows[i].name);
    const wide = a.columns, blank = (n) => Array.from({ length: n }, () => ({ value: '-', source: '', joined: true }));
    if (wide + b.columns > LIMIT.trips) return null;
    const rows = same ? a.rows.map((r, i) => ({ name: r.name, cells: [...r.cells, ...b.rows[i].cells] })) : [...a.rows.map((r) => ({ name: r.name, cells: [...r.cells, ...blank(b.columns)] })), ...b.rows.map((r) => ({ name: r.name, cells: [...blank(wide), ...r.cells] }))];
    const down = same ? 0 : a.rows.length, move = (list) => list.map((f) => ({ ...f, row: f.row === undefined ? undefined : f.row + down, col: f.col === undefined ? undefined : f.col + wide }));
    return { same, rows, columns: wide + b.columns, notes: [...a.notes, ...move(b.notes)], flags: [...a.flags, ...move(b.flags)] };
  }

  return Object.freeze({ findTables, cells, readTime, readDays, readDates, seconds, clock, drops, pastMidnight, join, LIMIT });
}));
