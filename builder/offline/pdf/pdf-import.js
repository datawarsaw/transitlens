/* PDF import: choose a table, review every uncertain cell, add details, then open the result in the Builder.
   Text from the PDF is untrusted and only ever set as text or as an input value. */
(function () {
  'use strict';

  const MAX_MB = 20, MAX_PAGES = 200, STEP_MS = 20000, SCAN_MS = 90000;
  const DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const ZONES = ['Europe/Helsinki', 'Europe/Stockholm', 'Europe/Tallinn', 'Europe/Warsaw', 'Europe/Berlin', 'Europe/Prague', 'Europe/London'];
  let S = null, reader = null, run = 0;

  /* ---------- worker with a time limit ---------- */
  function startReader() {
    stopReader();
    const url = URL.createObjectURL(new Blob([document.getElementById('pdf-worker').textContent], { type: 'text/javascript' }));
    const worker = new Worker(url), waiting = new Map();
    let next = 0;
    const failAll = (e) => {
      for (const w of waiting.values()) { clearTimeout(w.timer); w.reject(e); }
      waiting.clear();
    };
    worker.onmessage = ({ data: got }) => {
      const w = waiting.get(got.id);
      if (!w) return;
      waiting.delete(got.id);
      clearTimeout(w.timer);
      if (got.error) w.reject(Object.assign(Error(got.error.message), { name: got.error.name }));
      else w.resolve(got.result);
    };
    worker.onerror = (e) => { e.preventDefault(); failAll(Error('the reader stopped')); };
    reader = {
      ask(action, extra, transfer) {
        return new Promise((resolve, reject) => {
          const id = ++next;
          const timer = setTimeout(() => { failAll(Object.assign(Error('timeout'), { name: 'Timeout' })); stopReader(); }, STEP_MS);
          waiting.set(id, { resolve, reject, timer });
          worker.postMessage({ id, action, ...extra }, transfer || []);
        });
      },
      stop() { worker.terminate(); URL.revokeObjectURL(url); failAll(Object.assign(Error('stopped'), { name: 'Stopped' })); },
    };
    return reader;
  }
  function stopReader() {
    const r = reader;
    reader = null;
    if (r) r.stop();
  }

  function explain(e) {
    if (e.shown) return e.shown;
    if (e.name === 'PasswordException') return 'This PDF is protected with a password. Save a copy without the password first.';
    if (e.name === 'InvalidPDFException' || e.name === 'MissingPDFException') return 'This file is not a readable PDF.';
    if (e.name === 'Timeout') return 'Reading one step took more than ' + STEP_MS / 1000 + ' seconds and was stopped. Try a PDF with only the pages you need.';
    return 'The PDF could not be read (' + e.message + ').';
  }

  async function openPdf(file) {
    if (!file || reading || !canReplace()) return;
    const replaced = Boolean(S);
    if (!leave()) return;
    const mine = ++run;
    reading = true;
    statusText('Reading ' + file.name + '…');
    try {
      const stop = (text) => { throw Object.assign(Error(text), { shown: text }); };
      if (!/\.pdf$/i.test(file.name)) stop('Choose a .pdf file.');
      if (!file.size || file.size > MAX_MB * 1048576) stop('Choose a PDF up to ' + MAX_MB + ' MiB.');
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (!new TextDecoder('latin1').decode(bytes.subarray(0, 1024)).includes('%PDF-')) stop('This file is not a readable PDF.');
      const { pages } = await startReader().ask('open', { bytes }, [bytes.buffer]);
      const book = { file: file.name, total: pages, pages: [] }, from = performance.now();
      for (let n = 1; n <= Math.min(pages, MAX_PAGES) && performance.now() - from < SCAN_MS; n++) {
        statusText('Reading ' + file.name + ' · page ' + n + ' of ' + pages);
        book.pages.push({ number: n, ...(await reader.ask('page', { number: n })) });
        if (mine !== run) return;
      }
      stopReader();
      S = { step: 'pick', book, picked: new Set(), edited: false, undo: [] };
      const found = tablesOf().length;
      statusText(found ? 'Read ' + file.name + ' on this device · ' + many(found, 'table') + ' found.' : 'No usable timetable in ' + file.name + '.');
      show(true);
    } catch (e) {
      stopReader();
      if (e.name === 'Stopped') return;
      if (replaced) { if (current) render(); else draw(); }
      statusText('PDF import failed. ' + explain(e));
    } finally { reading = false; }
  }

  /* ---------- small helpers ---------- */
  function h(tag, props, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else if (k === 'value' || (k in n && typeof v === 'boolean')) n[k] = v;
      else n.setAttribute(k, v);
    }
    n.append(...kids.flat(9).filter((c) => c !== null && c !== undefined && c !== false));
    return n;
  }
  const btn = (text, onclick, props) => h('button', { type: 'button', onclick, 'data-key': text, ...props }, text);
  const many = (n, one, more = one + 's') => n + ' ' + (n === 1 ? one : more);
  const trip = (c) => 'Trip ' + pad(c + 1);
  const tablesOf = () => S.book.pages.flatMap((p) => p.tables.map((t, i) => ({ key: p.number + '.' + i, page: p, table: t, index: i })));
  const unsure = (t) => t.flags.length > Math.max(6, 0.3 * t.rows.length * t.columns);
  // The line of page text that explains a sign, for example "T = ajetaan tarvittaessa" or "P) ...".
  function legend(sign) {
    const re = new RegExp('(?:^|\\s)' + sign.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\s*(?:\\)|=|:)\\s*\\S', 'u');
    const line = S.text.find((l) => re.test(l));
    return line ? line.trim().replace(/\s+/g, ' ').slice(0, 160) : '';
  }
  function checkpoint() {
    S.undo.push(JSON.stringify(S.grid));
    if (S.undo.length > 40) S.undo.shift();
    S.edited = true;
  }
  function close() { S = null; run++; stopReader(); }
  function leave() {
    if (S && S.edited && !confirm('Discard the PDF review? Your corrections are not saved.')) return false;
    if (S) close();
    return true;
  }
  function cancel() {
    if (!leave()) return;
    statusText('PDF import canceled.');
    if (current) render(); else draw();
  }

  /* ---------- frame ---------- */
  function show(top) {
    if (!S) return;
    const active = document.activeElement, key = active && active.dataset ? active.dataset.key : null;
    const old = app.querySelector('.pdf-scroll'), at = old ? [old.scrollLeft, old.scrollTop] : null;
    nav.querySelectorAll('button').forEach((b) => { b.classList.remove('active'); b.setAttribute('aria-pressed', 'false'); });
    const dock = document.getElementById('p6-dock');
    if (dock) dock.hidden = true;
    const step = { pick: pickStep, review: reviewStep, details: detailStep }[S.step]();
    const names = { pick: '1. Choose tables', review: '2. Check times', details: '3. Add details' };
    app.replaceChildren(h('section', { id: 'pdf-review', 'aria-labelledby': 'pdf-title' },
      h('ol', { class: 'pdf-steps', 'aria-label': 'Steps' }, Object.entries(names).map(([k, v]) => h('li', { 'aria-current': k === S.step ? 'step' : null }, v))),
      h('div', { class: 'pdf-head' }, h('h2', { id: 'pdf-title', tabindex: '-1' }, step.title), btn('Cancel', cancel)),
      step.body));
    if (top) {
      document.getElementById('pdf-title').focus({ preventScroll: true });
      app.scrollIntoView({ block: 'start' });
      return;
    }
    const now = app.querySelector('.pdf-scroll');
    if (now && at) [now.scrollLeft, now.scrollTop] = at;
    if (!key) return;
    const n = app.querySelector('[data-key="' + CSS.escape(key) + '"]');
    (n && !n.disabled ? n : app.querySelector('#pdf-issues button:not(:disabled)') || document.getElementById('pdf-title')).focus({ preventScroll: true });
  }

  /* ---------- 1. choose tables ---------- */
  function pickStep() {
    const list = tablesOf(), b = S.book, left = b.pages.filter((p) => p.problem);
    const reasons = [...new Set(left.map((p) => p.problem.message))].map((m) => [m, left.filter((p) => p.problem.message === m).map((p) => p.number)]);
    const span = (n) => (n.length > 12 ? n.slice(0, 12).join(', ') + ' and ' + (n.length - 12) + ' more' : n.join(', '));
    const usable = list.some((t) => !unsure(t.table));
    const cards = list.map(({ key, page: p, table, index }) => {
      const times = table.rows.flatMap((r) => r.cells.map((c) => c.value)).filter(Boolean).sort();
      const names = table.rows.map((r) => r.name).filter(Boolean), no = unsure(table);
      const above = table.above.slice(-2).map((l) => l.join(' ')).join(' · ').slice(0, 140);
      const change = (e) => { if (e.target.checked) S.picked.add(key); else S.picked.delete(key); show(); };
      return h('li', null, h('label', null,
        h('input', { type: 'checkbox', 'data-key': 'table ' + key, checked: S.picked.has(key), disabled: no, onchange: change }),
        h('span', null,
          h('b', null, 'Page ' + p.number + ' · table ' + (index + 1)),
          h('span', null, many(table.rows.length, 'stop row') + ' × ' + many(table.columns, 'trip')),
          h('span', null, names[0] + ' → ' + names[names.length - 1]),
          h('span', null, 'Times from ' + times[0] + ' to ' + times[times.length - 1]),
          above && h('span', null, 'Text above: ' + above),
          no && h('span', null, 'Not supported: too many cells in this table could not be placed reliably.'))));
    });
    return { title: usable ? 'Choose timetables – ' + b.file : 'No usable timetable in ' + b.file, body: [
      usable
        ? h('p', null, 'Keep the PDF open to compare. Headings that are drawn as pictures, such as day names, cannot be read, so use the stops and times to find your table. You can choose several.')
        : h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, 'Nothing was imported. The PDF must contain real text, with stops in rows and one column for each trip.')),
      cards.length > 0 && h('ul', { class: 'pdf-tables' }, cards),
      reasons.length > 0 && h('details', { open: !usable },
        h('summary', null, many(left.length, 'page') + ' without a usable table'),
        h('ul', null, reasons.map(([m, n]) => h('li', null, (n.length > 1 ? 'Pages ' : 'Page ') + span(n) + ': ' + m)))),
      b.pages.length < b.total && h('div', { class: 'pdf-box must' }, h('p', null, 'Only the first ' + b.pages.length + ' of ' + b.total + ' pages were read. Save later pages as a separate PDF.')),
      usable && h('div', { class: 'pdf-foot' },
        h('p', null, S.picked.size ? many(S.picked.size, 'table') + ' chosen.' : 'Choose at least one table.'),
        h('div', { class: 'pdf-actions' }, btn('Check times', startReview, { class: 'primary', disabled: !S.picked.size }))),
    ] };
  }

  function startReview() {
    const parts = tablesOf().filter((t) => S.picked.has(t.key)), from = parts.map((p) => p.key).join();
    if (S.grid && S.from === from) { S.step = 'review'; show(true); return; }
    if (S.edited && !confirm('Start again with other tables? Your corrections will be lost.')) return;
    const columns = [];
    let g = null, rowsAdded = false;
    for (const { page: p, table } of parts) {
      const copy = JSON.parse(JSON.stringify(table));
      for (let c = 0; c < table.columns; c++) columns.push({ labels: table.headers.map((r) => ({ row: r.label, text: r.labels[c] })).filter((l) => l.text), above: table.above, page: p.number });
      const next = g ? PdfTable.join(g, copy) : copy;
      if (!next) { statusText('These tables have more than 128 trips together. Choose fewer tables.'); return; }
      rowsAdded = rowsAdded || next.same === false;
      g = next;
    }
    S.from = from;
    S.pages = [...new Set(parts.map((p) => p.page))];
    S.text = [...new Set(S.pages.flatMap((p) => p.text))];
    S.grid = { rows: g.rows, columns, notes: g.notes, notesSeen: false, checks: g.flags.filter((f) => f.kind === 'column'), stacked: rowsAdded };
    // Labels that name neither a line nor days, such as "1)", would otherwise disappear without notice.
    columns.forEach((k, n) => k.labels.forEach((l) => { if (!isLine(l.row) && !PdfTable.readDays(l.text)) S.grid.notes.push({ col: n, text: l.text, about: trip(n) }); }));
    eachCell((c) => { c.open = c.flag || (c.mark ? 'mark' : c.value ? null : 'blank'); });
    S.undo = []; S.edited = false; S.details = null; S.step = 'review';
    statusText('Check the highlighted cells against the PDF.');
    show(true);
  }

  /* ---------- 2. check times ---------- */
  function typed(text) {
    const t = text.trim().replace(/[–—−]/g, '-');
    if (t === '' || t === '-') return t;
    const m = /^(\d{1,2})[:.](\d{2})$/.exec(t);
    return m && +m[1] < 48 && +m[2] < 60 ? pad(+m[1]) + ':' + m[2] : null;
  }
  function eachCell(fn) { S.grid.rows.forEach((r, i) => r.cells.forEach((c, n) => fn(c, i, n))); }
  const isTime = (c) => PdfTable.seconds(c.value) !== null;
  function look(key) {
    const n = app.querySelector('[data-key="' + key + '"]');
    if (n) { n.scrollIntoView({ block: 'center', inline: 'center' }); n.focus({ preventScroll: true }); }
  }
  const lookCell = (i, n) => look('cell ' + i + '.' + n);
  const where = (i, n) => (S.grid.rows[i].name || 'row ' + (i + 1)) + ', ' + trip(n);

  function issues() {
    const g = S.grid, out = [], groups = new Map();
    eachCell((c, i, n) => {
      if (!c.open) return;
      const kind = c.open === 'mark' || c.open === 'unread' ? c.open + ' ' + c.source : c.open;
      if (!groups.has(kind)) groups.set(kind, []);
      groups.get(kind).push([i, n]);
    });
    const change = (at, fn) => () => { checkpoint(); for (const [i, n] of at) fn(g.rows[i].cells[n]); show(); };
    for (const [kind, at] of groups) {
      const [type, ...rest] = kind.split(' '), sign = rest.join(' '), said = sign && legend(sign);
      const quote = said ? 'The PDF says: “' + said + '”. ' : '', cells = many(at.length, 'cell');
      const see = btn('Show the first', () => lookCell(...at[0]), { 'data-key': 'see ' + kind });
      const skip = btn('Not served', change(at, (c) => { c.value = '-'; c.open = null; }), { 'data-key': 'skip ' + kind });
      const right = btn('These are right', change(at, (c) => { c.open = c.value ? null : 'blank'; }), { 'data-key': 'right ' + kind });
      const places = at.slice(0, 5).map(([i, n]) => where(i, n) + ' (“' + g.rows[i].cells[n].source + '”)').join('; ') + (at.length > 5 ? '…' : '');
      if (type === 'mark') out.push({ text: 'The sign “' + sign + '” is in ' + cells + '. ' + (quote || 'The PDF text does not explain it. ') + 'If the bus does not stop there, mark them as not served.', does: [skip, see] });
      else if (type === 'unread') out.push({ text: '“' + sign + '” in ' + cells + ' is not a time. ' + quote + 'Type the times, or mark the cells as not served.', does: [skip, see] });
      else if (type === 'blank') out.push({ text: many(at.length, 'cell is', 'cells are') + ' empty in the PDF. If those trips do not stop there, mark them as not served. If a time is missing, type it.', does: [skip, see] });
      else if (type === 'bad') out.push({ text: many(at.length, 'cell has', 'cells have') + ' a value that is not a time. Use 7:45, 24:10, or - for not served.', does: [see] });
      else if (type === 'two') out.push({ text: cells + ' held two values in one place: ' + places + '. Type the right one.', does: [see] });
      else out.push({ text: cells + ' did not line up clearly with a trip: ' + places + '. Compare with the PDF.', does: [right, see] });
    }
    g.rows.forEach((r, i) => {
      const drop = btn('Remove the row', () => dropRow(i), { 'data-key': 'drop ' + i });
      const empty = !r.cells.some((c) => c.source || c.joined || isTime(c));
      if (!r.name) out.push({ text: 'Row ' + (i + 1) + ' has no stop name. Its times: ' + (r.cells.map((c) => c.value || c.source).filter((v) => v && v !== '-').slice(0, 5).join(', ') || 'none') + '. Type the name, or remove the row.', does: [btn('Go to the name', () => look('name ' + i), { 'data-key': 'see name ' + i }), drop] });
      else if (empty) out.push({ text: '“' + r.name + '” has no times. It may belong to the name in a neighbouring row, or be a heading.', does: [i > 0 && btn('Add to the name above', () => mergeName(i, -1), { 'data-key': 'up ' + i }), i < g.rows.length - 1 && btn('Add to the name below', () => mergeName(i, 1), { 'data-key': 'down ' + i }), drop] });
    });
    g.checks.forEach((k, i) => out.push({ text: trip(k.col) + ' is unusually close to its neighbour and has few times (' + k.text.slice(0, 80) + '). They may belong to the next trip.', does: [btn('It is a separate trip', () => { checkpoint(); g.checks.splice(i, 1); show(); }, { 'data-key': 'colok ' + i }), btn('Show', () => lookCell(0, k.col), { 'data-key': 'colsee ' + i })] }));
    const drops = PdfTable.drops(g.rows), night = drops.filter((d) => d.midnight);
    if (night.length) {
      out.push({
        text: many(night.length, 'trip runs', 'trips run') + ' past midnight: ' + night.slice(0, 4).map((d) => trip(d.col) + ', ' + d.from + ' then ' + d.to).join('; ') + (night.length > 4 ? '…' : '') + '. GTFS counts on, so 00:10 becomes 24:10.',
        does: [btn('Count past midnight', () => { checkpoint(); for (const d of night) PdfTable.pastMidnight(g.rows, d); show(); }, { 'data-key': 'night' }), btn('Show the first', () => lookCell(night[0].row, night[0].col), { 'data-key': 'see night' })],
      });
    }
    if (g.notes.length && !g.notesSeen) {
      const by = new Map();
      for (const n of g.notes) by.set(n.text, [...(by.get(n.text) || []), n]);
      const line = ([sign, l]) => '“' + sign + '” ' + (l[0].col === undefined ? 'next to ' + l.map((n) => g.rows[n.row] && g.rows[n.row].name).filter(Boolean).slice(0, 4).join(', ') : 'at ' + l.slice(0, 5).map((n) => n.about).join(', ')) + (legend(sign) ? '. The PDF says: “' + legend(sign) + '”' : '');
      out.push({ text: 'The PDF has notes that the Excel and GTFS files will not contain:', list: [...by].slice(0, 12).map(line).concat(by.size > 12 ? ['and ' + (by.size - 12) + ' more, shown above the trips'] : []), does: [btn('I have read the notes', () => { checkpoint(); g.notesSeen = true; show(); }, { 'data-key': 'notes' })] });
    }
    return { open: out, back: drops.filter((d) => !d.midnight), few: g.columns.map((_, n) => n).filter((n) => g.rows.filter((r) => isTime(r.cells[n])).length < 2) };
  }

  function dropRow(i) {
    checkpoint();
    S.grid.rows.splice(i, 1);
    S.grid.notes = S.grid.notes.filter((n) => n.row !== i).map((n) => ({ ...n, row: n.row > i ? n.row - 1 : n.row }));
    show();
  }
  function mergeName(i, way) {
    checkpoint();
    const from = S.grid.rows[i].name, to = S.grid.rows[i + way];
    delete to.key;
    to.name = (way < 0 ? to.name + ' ' + from : from + ' ' + to.name).trim();
    S.grid.rows.splice(i, 1);
    S.grid.notes = S.grid.notes.map((n) => ({ ...n, row: n.row > i ? n.row - 1 : n.row }));
    show();
  }
  function dropColumn(n) {
    checkpoint();
    const g = S.grid, fix = (l) => l.filter((x) => x.col !== n).map((x) => (x.col > n ? { ...x, col: x.col - 1 } : x));
    g.rows.forEach((r) => r.cells.splice(n, 1));
    g.columns.splice(n, 1);
    g.notes = fix(g.notes);
    g.checks = fix(g.checks);
    show();
  }

  const cellClass = (c) => (c.open === 'bad' ? 'bad' : c.open ? 'open' : c.value === '-' ? 'skip' : '');
  function reviewStep() {
    const g = S.grid, area = h('div', { id: 'pdf-issues' });
    const timeCell = (c, i, n) => h('td', null, h('input', {
      type: 'text', maxlength: '12', autocomplete: 'off', value: c.value || c.source, 'data-key': 'cell ' + i + '.' + n, 'aria-label': where(i, n), class: cellClass(c),
      title: c.source ? 'In the PDF: ' + c.source : c.joined ? 'This trip is from another table' : 'Empty in the PDF',
      onchange: (e) => {
        checkpoint();
        const v = typed(e.target.value);
        if (v === null) { c.value = ''; c.open = 'bad'; } else { c.value = v; c.open = v === '' ? 'blank' : null; e.target.value = v; }
        e.target.className = cellClass(c);
        area.replaceChildren(...panel());
      },
    }));
    const grid = h('table', { class: 'pdf-grid', 'aria-label': 'Times read from the PDF' },
      h('thead', null, h('tr', null,
        h('th', { scope: 'col' }, 'Stop'),
        g.columns.map((k, n) => h('th', { scope: 'col' }, h('b', null, trip(n)), k.labels.map((l) => h('div', null, l.text)), btn('×', () => dropColumn(n), { 'aria-label': 'Remove ' + trip(n), title: 'Remove this trip', 'data-key': 'dropcol ' + n, disabled: g.columns.length < 2 }))),
        h('th', { scope: 'col' }, 'Row'))),
      h('tbody', null, g.rows.map((r, i) => h('tr', null,
        h('th', { scope: 'row' }, h('input', { type: 'text', maxlength: '200', autocomplete: 'off', value: r.name, 'data-key': 'name ' + i, 'aria-label': 'Stop name, row ' + (i + 1), class: r.name ? '' : 'open', onchange: (e) => { checkpoint(); r.name = e.target.value.replace(/\s+/g, ' ').trim(); delete r.key; show(); } })),
        r.cells.map((c, n) => timeCell(c, i, n)),
        h('td', null, btn('×', () => dropRow(i), { 'aria-label': 'Remove row ' + (i + 1) + (r.name ? ', ' + r.name : ''), title: 'Remove this row', 'data-key': 'droprow ' + i, disabled: g.rows.length < 3 }))))));
    const panel = () => {
      const { open, back, few } = issues();
      return [
        g.stacked && h('div', { class: 'pdf-box' }, h('p', null, 'The tables have different stops, so their rows are stacked. A dash marks stops that belong to the other table.')),
        open.length
          ? h('div', { role: 'status' }, h('h3', null, 'To check: ' + open.length), open.map((o) => h('div', { class: 'pdf-box must' }, h('p', null, o.text), o.list && h('ul', null, o.list.map((t) => h('li', null, t))), h('div', { class: 'pdf-actions' }, o.does))))
          : h('div', { class: 'pdf-box done', role: 'status' }, h('p', null, 'Nothing left to confirm. Compare a few times with the PDF before you continue.')),
        back.length > 0 && h('div', { class: 'pdf-box wrong' },
          h('p', null, 'Time goes backwards in ' + many(back.length, 'place') + '. The PDF itself may contain the mistake, so nothing was changed. Correct it here or in the editor. GTFS export stays blocked until then.'),
          h('ul', null, back.slice(0, 8).map((d) => h('li', null, where(d.row, d.col) + ': ' + d.to + ' comes after ' + d.from, btn('Show', () => lookCell(d.row, d.col), { 'data-key': 'back ' + d.row + '.' + d.col }))))),
        few.length > 0 && h('div', { class: 'pdf-box wrong' }, h('p', null, few.map(trip).join(', ') + (few.length > 1 ? ' have' : ' has') + ' fewer than two times. Add times, or remove ' + (few.length > 1 ? 'these trips.' : 'this trip.'))),
        h('div', { class: 'pdf-foot' },
          h('p', null, open.length ? 'Resolve ' + many(open.length, 'item') + ' to continue.' : 'Next: agency, days, line and stops.'),
          h('div', { class: 'pdf-actions' },
            btn('Undo', () => { const u = S.undo.pop(); if (u) { S.grid = JSON.parse(u); show(); } }, { disabled: !S.undo.length }),
            btn('Back', () => { S.step = 'pick'; show(true); }),
            btn('Add details', () => { S.step = 'details'; startDetails(); show(true); }, { class: 'primary', disabled: open.length > 0 || few.length > 0 }))),
      ].filter(Boolean);
    };
    area.append(...panel());
    const turned = S.pages.reduce((n, p) => n + p.turned, 0);
    return { title: 'Check times – ' + S.book.file, body: [
      h('p', null, 'Yellow cells need a decision. You can correct any time or name directly. Point at a cell to see what the PDF contains.'),
      h('div', { class: 'pdf-scroll', tabindex: '0', role: 'group', 'aria-label': 'Timetable grid, scrolls sideways' }, grid),
      area,
      h('details', null, h('summary', null, 'Other text on the page: footnotes, validity and headings'),
        turned > 0 && h('p', null, many(turned, 'piece') + ' of rotated text on the page ' + (turned > 1 ? 'were' : 'was') + ' not read.'),
        h('pre', { class: 'pdf-text' }, S.text.join('\n') || 'None')),
      h('details', null, h('summary', null, 'How the page was read'),
        h('p', null, 'Green: times. Blue: signs. Grey: other text. Pictures and drawn headings are missing here because they contain no text.'),
        S.pages.map(pageMap)),
    ] };
  }
  function pageMap(p) {
    const make = (tag, props) => { const n = document.createElementNS('http://www.w3.org/2000/svg', tag); for (const [k, v] of Object.entries(props)) n.setAttribute(k, v); return n; };
    const svg = make('svg', { viewBox: '0 0 ' + Math.ceil(p.width) + ' ' + Math.ceil(p.height), class: 'pdf-map', role: 'img', 'aria-label': 'Text positions on page ' + p.number });
    for (const c of p.cells) {
      const t = make('text', { x: c.x.toFixed(1), y: c.y.toFixed(1), 'font-size': Math.min(40, c.h).toFixed(1), 'font-family': 'Arial, sans-serif', fill: { time: '#0b6b41', mark: '#1f5fa8', text: '#59676a' }[c.kind] });
      t.textContent = c.s;
      svg.append(t);
    }
    return svg;
  }

  /* ---------- 3. details ---------- */
  const isLine = (label) => /^(?:linjanumero|linja|linje|line|route|linia|linka|linie)(?:\s|$)/i.test(label);
  const newService = (n, more) => ({ read: '', legend: '', id: 'S' + n, days: [0, 0, 0, 0, 0, 0, 0], start: '', end: '', add: '', drop: '', ...more });
  // One printed name can stand for two real stops, for example one in each direction. Matching then gives rows a key.
  const stopKey = (r) => r.key || r.name;
  function startDetails() {
    const g = S.grid, old = S.details, names = [...new Set(g.rows.map(stopKey))];
    const d = old || { agency: { id: '', name: '', url: '', zone: '' }, routes: [], services: [], stops: {}, trips: [], checked: false };
    d.names = names;
    for (const n of names) if (!Object.hasOwn(d.stops, n)) d.stops[n] = { id: '', name: g.rows.find((r) => stopKey(r) === n).name, lat: '', lon: '' };
    const key = JSON.stringify(g.columns);
    if (d.key !== key) {
      Object.assign(d, { key, routes: [], services: [], checked: false });
      d.trips = g.columns.map((k) => {
        const line = (k.labels.find((l) => isLine(l.row)) || {}).text || '';
        let route = d.routes.find((r) => r.read === line);
        if (!route) d.routes.push(route = { read: line, id: line, short: line });
        // The label closest to the times wins. Otherwise use a day heading above the table.
        const own = [...k.labels].reverse().find((l) => !isLine(l.row) && PdfTable.readDays(l.text));
        const read = own ? own.text : [...k.above].reverse().flat().find((t) => PdfTable.readDays(t)) || '';
        let service = d.services.find((s) => s.read === read);
        if (!service) {
          const range = readRange(read, k), sign = read.replace(/^[^+*¹²³]+/, '');
          d.services.push(service = newService(d.services.length + 1, { read, legend: read ? legend(sign || read) : '', days: PdfTable.readDays(read) || [0, 0, 0, 0, 0, 0, 0], start: range ? range.start : '', end: range ? range.end : '' }));
        }
        return { route: d.routes.indexOf(route), service: d.services.indexOf(service) };
      });
    }
    S.details = d;
  }
  // "M-P+" has its own dates in the legend. Other labels use the validity of the whole table.
  function readRange(read, k) {
    const sign = read.replace(/^[^+*¹²³]*/, '');
    if (sign) {
      const at = S.text.findIndex((l) => l.trim().startsWith(sign + ' ') || l.trim().startsWith(sign + '='));
      return at < 0 ? null : PdfTable.readDates(S.text[at]) || PdfTable.readDates(S.text[at] + ' ' + (S.text[at + 1] || ''));
    }
    for (const t of [...[...k.above].reverse().flat(), ...S.text]) {
      const range = /^[+*]/.test(t.trim()) ? null : PdfTable.readDates(t);
      if (range) return range;
    }
    return null;
  }
  const isoDate = (v) => (/^\d{8}$/.test(v) ? v.slice(0, 4) + '-' + v.slice(4, 6) + '-' + v.slice(6) : '');
  function dateList(text) {
    const good = new Set(), bad = [];
    for (const w of text.split(/[\s,;]+/).filter(Boolean)) {
      const iso = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(w), local = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(w);
      const v = iso ? iso[1] + iso[2] + iso[3] : local ? local[3] + local[2].padStart(2, '0') + local[1].padStart(2, '0') : '';
      if (v && dayNum(v) !== null) good.add(v); else bad.push(w);
    }
    return { good: [...good], bad };
  }
  const used = (d, list, key) => list.filter((_, i) => d.trips.some((t) => t[key] === i));

  function detailProblems() {
    const d = S.details, must = [], later = [], routes = used(d, d.routes, 'route'), services = used(d, d.services, 'service');
    for (const [list, what] of [[routes, 'line'], [services, 'service']]) {
      if (list.some((r) => !r.id.trim())) must.push('Give every ' + what + ' an ID.');
      else if (new Set(list.map((r) => r.id.trim())).size < list.length) must.push('Two ' + what + 's have the same ID.');
    }
    const blank = d.names.filter((n) => !d.stops[n].id.trim()).length, ids = new Map();
    if (blank) must.push(many(blank, 'stop has', 'stops have') + ' no ID.');
    for (const n of d.names) { const id = d.stops[n].id.trim(); if (id) ids.set(id, [...(ids.get(id) || []), n]); }
    for (const [id, l] of ids) if (l.length > 1) must.push('Stop ID ' + id + ' is used for ' + l.join(' and ') + '.');
    for (const s of services) {
      const add = dateList(s.add), drop = dateList(s.drop), week = s.days.some(Boolean), name = 'Service ' + (s.id.trim() || '?') + ': ';
      if (add.bad.length || drop.bad.length) must.push(name + 'these are not dates: ' + [...add.bad, ...drop.bad].slice(0, 4).join(', ') + '.');
      if (!week && !add.good.length) must.push(name + 'choose weekdays, or enter extra dates.');
      if (!week && drop.good.length) must.push(name + 'dates can be removed only from weekdays.');
      if (week && (!s.start || !s.end)) must.push(name + 'enter the first and last date.');
      else if (week && s.start > s.end) must.push(name + 'the last date is before the first.');
    }
    if (!d.checked && readAny(d)) must.push('Confirm the values read from the PDF.');
    const gone = Object.values(d.agency).filter((v) => !v.trim()).length;
    if (gone) later.push(many(gone, 'agency field'));
    if (routes.some((r) => !r.short.trim())) later.push('a line number');
    const place = d.names.filter((n) => !d.stops[n].lat.trim() || !d.stops[n].lon.trim()).length;
    if (place) later.push('the position of ' + many(place, 'stop'));
    return { must, later };
  }
  const readAny = (d) => d.services.some((s) => s.read) || d.routes.some((r) => r.read) || d.services.some((s) => s.wasRead);

  function detailStep() {
    const d = S.details, foot = h('div', { id: 'pdf-details-foot' });
    const changed = () => { S.edited = true; foot.replaceChildren(...ending()); };
    const box = (label, obj, key, props) => h('input', { type: 'text', maxlength: '300', value: obj[key], 'data-key': label, autocomplete: 'off', oninput: (e) => { obj[key] = e.target.value; changed(); }, ...props });
    const field = (label, obj, key, props) => h('label', null, label, box(label, obj, key, props));
    const cell = (label, obj, key, size) => h('td', null, box(label, obj, key, { 'aria-label': label, size: String(size) }));
    const number = (list, i) => (list.length > 1 ? ' ' + (i + 1) : '');
    const ending = () => {
      const { must, later } = detailProblems();
      return [
        must.length > 0 && h('div', { class: 'pdf-box must', role: 'status' }, h('p', null, 'Needed before you open the timetable:'), h('ul', null, must.map((m) => h('li', null, m)))),
        later.length > 0 && h('div', { class: 'pdf-box' }, h('p', null, 'Still missing: ' + later.join(', ') + '. You can add this now or in the editor, where you can also place stops on the map. GTFS export stays blocked until it is complete.')),
        h('div', { class: 'pdf-foot' },
          h('p', null, 'The editor checks the timetable and exports it.'),
          h('div', { class: 'pdf-actions' }, btn('Back', () => { S.step = 'review'; show(true); }), btn('Open in the editor', openInBuilder, { class: 'primary', disabled: must.length > 0 }))),
      ].filter(Boolean);
    };
    foot.append(...ending());
    const loader = h('input', { type: 'file', accept: '.xlsx,.json', hidden: true, id: 'pdf-details-file', onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; loadDetails(f); } });
    const dateBox = (label, s, key, i) => h('label', null, label, h('input', { type: 'date', value: isoDate(s[key]), class: s.read && s[key] ? 'read' : '', 'data-key': key + ' ' + i, 'aria-label': label + number(d.services, i), onchange: (e) => { s[key] = e.target.value.replaceAll('-', ''); changed(); } }));
    const choice = (label, t, key, list, word, n) => h('td', null, h('select', { 'aria-label': label + ' for ' + trip(n), 'data-key': key + ' ' + n, onchange: (e) => { t[key] = +e.target.value; changed(); } }, list.map((r, i) => h('option', { value: String(i), selected: i === t[key] }, r.id || word + ' ' + (i + 1)))));
    const head = (list) => h('thead', null, h('tr', null, list.map((t) => h('th', { scope: 'col' }, t))));
    const firstTime = (n) => { const r = S.grid.rows.find((e) => isTime(e.cells[n])); return r ? r.cells[n].value : ''; };
    return { title: 'Add details – ' + S.book.file, body: [
      h('p', null, 'A PDF timetable does not contain everything that GTFS needs, and nothing is made up here. Fill in what you know, or use a details file that you can edit in Excel and use again.'),
      h('div', { class: 'pdf-actions' }, btn('Download details file ↓', saveDetails), btn('Load details file', () => loader.click()), loader),
      h('h3', null, 'Agency'),
      h('div', { class: 'pdf-form' }, field('Agency ID', d.agency, 'id'), field('Agency name', d.agency, 'name'), field('Website', d.agency, 'url', { placeholder: 'https://' }), field('Time zone', d.agency, 'zone', { list: 'pdf-zones', placeholder: 'For example Europe/Helsinki' }), h('datalist', { id: 'pdf-zones' }, ZONES.map((z) => h('option', { value: z })))),
      h('h3', null, 'Lines'),
      h('p', null, 'Buses only. The Builder cannot export trains, trams or ferries.'),
      d.routes.map((r, i) => h('div', { class: 'pdf-form' }, field('Line ID' + number(d.routes, i), r, 'id', { class: r.read ? 'read' : '' }), field('Line number for passengers' + number(d.routes, i), r, 'short', { class: r.read ? 'read' : '' }))),
      h('h3', null, 'Days and dates'),
      h('p', null, 'Public holidays are not known here. Add or remove single dates if the service differs on them. Write dates as 24.12.2026 or 20261224, with spaces between them.'),
      d.services.map((s, i) => h('fieldset', { class: 'pdf-service' },
        h('legend', null, s.read ? 'Trips marked “' + s.read + '”' : 'Service' + number(d.services, i) + ': no day found in the PDF text'),
        s.legend && h('p', null, 'The PDF says: “' + s.legend + '”'),
        h('div', { class: 'pdf-days', role: 'group', 'aria-label': 'Weekdays' + number(d.services, i) }, DAYS.map((day, n) => h('label', null, h('input', { type: 'checkbox', checked: Boolean(s.days[n]), 'data-key': 'day ' + i + '.' + n, onchange: (e) => { s.days[n] = e.target.checked ? 1 : 0; changed(); } }), day))),
        h('div', { class: 'pdf-form' }, field('Service ID' + number(d.services, i), s, 'id'), dateBox('First date', s, 'start', i), dateBox('Last date', s, 'end', i), field('Extra dates' + number(d.services, i), s, 'add', { maxlength: '5000' }), field('Removed dates' + number(d.services, i), s, 'drop', { maxlength: '5000' })))),
      h('div', { class: 'pdf-actions' },
        btn('Add another service', () => { S.edited = true; d.services.push(newService(d.services.length + 1)); d.assign = true; show(); }),
        btn('Add another line', () => { S.edited = true; d.routes.push({ read: '', id: '', short: '' }); d.assign = true; show(); })),
      h('details', { open: Boolean(d.assign) || used(d, d.services, 'service').length > 1 || used(d, d.routes, 'route').length > 1, ontoggle: (e) => { d.assign = e.target.open; } },
        h('summary', null, 'Line and service of each trip'),
        h('div', { class: 'pdf-scroll', tabindex: '0', role: 'group', 'aria-label': 'Trips' }, h('table', null, head(['Trip', 'First time', 'In the PDF', 'Line', 'Service']),
          h('tbody', null, d.trips.map((t, n) => h('tr', null, h('td', null, trip(n)), h('td', null, firstTime(n)), h('td', null, S.grid.columns[n].labels.map((l) => l.text).join(' · ') || '–'), choice('Line', t, 'route', d.routes, 'Line', n), choice('Service', t, 'service', d.services, 'Service', n))))))),
      h('h3', null, 'Stops'),
      h('p', null, 'Use the IDs and coordinates from your own stop list or from a GTFS feed that you already have. Without them, create temporary IDs and place the stops on the map later.'),
      h('div', { class: 'pdf-actions' }, btn('Match stops to a GTFS feed', matchStops, { class: 'primary' }), S.matched && btn('Undo matching', () => { d.stops = S.matched.stops; S.grid = S.matched.grid; S.matched = null; startDetails(); show(); statusText('Restored the stops from before matching.'); }), btn('Create temporary IDs where empty', () => {
        S.edited = true;
        const taken = new Set(d.names.map((n) => d.stops[n].id.trim()));
        let k = 0;
        for (const n of d.names) if (!d.stops[n].id.trim()) { do k++; while (taken.has('TMP' + pad(k))); d.stops[n].id = 'TMP' + pad(k); }
        show();
      })),
      h('div', { class: 'pdf-scroll', tabindex: '0', role: 'group', 'aria-label': 'Stops' }, h('table', null, head(['In the PDF', 'Stop ID', 'Name in the feed', 'Latitude', 'Longitude']),
        h('tbody', null, d.names.map((n) => h('tr', null, h('td', null, n), cell('Stop ID for ' + n, d.stops[n], 'id', 9), cell('Name for ' + n, d.stops[n], 'name', 24), cell('Latitude for ' + n, d.stops[n], 'lat', 12), cell('Longitude for ' + n, d.stops[n], 'lon', 12)))))),
      readAny(d) && h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: d.checked, 'data-key': 'checked', onchange: (e) => { d.checked = e.target.checked; changed(); } }), 'I compared the lines, days and dates read from the PDF with the original.'),
      foot,
    ] };
  }

  function matchStops() {
    const d = S.details, g = S.grid, mine = S, at = new Map(d.names.map((n, i) => [n, i]));
    const minute = (c) => { const t = PdfTable.seconds(c.value); return t === null ? null : Math.floor(t / 60) % 1440; };
    StopMatcher.start({
      title: S.book.file, back: () => { if (S === mine) show(true); },
      entries: d.names.map((n) => ({ name: g.rows.find((r) => stopKey(r) === n).name, id: d.stops[n].id.trim(), lat: d.stops[n].lat.trim(), lon: d.stops[n].lon.trim() })),
      rows: g.rows.map((r) => ({ entry: at.get(stopKey(r)), cells: r.cells.map(minute) })),
      trips: d.trips.map((t) => t.route), lines: d.routes.map((r) => ({ id: r.id, short: r.short })),
      apply: (changes, useNames) => {
        if (S !== mine) return;
        S.matched = { stops: JSON.parse(JSON.stringify(d.stops)), grid: JSON.parse(JSON.stringify(g)) };
        S.edited = true;
        for (const { entry, parts } of changes) {
          const key = d.names[entry], old = d.stops[key];
          parts.forEach(({ rows, stop }, n) => {
            if (!stop) return;
            let own = key;
            if (n) { let k = 2; while (Object.hasOwn(d.stops, own = key + ' (' + k + ')')) k++; for (const i of rows) g.rows[i].key = own; }
            d.stops[own] = { id: stop.id, name: useNames ? stop.name : old.name, lat: stop.lat || old.lat, lon: stop.lon || old.lon };
          });
        }
        startDetails();
        show(true);
      },
    });
  }

  /* ---------- details file ---------- */
  const SHEETS = {
    agency: ['agency_id', 'agency_name', 'agency_url', 'agency_timezone'],
    stops: ['pdf_name', 'stop_id', 'stop_name', 'stop_lat', 'stop_lon'],
    routes: ['route_id', 'route_short_name'],
    services: ['service_id', 'pdf_label', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday', 'start_date', 'end_date', 'added_dates', 'removed_dates'],
    trips: ['trip', 'pdf_label', 'route_id', 'service_id'],
  };
  async function saveDetails() {
    const d = S.details, name = bookName() + '-details.xlsx', labels = (n) => S.grid.columns[n].labels.map((l) => l.text).join(' · ');
    try {
      saveAs(await excel({
        Agency: [SHEETS.agency, [d.agency.id, d.agency.name, d.agency.url, d.agency.zone]],
        Stops: [SHEETS.stops, ...d.names.map((n) => [n, d.stops[n].id, d.stops[n].name, d.stops[n].lat, d.stops[n].lon])],
        Routes: [SHEETS.routes, ...d.routes.map((r) => [r.id, r.short])],
        Services: [SHEETS.services, ...d.services.map((s) => [s.id, s.read, ...s.days.map(String), s.start, s.end, s.add, s.drop])],
        Trips: [SHEETS.trips, ...d.trips.map((t, n) => [trip(n), labels(n), d.routes[t.route].id, d.services[t.service].id])],
      }), name);
      statusText('Details file prepared. Fill it in, save it as .xlsx and load it here.');
    } catch (e) { statusText(e.message); }
  }
  async function loadDetails(file) {
    if (!file) return;
    const d = S.details, mine = S, text = (v) => (v === undefined || v === null ? '' : String(v).trim()).slice(0, 300);
    try {
      if (file.size > 8 * 1048576) throw Error('Choose a details file up to 8 MiB.');
      const got = /\.json$/i.test(file.name) ? fromJson(JSON.parse(await file.text())) : await fromSheets(file);
      if (S !== mine) return;
      const wasRead = readAny(d), known = new Set(d.names);
      if (got.agency) d.agency = { id: text(got.agency.agency_id), name: text(got.agency.agency_name), url: text(got.agency.agency_url), zone: text(got.agency.agency_timezone) };
      const stops = got.stops.filter((s) => known.has(s.pdf_name)), unknown = got.stops.filter((s) => s.pdf_name && !known.has(s.pdf_name)).map((s) => s.pdf_name);
      for (const s of stops) d.stops[s.pdf_name] = { id: text(s.stop_id), name: text(s.stop_name) || s.pdf_name, lat: text(s.stop_lat).replace(',', '.'), lon: text(s.stop_lon).replace(',', '.') };
      if (got.routes.length) d.routes = got.routes.map((r) => ({ read: '', id: text(r.route_id), short: text(r.route_short_name) }));
      if (got.services.length) d.services = got.services.map((s, i) => newService(i + 1, { wasRead, read: text(s.pdf_label), id: text(s.service_id), days: SHEETS.services.slice(2, 9).map((k) => (/^(?:1|x)$/i.test(text(s[k])) ? 1 : 0)), start: dateList(text(s.start_date)).good[0] || '', end: dateList(text(s.end_date)).good[0] || '', add: String(s.added_dates || ''), drop: String(s.removed_dates || '') }));
      const find = (list, id, old) => { const at = list.findIndex((x) => x.id === text(id)); return at >= 0 ? at : Math.min(old, list.length - 1); };
      d.trips = d.trips.map((t, n) => { const row = got.trips.find((r) => r.trip === trip(n)) || {}; return { route: find(d.routes, row.route_id, t.route), service: find(d.services, row.service_id, t.service) }; });
      d.checked = false;
      S.edited = true;
      show();
      const missing = d.names.length - new Set(stops.map((s) => s.pdf_name)).size;
      statusText('Loaded ' + file.name + ' · ' + many(d.names.length - missing, 'stop') + ' matched.' + (missing ? ' ' + many(missing, 'stop') + ' of this timetable not in the file.' : '') + (unknown.length ? ' Not in this timetable: ' + unknown.slice(0, 5).join(', ') + '.' : ''));
    } catch (e) { statusText('Could not load the details. ' + e.message); }
  }
  async function fromSheets(file) {
    const raw = await window.CarrierMap.read(file), out = { stops: [], routes: [], services: [], trips: [] };
    for (const [name, cols] of Object.entries(SHEETS)) {
      const sheet = raw.sheets.find((s) => s.name.trim().toLowerCase() === name);
      if (!sheet) continue;
      const top = (sheet.rows[0] || []).map((v) => String(v || '').trim().toLowerCase());
      const rows = sheet.rows.slice(1).map((r) => Object.fromEntries(cols.map((c) => [c, top.includes(c) ? String(r[top.indexOf(c)] ?? '').trim() : '']))).filter((r) => Object.values(r).some(Boolean));
      if (name === 'agency') out.agency = rows[0]; else out[name] = rows;
    }
    if (!out.agency && !out.stops.length) throw Error('The file has no Agency or Stops sheet. Use the downloaded details file.');
    return out;
  }
  function fromJson(j) {
    if (!j || typeof j !== 'object' || !j.stops || typeof j.stops !== 'object') throw Error('The JSON file has no stops.');
    const s = j.service;
    return {
      agency: j.agency, routes: j.route ? [j.route] : [], trips: [],
      services: s ? [{ service_id: s.service_id, added_dates: Array.isArray(s.dates) ? s.dates.join(' ') : '' }] : [],
      stops: Object.entries(j.stops).map(([n, v]) => ({ pdf_name: n, stop_id: v.stop_id, stop_name: v.gtfs_stop_name || v.stop_name, stop_lat: v.stop_lat, stop_lon: v.stop_lon })),
    };
  }

  /* ---------- hand over to the Builder ---------- */
  const bookName = () => S.book.file.replace(/\.pdf$/i, '').replace(/[^\p{L}\p{N}_. -]/gu, '_').slice(0, 90) || 'timetable';
  function buildBook() {
    const d = S.details, g = S.grid, trim = (list) => list.map((v) => v.trim());
    const routes = used(d, d.routes, 'route'), services = used(d, d.services, 'service'), weekly = services.filter((s) => s.days.some(Boolean));
    const single = services.flatMap((s) => [...dateList(s.add).good.map((v) => [s.id.trim(), v, '1']), ...dateList(s.drop).good.map((v) => [s.id.trim(), v, '2'])]);
    const book = {
      Agency: [[...schema.Agency], trim([d.agency.id, d.agency.name, d.agency.url, d.agency.zone])],
      Stops: [[...schema.Stops], ...d.names.map((n) => trim([d.stops[n].id, d.stops[n].name, d.stops[n].lat, d.stops[n].lon]))],
      Routes: [[...schema.Routes], ...routes.map((r) => [r.id.trim(), r.short.trim(), '3'])],
      'Service dates': [['service_id', 'date', 'exception_type'], ...single],
      Times: [['Stop ID', 'Stop', ...g.columns.map((_, n) => trip(n))], ...g.rows.map((r) => [...trim([d.stops[stopKey(r)].id, d.stops[stopKey(r)].name]), ...r.cells.map((c) => c.value)])],
      Trips: [[...schema.Trips], ...d.trips.map((t, n) => trim([trip(n), d.routes[t.route].id, d.services[t.service].id]))],
    };
    if (weekly.length) book.Calendar = [[...schema.Calendar], ...weekly.map((s) => [s.id.trim(), ...s.days.map(String), s.start, s.end])];
    return book;
  }
  function openInBuilder() {
    if (detailProblems().must.length) return;
    const book = buildBook(), name = bookName(), from = S.book.file;
    if (Object.values(book).reduce((n, r) => n + r.length * r[0].length, 0) > maxCells) { statusText('This timetable is too large for the editor. Choose fewer tables.'); return; }
    close();
    current = book; baseName = name; dirty = true; undoStack = []; view = 'Times'; page = 0; focusCell = null; issuePage = 0;
    refresh();
    statusText('Opened the timetable from ' + from + '. Save the Excel copy to keep your work.');
    app.scrollIntoView({ block: 'start' });
  }

  /* ---------- entry points ---------- */
  const oldImport = window.importBook, oldRestore = window.restoreSample;
  window.importBook = function (f, n) {
    if (/\.pdf$/i.test(n || (f && f.name) || '')) return openPdf(f);
    if (reading || !leave()) return undefined;
    return oldImport(f, n === undefined && f ? f.name : n);
  };
  window.restoreSample = function (n) { if (!reading && leave()) oldRestore(n); };
  window.addEventListener('beforeunload', (e) => { if (S && S.edited) { e.preventDefault(); e.returnValue = ''; } });

  const input = h('input', { type: 'file', id: 'pdf-picker', accept: '.pdf,application/pdf', hidden: true, onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; openPdf(f); } });
  const excelButton = document.getElementById('picker').parentNode.querySelector('button');
  excelButton.after(h('button', { type: 'button', id: 'pdf-choose', onclick: () => input.click() }, 'Choose PDF timetable ↑'), input);
  const title = document.querySelector('article.drop h2');
  if (title) title.textContent = 'Import your timetable';
  const hint = document.querySelector('article.drop .hint');
  if (hint) hint.textContent = 'Drop an .xlsx workbook or a text-based .pdf timetable here, or choose a file · You check everything that was read · Excel up to 8 MiB, PDF up to 20 MiB · Processed offline';
  const tryMap = document.getElementById('p6-try-map');
  if (tryMap) tryMap.parentNode.addEventListener('click', (e) => { if (e.target === tryMap && S && !leave()) { e.stopPropagation(); e.preventDefault(); } }, true);
}());
