(() => {
  'use strict';

  const EXPECTED_SHEETS = ['Agency', 'Stops', 'Routes', 'Service dates', 'Times'];

  const OPTIONAL_SHEETS = ['Trips', 'Calendar'];
  const SKIPPED_STOP = '-'; // in Times: this trip does not serve the stop
  const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  const SHEET_MAPPING = [
    { name: 'Agency', target: 'agency.txt', countKey: 'agencyCount', singular: 'operator', plural: 'operators' },
    { name: 'Stops', target: 'stops.txt', countKey: 'stopCount', singular: 'stop', plural: 'stops' },
    { name: 'Routes', target: 'routes.txt', countKey: 'routeCount', singular: 'route', plural: 'routes' },
    { name: 'Service dates', target: 'calendar_dates.txt', countKey: 'serviceDateCount', singular: 'date', plural: 'dates' },
    { name: 'Times', target: 'trips.txt + stop_times.txt', countKey: 'tripCount', singular: 'trip', plural: 'trips' },
    { name: 'Trips', target: 'trips.txt', countKey: 'tripAssignmentCount', singular: 'assignment', plural: 'assignments' },
    { name: 'Calendar', target: 'calendar.txt', countKey: 'calendarCount', singular: 'service', plural: 'services' },
  ];

  const GTFS_DESCRIPTIONS = {
    'agency.txt': { desc: 'Operator details', singular: 'agency', plural: 'agencies' },
    'stops.txt': { desc: 'Boarding locations', singular: 'stop', plural: 'stops' },
    'routes.txt': { desc: 'Bus routes', singular: 'route', plural: 'routes' },
    'trips.txt': { desc: 'Scheduled journeys', singular: 'trip', plural: 'trips' },
    'stop_times.txt': { desc: 'Arrivals and departures', singular: 'entry', plural: 'entries' },
    'calendar.txt': { desc: 'Weekly service patterns', singular: 'service', plural: 'services' },
    'calendar_dates.txt': { desc: 'Added and removed dates', singular: 'date', plural: 'dates' },
  };

  // Used until /api/health answers; the server is the source of truth.
  const DEFAULT_LIMITS = { dataRows: 10000, trips: 128, cells: 150000, cellCharacters: 4096 };
  const MAX_WARNINGS_SHOWN = 20;
  const MAX_OVERVIEW_ROWS = 20;

  const state = {
    step: 1, // 1=Import, 2=Review, 3=Validate & Fix, 4=Export
    validateSubView: 'issues', // 'issues' | 'editor' | 'passed'
    exportSubView: 'review', // 'review' | 'complete'
    busy: false,
    errorBanner: null,
    serverHealth: {
      ok: true,
      engineReady: true,
      samples: { 'Demo.xlsx': true, 'Example.xlsx': true, 'Network.xlsx': true },
      maxUploadBytes: 8 * 1024 * 1024,
      limits: DEFAULT_LIMITS,
    },

    filename: null,
    originalWorkbook: null,
    workbook: null,
    sheetOrder: [],
    issues: [],
    warnings: [], // nonblocking; null when the server could not compute them
    valid: false,
    summary: null,
    gtfsPreview: null,

    reviewSheet: 'Times',
    activeSheet: 'Times',
    selectedCell: null, // { sheet, rowIdx, colIdx }
    changes: new Map(), // key: "Sheet!A1" -> { sheet, cell, rowIdx, colIdx, originalValue, newValue }
    showChangesPanel: false,
    savedEdits: '', // signature of the edits in the last corrected .xlsx download

    lastDownload: null, // { filename, bytes, timestamp }
  };

  // DOM References
  const elPageTitle = document.getElementById('page-title');
  const elSummaryBar = document.getElementById('workbook-summary-bar');
  const elGlobalAlert = document.getElementById('global-alert');
  const elPrimary = document.getElementById('primary-panel');
  const elSidebar = document.getElementById('sidebar-panel');
  const elBtnBack = document.getElementById('btn-back');
  const elBtnNext = document.getElementById('btn-next');
  const elBottomStatus = document.getElementById('bottom-nav-status');
  const elFileInput = document.getElementById('hidden-file-input');
  const elModePill = document.getElementById('local-mode-pill');
  const elModeText = document.getElementById('local-mode-text');
  const elDiscardDialog = document.getElementById('discard-dialog');
  const elDiscardText = document.getElementById('discard-dialog-text');
  const elDiscardSave = document.getElementById('discard-dialog-save');
  const stepButtons = Array.from(document.querySelectorAll('.step-item'));

  // ---------------------------------------------------------------------------
  // Utility helpers
  // ---------------------------------------------------------------------------
  function colIndexToLetters(colIdx) {
    let n = colIdx + 1;
    let out = '';
    while (n > 0) {
      const rem = (n - 1) % 26;
      out = String.fromCharCode(65 + rem) + out;
      n = Math.floor((n - 1) / 26);
    }
    return out;
  }

  function parseCellRef(cellRef) {
    if (!cellRef || typeof cellRef !== 'string') return null;
    const match = /^([A-Za-z]+)([0-9]+)$/.exec(cellRef.trim());
    if (!match) return null;
    const letters = match[1].toUpperCase();
    const rowNum = parseInt(match[2], 10);
    if (!Number.isFinite(rowNum) || rowNum < 1) return null;
    let colNum = 0;
    for (let i = 0; i < letters.length; i += 1) {
      colNum = colNum * 26 + (letters.charCodeAt(i) - 64);
    }
    return { rowIdx: rowNum - 1, colIdx: colNum - 1 };
  }

  function formatCellRef(rowIdx, colIdx) {
    return `${colIndexToLetters(colIdx)}${rowIdx + 1}`;
  }

  function changeKey(sheet, cell) {
    return `${sheet}!${cell}`;
  }

  function cloneWorkbook(book) {
    const out = {};
    for (const [k, rows] of Object.entries(book)) {
      out[k] = rows.map((row) => row.slice());
    }
    return out;
  }

  function pluralize(count, singular, plural) {
    return `${count} ${count === 1 ? singular : plural}`;
  }

  function formatBytes(bytes) {
    if (typeof bytes !== 'number' || !Number.isFinite(bytes)) return '';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${Number((bytes / (1024 * 1024)).toFixed(1))} MB`;
  }

  function formatServiceDate(raw) {
    if (!raw || !/^\d{8}$/.test(raw)) return raw || '—';
    const year = Number(raw.slice(0, 4));
    const month = Number(raw.slice(4, 6)) - 1;
    const day = Number(raw.slice(6, 8));
    const dt = new Date(Date.UTC(year, month, day));
    if (Number.isNaN(dt.getTime())) return raw;
    return dt.toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'long',
      year: 'numeric',
      timeZone: 'UTC',
    });
  }

  function formatDateList(dates) {
    if (!Array.isArray(dates) || dates.length === 0) return '—';
    if (dates.length === 1) return formatServiceDate(dates[0]);
    if (dates.length === 2) return `${formatServiceDate(dates[0])}, ${formatServiceDate(dates[1])}`;
    return `${formatServiceDate(dates[0])} (+${dates.length - 1} more)`;
  }

  // Several routes or services, or a weekly calendar: one route name and a date list no longer describe the feed.
  function isNetwork(s) {
    return s.routeCount > 1 || s.calendarCount > 0 || (s.services || []).length > 1;
  }

  function routeLabel(s) {
    if (s.routeCount > 1) return pluralize(s.routeCount, 'route', 'routes');
    return s.routeShortName ? `Route ${s.routeShortName}` : '';
  }

  function serviceLabel(s) {
    if (!s.calendarCount || !s.servicePeriod) return formatDateList(s.serviceDates);
    const [start, end] = s.servicePeriod.map(formatServiceDate);
    return start === end ? start : `${start} – ${end}`;
  }

  function formatWeekdays(weekdays) {
    if (!weekdays) return 'Listed dates only';
    const runs = [];
    weekdays.forEach((on, i) => {
      if (!on) return;
      if (i > 0 && weekdays[i - 1]) runs[runs.length - 1][1] = i;
      else runs.push([i, i]);
    });
    if (runs.length === 0) return 'No weekdays';
    return runs
      .map(([a, b]) => (a === b ? DAY_NAMES[a] : `${DAY_NAMES[a]}${b === a + 1 ? ', ' : '–'}${DAY_NAMES[b]}`))
      .join(', ');
  }

  const ISSUE_TITLES = {
    duplicate_route: 'Duplicate route ID',
    exception_type: 'Invalid exception type',
    removed_date: 'Removed date without a calendar',
    unknown_trip: 'Unknown trip',
    duplicate_trip: 'Duplicate trip',
    missing_trip: 'Trip without a route and service',
    unknown_route: 'Unknown route ID',
    unknown_service: 'Unknown service ID',
    duplicate_service: 'Duplicate service ID',
    weekday: 'Invalid weekday value',
    date_range: 'End date before start date',
    no_service_days: 'Service never runs',
    trip_stops: 'Trip serves too few stops',
  };

  function humanIssueTitle(issue) {
    const code = (issue.code || '').toLowerCase();
    if (Object.hasOwn(ISSUE_TITLES, code)) return ISSUE_TITLES[code];
    if (code === 'date' && issue.sheet === 'Calendar') return 'Invalid calendar date';
    if (code === 'chronology' || code.includes('order') || code.includes('chron') || code.includes('before')) {
      return 'Arrival before previous departure';
    }
    if (code === 'unknown_stop' || code.includes('stop_id') || code.includes('unknown_stop')) {
      return 'Unknown stop ID';
    }
    if (code === 'stop_name') return 'Stop name mismatch';
    if (code === 'duplicate_stop') return 'Duplicate stop ID';
    if (code === 'missing_stop') return 'Missing stop in Times';
    if (code === 'time') return 'Invalid time format';
    if (code === 'coordinate') return 'Invalid stop coordinates';
    if (code === 'date') return 'Invalid service date';
    if (code === 'duplicate_date') return 'Duplicate service date';
    if (code === 'service_id') return 'Inconsistent service ID';
    if (code === 'route_type') return 'Unsupported route type';
    if (code === 'header') return 'Invalid column header';
    if (code === 'url') return 'Invalid agency URL';
    if (code === 'timezone') return 'Invalid timezone';
    if (code === 'id_whitespace') return 'Whitespace in ID';
    if (code === 'required') return 'Required value missing';
    if (code === 'row_count') return 'Invalid row count';
    if (code === 'extra_column') return 'Unexpected column';
    if (code) {
      return code
        .replace(/[_-]+/g, ' ')
        .replace(/\b\w/g, (m) => m.toUpperCase());
    }
    return 'Validation error';
  }

  function getSheetList() {
    if (!state.workbook) return [];
    const present = Object.keys(state.workbook);
    const ordered = [...EXPECTED_SHEETS, ...OPTIONAL_SHEETS].filter((s) => present.includes(s));
    for (const s of present) {
      if (!ordered.includes(s)) ordered.push(s);
    }
    return ordered;
  }

  function getSheetDimensions(sheetName) {
    const rows = (state.workbook && state.workbook[sheetName]) || [];
    let maxCols = 0;
    for (const row of rows) {
      if (row.length > maxCols) maxCols = row.length;
    }
    for (const issue of state.issues) {
      if (issue.sheet === sheetName) {
        const pos = parseCellRef(issue.cell);
        if (pos && pos.colIdx + 1 > maxCols) maxCols = pos.colIdx + 1;
      }
    }
    return { rowCount: rows.length, colCount: Math.max(maxCols, 1) };
  }

  function getCellValue(book, sheet, rowIdx, colIdx) {
    if (!book || !book[sheet] || !book[sheet][rowIdx]) return '';
    const v = book[sheet][rowIdx][colIdx];
    return v === undefined || v === null ? '' : String(v);
  }

  function setCellValue(book, sheet, rowIdx, colIdx, value) {
    if (!book[sheet]) book[sheet] = [];
    while (book[sheet].length <= rowIdx) {
      book[sheet].push([]);
    }
    const row = book[sheet][rowIdx];
    while (row.length <= colIdx) {
      row.push('');
    }
    row[colIdx] = value;
  }

  function getIssuesForCell(sheet, cellRef) {
    const upper = cellRef.toUpperCase();
    return state.issues.filter(
      (i) => i.sheet === sheet && String(i.cell || '').toUpperCase() === upper
    );
  }

  function getWarningsForCell(sheet, cellRef) {
    return (state.warnings || []).filter((w) => w.sheet === sheet && w.cell === cellRef);
  }

  function getIssuesForSheet(sheet) {
    return state.issues.filter((i) => i.sheet === sheet);
  }

  function getChangesForSheet(sheet) {
    let count = 0;
    for (const ch of state.changes.values()) {
      if (ch.sheet === sheet) count += 1;
    }
    return count;
  }

  // IDs already defined in another sheet that would be valid in this cell.
  function getReferenceMatches(sheet, rowIdx, colIdx) {
    if (!state.workbook || rowIdx < 1) return null;
    const rowsOf = (name) => (state.workbook[name] || []).slice(1);
    const collect = (source, pairs, wantedName = '') => {
      const options = new Map();
      for (const [rawId, rawName] of pairs) {
        const id = (rawId || '').trim();
        const name = (rawName || '').trim();
        if (!id || options.has(id)) continue;
        options.set(id, { id, name, recommended: Boolean(wantedName) && name.toLowerCase() === wantedName });
      }
      const list = [...options.values()].sort((x, y) => Number(y.recommended) - Number(x.recommended));
      return list.length > 0 ? { source, options: list } : null;
    };

    if (sheet === 'Times' && colIdx === 0) {
      const stopName = getCellValue(state.workbook, 'Times', rowIdx, 1).trim().toLowerCase();
      return collect('Stops sheet', rowsOf('Stops'), stopName);
    }
    if (sheet === 'Trips' && colIdx === 0) {
      const assigned = new Set(rowsOf('Trips').map((row) => row[0]));
      const header = (state.workbook.Times || [])[0] || [];
      return collect('unassigned Times trips', header.slice(2).filter((t) => !assigned.has(t)).map((t) => [t, '']));
    }
    if (sheet === 'Trips' && colIdx === 1) {
      return collect('Routes sheet', rowsOf('Routes').map((row) => [row[0], row[1] ? `Route ${row[1]}` : '']));
    }
    if (sheet === 'Trips' && colIdx === 2) {
      return collect('Calendar and Service dates', [...rowsOf('Calendar'), ...rowsOf('Service dates')].map((row) => [row[0], '']));
    }
    return null;
  }

  // Times table for previews: skipped stops are spelled out, and trips show their route and service.
  function timesTable(className, bodyRows) {
    const header = ((state.workbook && state.workbook.Times) || [])[0] || [];
    // Skip the Stop ID column to keep the preview compact.
    const cols = header.map((_, i) => i).slice(header.length > 2 ? 1 : 0);
    const routeNames = new Map(((state.workbook && state.workbook.Routes) || []).slice(1).map((row) => [row[0], row[1]]));
    const assignments = new Map(((state.workbook && state.workbook.Trips) || []).slice(1).map((row) => [row[0], row]));
    return el('table', { className }, [
      el(
        'thead',
        {},
        el(
          'tr',
          {},
          cols.map((ci) => {
            const trip = ci >= 2 ? assignments.get(header[ci]) : null;
            return el('th', { scope: 'col' }, [
              header[ci] || '',
              trip
                ? el('span', {
                    className: 'trip-assignment',
                    text: `Route ${routeNames.get(trip[1]) || trip[1] || '—'} · ${trip[2] || '—'}`,
                  })
                : null,
            ]);
          })
        )
      ),
      el(
        'tbody',
        {},
        bodyRows.map((row) =>
          el(
            'tr',
            {},
            cols.map((ci) =>
              ci >= 2 && row[ci] === SKIPPED_STOP
                ? el('td', { className: 'skipped-stop', text: 'skips' })
                : el('td', { text: row[ci] || '—' })
            )
          )
        )
      ),
    ]);
  }

  function overviewTable(caption, headers, rows) {
    const hiddenCount = rows.length - MAX_OVERVIEW_ROWS;
    return [
      el('div', { className: 'light-table-wrap' }, [
        el('table', { className: 'light-table' }, [
          el('caption', { className: 'sr-only', text: caption }),
          el('thead', {}, el('tr', {}, headers.map((h) => el('th', { scope: 'col', text: h })))),
          el(
            'tbody',
            {},
            rows.slice(0, MAX_OVERVIEW_ROWS).map((row) => el('tr', {}, row.map((text) => el('td', { text: String(text) }))))
          ),
        ]),
      ]),
      hiddenCount > 0 ? el('p', { className: 'issue-msg', text: `And ${hiddenCount} more.` }) : null,
    ];
  }

  function networkOverview() {
    const s = state.summary;
    if (!isNetwork(s)) return null;
    return el('section', { className: 'sample-strip network-overview', 'aria-labelledby': 'network-title' }, [
      el('h2', { className: 'section-kicker', id: 'network-title', text: 'ROUTES AND SERVICES' }),
      ...overviewTable(
        'Trips per route',
        ['Route', 'Route ID', 'Trips'],
        s.routes.map((route) => [route.shortName || '—', route.id || '—', route.tripCount])
      ),
      ...overviewTable(
        'Days, period and trips per service',
        ['Service', 'Runs on', 'Period', 'Added', 'Removed', 'Trips'],
        s.services.map((service) => [
          service.id || '—',
          formatWeekdays(service.weekdays),
          service.weekdays ? `${formatServiceDate(service.startDate)} – ${formatServiceDate(service.endDate)}` : '—',
          service.addedDates,
          service.removedDates,
          service.tripCount,
        ])
      ),
    ]);
  }

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, val] of Object.entries(props)) {
      if (val === undefined || val === null) continue;
      if (key === 'className') {
        node.className = val;
      } else if (key === 'text') {
        node.textContent = val;
      } else if (key === 'dataset') {
        for (const [dk, dv] of Object.entries(val)) {
          node.dataset[dk] = dv;
        }
      } else if (key.startsWith('on') && typeof val === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), val);
      } else if (key in node && key !== 'list') {
        node[key] = val;
      } else {
        node.setAttribute(key, String(val));
      }
    }
    const list = Array.isArray(children) ? children : [children];
    for (const child of list) {
      if (child === null || child === undefined || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') {
        node.appendChild(document.createTextNode(String(child)));
      } else {
        node.appendChild(child);
      }
    }
    return node;
  }

  // ---------------------------------------------------------------------------
  // Unsaved work protection
  // ---------------------------------------------------------------------------
  function editsSignature() {
    return JSON.stringify(Array.from(state.changes.values(), (c) => [c.sheet, c.cell, c.newValue]).sort());
  }

  function hasUnsavedEdits() {
    return state.changes.size > 0 && editsSignature() !== state.savedEdits;
  }

  function hasUnappliedInput() {
    const input = document.getElementById('cell-editor-input');
    return Boolean(input && input.value !== input.defaultValue);
  }

  // Resolves true when it is fine to drop the current edits.
  function confirmDiscard() {
    const unsaved = hasUnsavedEdits();
    const unapplied = hasUnappliedInput();
    if (!unsaved && !unapplied) return Promise.resolve(true);
    if (elDiscardDialog.open) return Promise.resolve(false);

    const lines = [];
    if (unsaved) {
      lines.push(
        `${pluralize(state.changes.size, 'edit', 'edits')} in ${state.filename} ${state.changes.size === 1 ? 'is' : 'are'} not saved as a corrected .xlsx.`
      );
    }
    if (unapplied) lines.push('The value you typed but did not apply will be lost.');
    elDiscardText.textContent = lines.join(' ');
    elDiscardSave.hidden = !unsaved;
    elDiscardDialog.returnValue = '';
    return new Promise((resolve) => {
      elDiscardDialog.addEventListener(
        'close',
        async () => {
          const choice = elDiscardDialog.returnValue;
          resolve(choice === 'save' ? await downloadCorrectedXlsx() : choice === 'discard');
        },
        { once: true }
      );
      elDiscardDialog.showModal();
    });
  }

  function saveBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  // ---------------------------------------------------------------------------
  // API Calls
  // ---------------------------------------------------------------------------
  async function checkHealth() {
    try {
      const res = await fetch('/api/health', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      state.serverHealth = {
        ok: true,
        engineReady: Boolean(data.engineReady),
        engineError: data.engineError || null,
        samples: data.samples || {},
        maxUploadBytes: data.maxUploadBytes || state.serverHealth.maxUploadBytes,
        limits: { ...DEFAULT_LIMITS, ...data.limits },
      };
      elModePill.classList.toggle('is-warning', !data.engineReady);
      elModeText.textContent = data.engineReady ? 'Local mode' : 'Engine unavailable';
      if (!data.engineReady && data.engineError) {
        state.errorBanner = data.engineError;
      }
    } catch (_err) {
      state.serverHealth.ok = false;
      elModePill.classList.add('is-warning');
      elModeText.textContent = 'Server offline';
    }
    render();
  }

  async function loadSampleWorkbook(sampleName) {
    if (state.busy || !(await confirmDiscard())) return;
    state.busy = true;
    state.errorBanner = null;
    render();
    try {
      const res = await fetch('/api/load-sample', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sample: sampleName }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Failed to load ${sampleName} (HTTP ${res.status}).`);
      }
      hydrateLoadedWorkbook(data);
    } catch (err) {
      state.errorBanner = err.message || 'Unable to load sample workbook.';
    } finally {
      state.busy = false;
      render();
    }
  }

  async function uploadWorkbookFile(file) {
    if (state.busy || !file) return;
    if (!file.name.toLowerCase().endsWith('.xlsx')) {
      state.errorBanner = 'Please select an Excel .xlsx workbook file.';
      render();
      return;
    }
    if (file.size > state.serverHealth.maxUploadBytes) {
      state.errorBanner = `File is too large (${formatBytes(file.size)}). Maximum allowed size is ${formatBytes(state.serverHealth.maxUploadBytes)}.`;
      render();
      return;
    }
    if (file.size === 0) {
      state.errorBanner = 'This file is empty. Choose an .xlsx workbook with data.';
      render();
      return;
    }
    if (!(await confirmDiscard())) return;

    state.busy = true;
    state.errorBanner = null;
    render();
    try {
      const buf = await file.arrayBuffer();
      const res = await fetch('/api/parse', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          'X-Filename': encodeURIComponent(file.name),
        },
        body: buf,
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Unable to parse workbook (HTTP ${res.status}).`);
      }
      hydrateLoadedWorkbook(data);
    } catch (err) {
      state.errorBanner = err.message || 'Unable to parse uploaded workbook.';
    } finally {
      state.busy = false;
      render();
    }
  }

  function hydrateLoadedWorkbook(data) {
    state.filename = data.filename || 'workbook.xlsx';
    state.originalWorkbook = cloneWorkbook(data.workbook);
    state.workbook = cloneWorkbook(data.workbook);
    state.sheetOrder = Array.isArray(data.sheetOrder) ? data.sheetOrder : Object.keys(data.workbook);
    state.issues = Array.isArray(data.issues) ? data.issues : [];
    state.warnings = Array.isArray(data.warnings) ? data.warnings : null;
    state.valid = Boolean(data.valid) && state.issues.length === 0;
    state.summary = data.summary || null;
    state.gtfsPreview = data.gtfsPreview || null;
    state.changes = new Map();
    state.savedEdits = '';
    state.showChangesPanel = false;
    state.lastDownload = null;
    state.reviewSheet = state.workbook.Times ? 'Times' : getSheetList()[0] || 'Agency';
    state.activeSheet = state.issues[0]?.sheet || state.reviewSheet;
    state.selectedCell = null;
    state.step = 2;
    state.validateSubView = state.issues.length > 0 ? 'issues' : 'passed';
    state.exportSubView = 'review';
    state.errorBanner = null;
    resetComparison();
  }

  async function runValidation({ targetSubView = null } = {}) {
    if (state.busy || !state.workbook) return false;
    state.busy = true;
    state.errorBanner = null;
    render();
    try {
      const res = await fetch('/api/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workbook: state.workbook, filename: state.filename }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Validation failed (HTTP ${res.status}).`);
      }
      state.issues = Array.isArray(data.issues) ? data.issues : [];
      state.warnings = Array.isArray(data.warnings) ? data.warnings : null;
      state.valid = Boolean(data.valid) && state.issues.length === 0;
      state.summary = data.summary || state.summary;
      state.gtfsPreview = data.gtfsPreview || null;
      if (targetSubView) {
        state.validateSubView = targetSubView;
      } else if (state.step === 3 && state.validateSubView === 'issues' && state.valid) {
        state.validateSubView = 'passed';
      }
      return true;
    } catch (err) {
      state.errorBanner = err.message || 'Unable to validate workbook.';
      return false;
    } finally {
      state.busy = false;
      render();
    }
  }

  async function applyCellEdit(sheet, rowIdx, colIdx, newValue) {
    if (!state.workbook || state.busy) return;
    const cellRef = formatCellRef(rowIdx, colIdx);
    const originalVal = getCellValue(state.originalWorkbook, sheet, rowIdx, colIdx);
    const cleanVal = String(newValue);

    invalidateComparison();
    setCellValue(state.workbook, sheet, rowIdx, colIdx, cleanVal);
    const key = changeKey(sheet, cellRef);
    if (cleanVal === originalVal) {
      state.changes.delete(key);
    } else {
      state.changes.set(key, {
        sheet,
        cell: cellRef,
        rowIdx,
        colIdx,
        originalValue: originalVal,
        newValue: cleanVal,
      });
    }

    state.activeSheet = sheet;
    state.selectedCell = { sheet, rowIdx, colIdx };
    focusTarget = `[data-sheet="${sheet}"][data-cell="${cellRef}"]`;
    await runValidation({ targetSubView: 'editor' });
  }

  async function revertSingleChange(key) {
    const ch = state.changes.get(key);
    if (!ch || !state.workbook) return;
    await applyCellEdit(ch.sheet, ch.rowIdx, ch.colIdx, ch.originalValue);
  }

  async function revertAllChanges() {
    if (!state.originalWorkbook || state.busy || !(await confirmDiscard())) return;
    state.workbook = cloneWorkbook(state.originalWorkbook);
    state.changes.clear();
    invalidateComparison();
    await runValidation({ targetSubView: 'editor' });
  }

  async function downloadGtfsZip() {
    if (state.busy || !state.workbook) return;
    if (!state.valid || state.issues.length > 0) {
      state.errorBanner = 'Export is blocked until all validation errors are resolved.';
      render();
      return;
    }
    state.busy = true;
    state.errorBanner = null;
    render();
    try {
      const res = await fetch('/api/export', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workbook: state.workbook, filename: state.filename }),
      });
      if (!res.ok) {
        let errMsg = `Export failed (HTTP ${res.status}).`;
        try {
          const errJson = await res.json();
          if (errJson.error) errMsg = errJson.error;
          if (Array.isArray(errJson.issues)) {
            state.issues = errJson.issues;
            state.valid = errJson.issues.length === 0;
          }
        } catch (_ignored) {
          // keep default message
        }
        throw new Error(errMsg);
      }

      const blob = await res.blob();
      const headerName = res.headers.get('X-GTFS-Filename');
      const fallbackName = (state.summary && state.summary.zipFilename) || 'transitlens-gtfs.zip';
      const zipFilename = headerName || fallbackName;

      saveBlob(blob, zipFilename);

      state.lastDownload = {
        filename: zipFilename,
        bytes: blob.size,
        timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
      };
      state.exportSubView = 'complete';
    } catch (err) {
      state.errorBanner = err.message || 'Unable to export GTFS ZIP.';
    } finally {
      state.busy = false;
      render();
    }
  }

  async function downloadCorrectedXlsx() {
    if (state.busy || !state.workbook) return false;
    const signature = editsSignature();
    state.busy = true;
    state.errorBanner = null;
    render();
    try {
      const res = await fetch('/api/export-xlsx', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workbook: state.workbook, filename: state.filename }),
      });
      if (!res.ok) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error || `Corrected workbook download failed (HTTP ${res.status}).`);
      }
      saveBlob(await res.blob(), res.headers.get('X-Workbook-Filename') || 'workbook-corrected.xlsx');
      state.savedEdits = signature;
      return true;
    } catch (err) {
      state.errorBanner = err.message || 'Unable to download the corrected workbook.';
      return false;
    } finally {
      state.busy = false;
      render();
    }
  }

  async function resetAll() {
    if (state.busy || !(await confirmDiscard())) return;
    state.step = 1;
    state.validateSubView = 'issues';
    state.exportSubView = 'review';
    state.errorBanner = null;
    state.filename = null;
    state.originalWorkbook = null;
    state.workbook = null;
    state.sheetOrder = [];
    state.issues = [];
    state.warnings = [];
    state.valid = false;
    state.summary = null;
    state.gtfsPreview = null;
    state.selectedCell = null;
    state.changes.clear();
    state.savedEdits = '';
    state.showChangesPanel = false;
    state.lastDownload = null;
    elFileInput.value = '';
    resetComparison();
    render();
  }

  function focusIssue(issue) {
    if (!issue) return;
    const sheet = state.workbook && state.workbook[issue.sheet] ? issue.sheet : getSheetList()[0];
    const pos = parseCellRef(issue.cell) || { rowIdx: 0, colIdx: 0 };
    state.activeSheet = sheet;
    state.selectedCell = { sheet, rowIdx: pos.rowIdx, colIdx: pos.colIdx };
    state.validateSubView = 'editor';
    state.step = 3;
    focusTarget = '#cell-editor-input';
    render();
  }

  function focusFirstAvailableCell() {
    if (state.issues.length > 0) {
      focusIssue(state.issues[0]);
      return;
    }
    const sheet = state.workbook && state.workbook[state.activeSheet] ? state.activeSheet : getSheetList()[0];
    state.activeSheet = sheet;
    state.selectedCell = { sheet, rowIdx: 1, colIdx: 0 };
    state.validateSubView = 'editor';
    state.step = 3;
    focusTarget = '#cell-editor-input';
    render();
  }

  // ---------------------------------------------------------------------------
  // Rendering — Header / Step Nav / Summary Bar
  // ---------------------------------------------------------------------------
  function renderStepNav() {
    const hasBook = Boolean(state.workbook);
    const canExport = hasBook && state.valid && state.issues.length === 0;

    stepButtons.forEach((btn) => {
      const stepNum = Number(btn.dataset.step);
      let enabled = false;
      if (stepNum === 1) enabled = true;
      if (stepNum === 2 || stepNum === 3) enabled = hasBook;
      if (stepNum === 4) enabled = canExport;

      btn.disabled = !enabled || state.busy;
      btn.classList.toggle('is-active', state.step === stepNum);
      btn.classList.toggle('is-completed', stepNum < state.step && enabled);
      if (state.step === stepNum) {
        btn.setAttribute('aria-current', 'step');
      } else {
        btn.removeAttribute('aria-current');
      }
    });
  }

  function renderSummaryBar() {
    elSummaryBar.replaceChildren();
    if (!state.workbook || !state.summary) {
      elSummaryBar.appendChild(
        el('span', {
          text: 'Upload a local .xlsx timetable or start with a sample workbook. All processing runs on this computer.',
        })
      );
      return;
    }

    const s = state.summary;
    const parts = [
      el('span', { className: 'summary-chip', text: state.filename }),
      el('span', {
        text: routeLabel(s) || 'Route —',
      }),
      el('span', { className: 'summary-sep', text: '·', 'aria-hidden': 'true' }),
      el('span', {
        text: serviceLabel(s),
      }),
      el('span', { className: 'summary-sep', text: '·', 'aria-hidden': 'true' }),
      el('span', {
        text: `${pluralize(s.sheetCount, 'sheet', 'sheets')}, ${pluralize(s.tripCount, 'trip', 'trips')}, ${pluralize(s.stopCount, 'stop', 'stops')}`,
      }),
    ];

    if (state.changes.size > 0) {
      parts.push(
        el('span', {
          className: `summary-chip ${hasUnsavedEdits() ? 'is-warning' : 'is-ok'}`,
          text: `${pluralize(state.changes.size, 'edit', 'edits')} ${hasUnsavedEdits() ? 'not saved' : 'saved as .xlsx'}`,
        })
      );
    }

    if (state.step >= 3) {
      parts.push(
        el('span', {
          className: `summary-chip ${state.issues.length > 0 ? 'is-error' : 'is-ok'}`,
          text:
            state.issues.length > 0
              ? pluralize(state.issues.length, 'error', 'errors')
              : 'Built-in checks passed',
        })
      );
      if (state.warnings && state.warnings.length > 0) {
        parts.push(
          el('span', {
            className: 'summary-chip is-warning',
            text: pluralize(state.warnings.length, 'warning', 'warnings'),
          })
        );
      }
    }

    parts.forEach((node) => elSummaryBar.appendChild(node));
  }

  function renderAlert() {
    if (!state.errorBanner) {
      elGlobalAlert.hidden = true;
      elGlobalAlert.textContent = '';
      return;
    }
    elGlobalAlert.hidden = false;
    elGlobalAlert.textContent = state.errorBanner;
  }

  function correctedXlsxButton(className = 'btn btn-secondary btn-sm') {
    return el('button', {
      type: 'button',
      className,
      disabled: state.busy,
      text: 'Download corrected .xlsx',
      onClick: () => downloadCorrectedXlsx(),
    });
  }

  function warningsBox() {
    if (state.warnings === null) {
      return el('p', { className: 'disclaimer-box', text: 'Plausibility warnings are unavailable for this workbook. Export is not affected.' });
    }
    if (state.warnings.length === 0) return null;
    const shown = state.warnings.slice(0, MAX_WARNINGS_SHOWN);
    const hiddenCount = state.warnings.length - shown.length;
    return el('section', { className: 'warnings-box', 'aria-labelledby': 'warnings-title' }, [
      el('h2', {
        className: 'warnings-title',
        id: 'warnings-title',
        text: pluralize(state.warnings.length, 'warning', 'warnings'),
      }),
      el('p', { className: 'issue-msg', text: 'These values are allowed but look unusual. They do not block export.' }),
      el(
        'ul',
        { className: 'changes-list' },
        shown.map((w) =>
          el('li', { className: 'change-item' }, [
            el('span', { className: 'change-ref', text: `${w.sheet}!${w.cell}` }),
            el('span', { className: 'warning-msg', text: w.message }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              text: 'Inspect',
              'aria-label': `Inspect ${w.sheet}!${w.cell}`,
              onClick: () => focusIssue(w),
            }),
          ])
        )
      ),
      hiddenCount > 0 ? el('p', { className: 'issue-msg', text: `And ${hiddenCount} more.` }) : null,
    ]);
  }

  // ---------------------------------------------------------------------------
  // Step 01: Import Excel
  // ---------------------------------------------------------------------------
  function renderStep1() {
    elPageTitle.textContent = 'Import an Excel timetable workbook';

    const dropzone = el('div', { className: 'dropzone', id: 'dropzone' }, [
      el('div', { className: 'xlsx-badge', text: 'XLSX' }),
      el('h2', { className: 'dropzone-title', text: 'Drop an .xlsx workbook here or browse your files' }),
      el('p', {
        className: 'dropzone-desc',
        text: '5 required sheets: Agency, Stops, Routes, Service dates, and Times. Trips and Calendar are optional. Processed on this computer only.',
      }),
      el('div', { className: 'dropzone-actions' }, [
        el('button', {
          type: 'button',
          className: 'btn btn-primary',
          id: 'btn-choose-file',
          disabled: state.busy,
          text: state.busy ? 'Reading workbook…' : 'Choose .xlsx file',
          onClick: () => elFileInput.click(),
        }),
        el('button', {
          type: 'button',
          className: 'btn btn-secondary',
          id: 'btn-use-demo',
          disabled: state.busy,
          text: 'Use Demo.xlsx',
          onClick: () => loadSampleWorkbook('Demo.xlsx'),
        }),
      ]),
    ]);

    const onDragOver = (ev) => {
      ev.preventDefault();
      dropzone.classList.add('is-dragover');
    };
    const onDragLeave = () => {
      dropzone.classList.remove('is-dragover');
    };
    const onDrop = (ev) => {
      ev.preventDefault();
      dropzone.classList.remove('is-dragover');
      const file = ev.dataTransfer && ev.dataTransfer.files && ev.dataTransfer.files[0];
      if (file) uploadWorkbookFile(file);
    };
    dropzone.addEventListener('dragenter', onDragOver);
    dropzone.addEventListener('dragover', onDragOver);
    dropzone.addEventListener('dragleave', onDragLeave);
    dropzone.addEventListener('drop', onDrop);

    const sampleStrip = el('div', { className: 'sample-strip' }, [
      el('div', { className: 'section-kicker', text: 'Local sample workbooks' }),
      el('div', { className: 'sample-row' }, [
        el('div', { className: 'sample-info' }, [
          el('span', { className: 'sample-title', text: 'Demo.xlsx' }),
          el('span', {
            className: 'sample-meta',
            text: 'Route 07 timetable with 2 deliberate validation errors to practice fixing.',
          }),
        ]),
        el('div', { className: 'sample-buttons' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            disabled: state.busy,
            text: 'Load Demo.xlsx',
            onClick: () => loadSampleWorkbook('Demo.xlsx'),
          }),
          el('a', {
            className: 'btn btn-secondary btn-sm',
            href: '/Demo.xlsx',
            download: 'Demo.xlsx',
            text: 'Download .xlsx',
          }),
        ]),
      ]),
      el('div', { className: 'sample-row' }, [
        el('div', { className: 'sample-info' }, [
          el('span', { className: 'sample-title', text: 'Example.xlsx' }),
          el('span', {
            className: 'sample-meta',
            text: 'Valid reference workbook that passes built-in checks and exports directly.',
          }),
        ]),
        el('div', { className: 'sample-buttons' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            id: 'btn-use-example',
            disabled: state.busy,
            text: 'Load Example.xlsx',
            onClick: () => loadSampleWorkbook('Example.xlsx'),
          }),
          el('a', {
            className: 'btn btn-secondary btn-sm',
            href: '/Example.xlsx',
            download: 'Example.xlsx',
            text: 'Download .xlsx',
          }),
        ]),
      ]),
      el('div', { className: 'sample-row' }, [
        el('div', { className: 'sample-info' }, [
          el('span', { className: 'sample-title', text: 'Network.xlsx' }),
          el('span', {
            className: 'sample-meta',
            text: 'Valid network with several routes, a weekly calendar with exceptions, skipped stops and a loop.',
          }),
        ]),
        el('div', { className: 'sample-buttons' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            id: 'btn-use-network',
            disabled: state.busy,
            text: 'Load Network.xlsx',
            onClick: () => loadSampleWorkbook('Network.xlsx'),
          }),
          el('a', {
            className: 'btn btn-secondary btn-sm',
            href: '/Network.xlsx',
            download: 'Network.xlsx',
            text: 'Download .xlsx',
          }),
        ]),
      ]),
    ]);

    elPrimary.replaceChildren(dropzone, sampleStrip);

    // Sidebar
    const { maxUploadBytes, limits } = state.serverHealth;
    const sidebarChildren = [
      el('span', { className: 'pill pill-ink', text: 'WORKBOOK CONTRACT' }),
      el('h2', { className: 'sidebar-title', text: '5 required sheets, 2 optional' }),
      el('p', {
        className: 'sidebar-desc',
        text: 'Upload any local .xlsx matching the TransitLens sheet order and header schema.',
      }),
      el('ul', { className: 'kv-list' }, [
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: '1. Agency' }),
          el('span', { className: 'kv-value', text: 'agency.txt' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: '2. Stops' }),
          el('span', { className: 'kv-value', text: 'stops.txt' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: '3. Routes' }),
          el('span', { className: 'kv-value', text: 'routes.txt' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: '4. Service dates' }),
          el('span', { className: 'kv-value', text: 'calendar_dates.txt' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: '5. Times' }),
          el('span', { className: 'kv-value', text: 'trips + stop_times' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Trips (optional)' }),
          el('span', { className: 'kv-value', text: 'route and service per trip' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Calendar (optional)' }),
          el('span', { className: 'kv-value', text: 'calendar.txt' }),
        ]),
      ]),
      el('p', {
        className: 'sidebar-note',
        text: 'Optional sheets go last, in this order. In Times, a hyphen (-) means the trip skips the stop; an empty cell is an error.',
      }),
      el('h2', { className: 'sidebar-title', text: 'Workbook limits' }),
      el(
        'ul',
        { className: 'kv-list', id: 'workbook-limits' },
        [
          ['File size', formatBytes(maxUploadBytes)],
          ['Data rows per sheet', limits.dataRows.toLocaleString('en-GB')],
          ['Trips', limits.trips.toLocaleString('en-GB')],
          ['Cells in total', limits.cells.toLocaleString('en-GB')],
          ['Characters per cell', limits.cellCharacters.toLocaleString('en-GB')],
        ].map(([label, value]) =>
          el('li', { className: 'kv-item' }, [
            el('span', { className: 'kv-label', text: label }),
            el('span', { className: 'kv-value', text: value }),
          ])
        )
      ),
      el('div', {
        className: 'sidebar-note',
        text: 'Localhost only (127.0.0.1). Workbooks stay in memory, except that an optional comparison uses local temporary files and deletes them when it ends.',
      }),
    ];
    elSidebar.replaceChildren(...sidebarChildren);

    // Bottom Nav
    if (state.workbook) {
      elBtnBack.hidden = false;
      elBtnBack.textContent = 'Reset session';
      elBtnBack.disabled = state.busy;
      elBtnBack.onclick = resetAll;

      elBtnNext.textContent = 'Continue to review';
      elBtnNext.disabled = state.busy;
      elBtnNext.onclick = () => {
        state.step = 2;
        render();
      };
      elBottomStatus.textContent = `Loaded: ${state.filename}`;
    } else {
      elBtnBack.hidden = true;
      elBtnNext.textContent = 'Use Demo.xlsx';
      elBtnNext.disabled = state.busy;
      elBtnNext.onclick = () => loadSampleWorkbook('Demo.xlsx');
      elBottomStatus.textContent = 'Choose an .xlsx workbook or click “Use Demo.xlsx” to begin.';
    }
  }

  // ---------------------------------------------------------------------------
  // Step 02: Review sheets
  // ---------------------------------------------------------------------------
  function renderStep2() {
    elPageTitle.textContent = 'Review mapped sheets';
    const s = state.summary;

    const head = el('div', { className: 'section-head' }, [
      el('span', { className: 'section-kicker', text: 'WORKBOOK TO GTFS MAPPING' }),
      el('span', {
        className: 'pill pill-blue',
        text: `${s.mappedSheetCount} of ${s.expectedSheetCount} mapped`,
      }),
    ]);

    const list = el(
      'div',
      { className: 'mapped-list', role: 'group', 'aria-label': 'Mapped sheets' },
      SHEET_MAPPING.filter((item) => state.workbook[item.name]).map((item) => {
        const count = s[item.countKey] ?? 0;
        const isSelected = state.reviewSheet === item.name;
        return el(
          'button',
          {
            type: 'button',
            className: `mapped-row ${isSelected ? 'is-selected' : ''}`,
            'aria-pressed': isSelected ? 'true' : 'false',
            onClick: () => {
              state.reviewSheet = item.name;
              render();
            },
          },
          [
            el('span', { className: 'mapped-sheet-name', text: item.name }),
            el('span', { className: 'mapped-target', text: item.target }),
            el('span', { className: 'mapped-count', text: pluralize(count, item.singular, item.plural) }),
          ]
        );
      })
    );

    // Inline preview of selected sheet (when user inspects Agency/Stops/Routes/Service dates/Times)
    const previewRows = (state.workbook && state.workbook[state.reviewSheet]) || [];
    const previewHeader = previewRows[0] || [];
    const previewBody = previewRows.slice(1, 12);

    const previewSection = el('div', { className: 'sample-strip' }, [
      el('div', { className: 'section-head' }, [
        el('span', { className: 'section-kicker', text: `${state.reviewSheet.toUpperCase()} SHEET PREVIEW` }),
        el('span', {
          className: 'pill pill-neutral',
          text: pluralize(Math.max(0, previewRows.length - 1), 'data row', 'data rows'),
        }),
      ]),
      el('div', { className: 'light-table-wrap' }, [
        el('table', { className: 'light-table' }, [
          el(
            'thead',
            {},
            el(
              'tr',
              {},
              previewHeader.map((h) => el('th', { scope: 'col', text: h || '—' }))
            )
          ),
          el(
            'tbody',
            {},
            previewBody.length > 0
              ? previewBody.map((row) =>
                  el(
                    'tr',
                    {},
                    previewHeader.map((_, ci) => el('td', { text: row[ci] !== undefined && row[ci] !== '' ? row[ci] : '—' }))
                  )
                )
              : [
                  el('tr', {}, [
                    el('td', { colSpan: Math.max(1, previewHeader.length), text: 'No data rows found in this sheet.' }),
                  ]),
                ]
          ),
        ]),
      ]),
    ]);

    elPrimary.replaceChildren(...[head, list, networkOverview(), previewSection].filter(Boolean));

    // Right sidebar: TIMES PREVIEW (matching Figma 3:36)
    const timesRows = (state.workbook && state.workbook.Times) || [];

    elSidebar.replaceChildren(
      el('span', { className: 'pill pill-ink', text: 'TIMES PREVIEW' }),
      el('h2', {
        className: 'sidebar-title',
        text: routeLabel(s) || state.filename,
      }),
      el('p', {
        className: 'sidebar-desc',
        text: `${s.agencyName || 'Agency'} · ${serviceLabel(s)}`,
      }),
      el('div', { className: 'dark-table-wrap' }, [timesTable('dark-table', timesRows.slice(1, 10))]),
      el('div', {
        className: 'sidebar-note',
        text: 'Select any mapped sheet on the left to inspect its parsed rows before running built-in validation.',
      })
    );

    // Bottom Nav
    elBtnBack.hidden = false;
    elBtnBack.textContent = 'Replace workbook';
    elBtnBack.disabled = state.busy;
    elBtnBack.onclick = () => {
      state.step = 1;
      render();
    };

    elBtnNext.textContent = state.busy ? 'Validating…' : 'Validate workbook';
    elBtnNext.disabled = state.busy;
    elBtnNext.onclick = async () => {
      state.step = 3;
      const ok = await runValidation();
      if (ok) {
        state.validateSubView = state.issues.length > 0 ? 'issues' : 'passed';
        render();
      }
    };
    elBottomStatus.textContent = `${s.mappedSheetCount} of ${s.expectedSheetCount} sheets ready to validate.`;
  }

  // ---------------------------------------------------------------------------
  // Step 03: Validate & fix
  // ---------------------------------------------------------------------------
  function renderStep3() {
    if (state.validateSubView === 'issues' && state.issues.length > 0) {
      renderStep3Issues();
    } else if (state.validateSubView === 'passed' && state.issues.length === 0) {
      renderStep3Passed();
    } else {
      renderStep3Editor();
    }
  }

  function renderStep3Issues() {
    elPageTitle.textContent = 'Validation issues found';

    const head = el('div', { className: 'section-head' }, [
      el('span', { className: 'section-kicker', text: 'BLOCKING WORKBOOK ERRORS' }),
      el('span', {
        className: 'pill pill-error',
        text: pluralize(state.issues.length, 'error', 'errors'),
      }),
    ]);

    const issueCards = el(
      'div',
      { className: 'issue-list' },
      state.issues.map((issue) =>
        el('div', { className: 'issue-card' }, [
          el('div', {}, [
            el('span', { className: 'issue-ref', text: `${issue.sheet}!${issue.cell}` }),
            el('h2', { className: 'issue-title', text: humanIssueTitle(issue) }),
            el('p', { className: 'issue-msg', text: issue.message }),
          ]),
          el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'Inspect & fix',
            onClick: () => focusIssue(issue),
          }),
        ])
      )
    );

    const openEditorRow = el('div', { className: 'editor-footer-note' }, [
      el('span', { text: 'You can inspect or edit any cell across all sheets in the workbook editor.' }),
      el('button', {
        type: 'button',
        className: 'btn btn-secondary btn-sm',
        text: 'Open workbook editor',
        onClick: () => focusFirstAvailableCell(),
      }),
    ]);

    elPrimary.replaceChildren(...[head, issueCards, warningsBox(), openEditorRow].filter(Boolean));

    // Sidebar (Figma 3:69)
    elSidebar.replaceChildren(
      el('span', { className: 'pill pill-error-dark', text: 'VALIDATION' }),
      el('h2', { className: 'sidebar-title', text: 'Export blocked' }),
      el('p', {
        className: 'sidebar-desc',
        text: 'Fix every blocking error below before a GTFS ZIP can be generated.',
      }),
      el('ul', { className: 'kv-list' }, [
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Built-in workbook checks' }),
          el('span', { className: 'kv-value', text: pluralize(state.issues.length, 'error', 'errors') }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'External GTFS validator' }),
          el('span', { className: 'kv-value', text: 'Not run' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Edits in this copy' }),
          el('span', { className: 'kv-value', text: String(state.changes.size) }),
        ]),
      ]),
      el('div', {
        className: 'sidebar-note',
        text: 'Corrections edit only your in-memory copy. Your original Excel file on disk is never modified.',
      })
    );

    // Bottom Nav
    elBtnBack.hidden = false;
    elBtnBack.textContent = 'Review sheets';
    elBtnBack.disabled = state.busy;
    elBtnBack.onclick = () => {
      state.step = 2;
      render();
    };

    elBtnNext.textContent = 'Fix first error';
    elBtnNext.disabled = state.busy;
    elBtnNext.onclick = () => focusIssue(state.issues[0]);
    elBottomStatus.textContent = 'Export is blocked until all errors are resolved.';
  }

  function renderStep3Editor() {
    elPageTitle.textContent = state.issues.length > 0 ? 'Validate & fix workbook cells' : 'Review edits and recheck';

    const sheets = getSheetList();
    if (!sheets.includes(state.activeSheet)) {
      state.activeSheet = sheets[0] || 'Times';
    }
    if (!state.selectedCell || state.selectedCell.sheet !== state.activeSheet) {
      const sheetIssue = getIssuesForSheet(state.activeSheet)[0];
      const pos = sheetIssue ? parseCellRef(sheetIssue.cell) : { rowIdx: 1, colIdx: 0 };
      state.selectedCell = {
        sheet: state.activeSheet,
        rowIdx: pos ? pos.rowIdx : 0,
        colIdx: pos ? pos.colIdx : 0,
      };
    }

    const head = el('div', { className: 'section-head' }, [
      el('span', { className: 'section-kicker', text: 'WORKBOOK PREVIEW' }),
      el('div', { className: 'sample-buttons' }, [
        state.changes.size > 0 ? correctedXlsxButton() : null,
        state.changes.size > 0
          ? el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              id: 'btn-toggle-changes',
              text: `${state.showChangesPanel ? 'Hide' : 'Review'} changes (${state.changes.size})`,
              onClick: () => {
                state.showChangesPanel = !state.showChangesPanel;
                render();
              },
            })
          : null,
        state.issues.length > 0
          ? el('span', {
              className: 'pill pill-error',
              text: pluralize(state.issues.length, 'issue left', 'issues left'),
            })
          : el('span', { className: 'pill pill-ok', text: '0 issues' }),
      ]),
    ]);

    const tabs = el(
      'div',
      { className: 'sheet-tabs', role: 'tablist', 'aria-label': 'Workbook sheets' },
      sheets.map((sheetName) => {
        const errCount = getIssuesForSheet(sheetName).length;
        const editCount = getChangesForSheet(sheetName);
        const isActive = sheetName === state.activeSheet;
        return el(
          'button',
          {
            type: 'button',
            role: 'tab',
            'aria-selected': isActive ? 'true' : 'false',
            className: `sheet-tab ${isActive ? 'is-active' : ''}`,
            onClick: () => {
              state.activeSheet = sheetName;
              const firstSheetIssue = getIssuesForSheet(sheetName)[0];
              const pos = firstSheetIssue ? parseCellRef(firstSheetIssue.cell) : { rowIdx: 1, colIdx: 0 };
              state.selectedCell = {
                sheet: sheetName,
                rowIdx: pos ? pos.rowIdx : 0,
                colIdx: pos ? pos.colIdx : 0,
              };
              render();
            },
          },
          [
            sheetName,
            errCount > 0 ? el('span', { className: 'tab-badge tab-badge-err', text: String(errCount) }) : null,
            errCount === 0 && editCount > 0
              ? el('span', { className: 'tab-badge tab-badge-fixed', text: String(editCount) })
              : null,
          ]
        );
      })
    );

    // Spreadsheet grid
    const { rowCount, colCount } = getSheetDimensions(state.activeSheet);
    const colHeadRow = el('tr', {}, [
      el('th', { className: 'col-letter-head', scope: 'col', text: 'Row' }),
      ...Array.from({ length: colCount }, (_, ci) =>
        el('th', { className: 'col-letter-head', scope: 'col', text: colIndexToLetters(ci) })
      ),
    ]);

    const bodyRows = Array.from({ length: rowCount }, (_, ri) => {
      const tr = el('tr', { className: ri === 0 ? 'is-header-row' : '' });
      tr.appendChild(el('th', { className: 'row-num-cell', scope: 'row', text: String(ri + 1) }));

      for (let ci = 0; ci < colCount; ci += 1) {
        const ref = formatCellRef(ri, ci);
        const val = getCellValue(state.workbook, state.activeSheet, ri, ci);
        const cellIssues = getIssuesForCell(state.activeSheet, ref);
        const hasWarning = getWarningsForCell(state.activeSheet, ref).length > 0;
        const isChanged = state.changes.has(changeKey(state.activeSheet, ref));
        const isSelected =
          state.selectedCell &&
          state.selectedCell.sheet === state.activeSheet &&
          state.selectedCell.rowIdx === ri &&
          state.selectedCell.colIdx === ci;

        const classes = ['cell-btn'];
        if (cellIssues.length > 0) {
          classes.push('cell-error');
        } else if (isChanged) {
          classes.push('cell-fixed');
        } else if (hasWarning) {
          classes.push('cell-warning');
        }
        if (isSelected) {
          classes.push('cell-selected');
        }

        const btn = el(
          'button',
          {
            type: 'button',
            className: classes.join(' '),
            dataset: { sheet: state.activeSheet, cell: ref },
            'aria-label': `${state.activeSheet} cell ${ref}, value ${val || 'empty'}${cellIssues.length > 0 ? ', has error' : isChanged ? ', edited' : ''}${hasWarning ? ', has warning' : ''}${state.activeSheet === 'Times' && ri > 0 && ci > 1 && val === SKIPPED_STOP ? ', stop skipped' : ''}`,
            onClick: () => {
              state.selectedCell = { sheet: state.activeSheet, rowIdx: ri, colIdx: ci };
              focusTarget = '#cell-editor-input';
              render();
            },
          },
          [
            val !== ''
              ? el('span', { text: val })
              : el('span', { className: 'cell-empty-placeholder', text: '(empty)' }),
          ]
        );

        tr.appendChild(el('td', {}, btn));
      }
      return tr;
    });

    const tableWrap = el('div', { className: 'grid-scroll', dataset: { sheet: state.activeSheet } }, [
      el('table', { className: 'sheet-table', 'aria-label': `${state.activeSheet} cells` }, [
        el('thead', {}, colHeadRow),
        el('tbody', {}, bodyRows),
      ]),
    ]);

    // Status message line below table
    let statusMessage = '';
    if (state.issues.length > 0) {
      const refs = state.issues.slice(0, 4).map((i) => `${i.sheet}!${i.cell}`).join(', ');
      const verb = state.issues.length === 1 ? 'needs' : 'need';
      statusMessage = `${refs}${state.issues.length > 4 ? '…' : ''} ${verb} attention. Click any cell to edit.`;
    } else if (state.changes.size > 0) {
      const refs = Array.from(state.changes.values()).map((c) => `${c.sheet}!${c.cell}`).join(', ');
      statusMessage = `Updated ${refs} in this copy. ${state.filename} stays unchanged.`;
    } else {
      statusMessage = `All built-in checks pass. Click any cell to make edits if needed.`;
    }

    const footerNote = el('div', { className: 'editor-footer-note' }, [
      el('span', { text: statusMessage }),
      state.issues.length > 0
        ? el('button', {
            type: 'button',
            className: 'btn btn-secondary btn-sm',
            text: 'View error list',
            onClick: () => {
              state.validateSubView = 'issues';
              render();
            },
          })
        : null,
    ]);

    const primaryChildren = [head, tabs, tableWrap, footerNote];

    // Changes Review Panel (shown automatically when 0 issues & edits exist, or toggled open)
    if (state.changes.size > 0 && (state.showChangesPanel || state.issues.length === 0)) {
      const changesList = el(
        'ul',
        { className: 'changes-list' },
        Array.from(state.changes.entries()).map(([key, ch]) =>
          el('li', { className: 'change-item' }, [
            el('span', { className: 'change-ref', text: `${ch.sheet}!${ch.cell}` }),
            el('span', { className: 'change-diff' }, [
              el('span', { className: 'change-old', text: ch.originalValue || '(empty)' }),
              ' → ',
              el('span', { className: 'change-new', text: ch.newValue || '(empty)' }),
            ]),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              disabled: state.busy,
              text: 'Undo',
              onClick: () => revertSingleChange(key),
            }),
          ])
        )
      );

      primaryChildren.push(
        el('div', { className: 'changes-box', id: 'changes-review-panel' }, [
          el('div', { className: 'changes-header' }, [
            el('span', {
              className: 'section-kicker',
              text: `CHANGES IN THIS COPY (${state.changes.size})`,
            }),
            el('button', {
              type: 'button',
              className: 'btn btn-secondary btn-sm',
              disabled: state.busy,
              text: 'Revert all edits',
              onClick: () => revertAllChanges(),
            }),
          ]),
          changesList,
        ])
      );
    }

    const previousGrid = elPrimary.querySelector('.grid-scroll');
    const gridScrollLeft = previousGrid && previousGrid.dataset.sheet === state.activeSheet ? previousGrid.scrollLeft : 0;
    elPrimary.replaceChildren(...primaryChildren);
    tableWrap.scrollLeft = gridScrollLeft; // keep the edited column in view

    // Right sidebar: Contextual Cell Inspector
    renderCellInspectorSidebar();

    // Bottom Nav
    elBtnBack.hidden = false;
    if (state.issues.length > 0) {
      elBtnBack.textContent = 'Back to issues';
      elBtnBack.onclick = () => {
        state.validateSubView = 'issues';
        render();
      };
    } else {
      elBtnBack.textContent = 'Review sheets';
      elBtnBack.onclick = () => {
        state.step = 2;
        render();
      };
    }
    elBtnBack.disabled = state.busy;

    if (state.issues.length > 0) {
      // Find next issue other than currently selected, or first issue
      const selRef = state.selectedCell
        ? formatCellRef(state.selectedCell.rowIdx, state.selectedCell.colIdx)
        : '';
      const otherIssue =
        state.issues.find(
          (i) => !(i.sheet === state.activeSheet && i.cell.toUpperCase() === selRef.toUpperCase())
        ) || state.issues[0];

      elBtnNext.textContent =
        state.issues.length === 1 ? 'Jump to remaining error' : 'Next error';
      elBtnNext.disabled = state.busy;
      elBtnNext.onclick = () => focusIssue(otherIssue);
      elBottomStatus.textContent = `${pluralize(state.issues.length, 'error', 'errors')} remaining — export is blocked.`;
    } else {
      elBtnNext.textContent = state.busy ? 'Validating…' : 'Run validation again';
      elBtnNext.disabled = state.busy;
      elBtnNext.onclick = async () => {
        const ok = await runValidation();
        if (ok && state.issues.length === 0) {
          state.validateSubView = 'passed';
          render();
        }
      };
      elBottomStatus.textContent = 'All built-in checks pass. Confirm validation results to proceed to export.';
    }
  }

  function renderCellInspectorSidebar() {
    const { sheet, rowIdx, colIdx } = state.selectedCell;
    const cellRef = formatCellRef(rowIdx, colIdx);
    const fullRef = `${sheet}!${cellRef}`;
    const currentVal = getCellValue(state.workbook, sheet, rowIdx, colIdx);
    const originalVal = getCellValue(state.originalWorkbook, sheet, rowIdx, colIdx);
    const cellIssues = getIssuesForCell(sheet, cellRef);
    const primaryIssue = cellIssues[0] || null;
    const isChanged = state.changes.has(changeKey(sheet, cellRef));
    const colHeader = getCellValue(state.workbook, sheet, 0, colIdx);
    const matches = getReferenceMatches(sheet, rowIdx, colIdx);

    const nodes = [];

    // Top badge row
    if (primaryIssue) {
      nodes.push(el('span', { className: 'pill pill-error-dark', text: fullRef }));
      nodes.push(el('h2', { className: 'sidebar-title', text: humanIssueTitle(primaryIssue) }));
      nodes.push(el('p', { className: 'sidebar-desc', text: primaryIssue.message }));
    } else if (state.issues.length === 0) {
      nodes.push(el('span', { className: 'pill pill-ok-dark', text: 'READY TO RECHECK' }));
      nodes.push(el('h2', { className: 'sidebar-title', text: fullRef }));
      nodes.push(
        el('p', {
          className: 'sidebar-desc',
          text:
            state.changes.size > 0
              ? `${pluralize(state.changes.size, 'edit', 'edits')} applied in this copy. You can still edit any cell or run validation again.`
              : `Editing column “${colHeader || colIndexToLetters(colIdx)}”. No issues on this cell.`,
        })
      );
    } else {
      nodes.push(el('span', { className: 'pill pill-ink', text: fullRef }));
      nodes.push(
        el('h2', {
          className: 'sidebar-title',
          text: isChanged ? 'Cell updated' : `Edit ${colHeader || 'cell'}`,
        })
      );
      nodes.push(
        el('p', {
          className: 'sidebar-desc',
          text: `${pluralize(state.issues.length, 'issue', 'issues')} left in workbook.`,
        })
      );
    }

    // Input form for editing the selected cell
    const inputId = 'cell-editor-input';
    const inputEl = el('input', {
      type: 'text',
      id: inputId,
      className: 'inspector-input',
      dataset: { ref: fullRef },
      defaultValue: currentVal,
      autocomplete: 'off',
      spellcheck: false,
      placeholder: primaryIssue && primaryIssue.suggestion ? primaryIssue.suggestion : 'Enter cell value',
    });

    // A re-render (for example after a download) must not drop a typed, unapplied value.
    const previousInput = document.getElementById(inputId);
    if (previousInput && previousInput.dataset.ref === fullRef && previousInput.defaultValue === currentVal) {
      inputEl.value = previousInput.value;
    }

    const form = el(
      'form',
      {
        className: 'inspector-form',
        onSubmit: async (ev) => {
          ev.preventDefault();
          await applyCellEdit(sheet, rowIdx, colIdx, inputEl.value);
        },
      },
      [
        el('div', {}, [
          el('label', {
            className: 'inspector-label',
            htmlFor: inputId,
            text: primaryIssue ? 'Corrected value' : `Value (${colHeader || cellRef})`,
          }),
          inputEl,
        ]),
        el('div', { className: 'inspector-actions' }, [
          el('button', {
            type: 'submit',
            id: 'btn-apply-cell',
            className: 'btn btn-accent btn-sm',
            disabled: state.busy,
            text: state.busy ? 'Checking…' : 'Apply edit',
          }),
          primaryIssue && primaryIssue.suggestion
            ? el('button', {
                type: 'button',
                id: 'btn-apply-suggestion',
                className: 'btn btn-primary btn-sm',
                disabled: state.busy,
                text: `Apply ${primaryIssue.suggestion}`,
                onClick: () => applyCellEdit(sheet, rowIdx, colIdx, primaryIssue.suggestion),
              })
            : null,
          isChanged
            ? el('button', {
                type: 'button',
                className: 'btn btn-ghost-dark btn-sm',
                disabled: state.busy,
                text: 'Revert cell',
                onClick: () => applyCellEdit(sheet, rowIdx, colIdx, originalVal),
              })
            : null,
        ]),
      ]
    );
    nodes.push(form);

    // Offer the IDs that the other sheets really define
    if (matches && primaryIssue) {
      nodes.push(
        el('div', { className: 'inspector-form' }, [
          el('span', { className: 'inspector-label', text: `Match from ${matches.source}` }),
          el(
            'div',
            { className: 'match-list' },
            matches.options.map((m) =>
              el(
                'button',
                {
                  type: 'button',
                  className: `match-option ${m.recommended ? 'is-recommended' : ''}`,
                  disabled: state.busy,
                  onClick: () => applyCellEdit(sheet, rowIdx, colIdx, m.id),
                },
                [
                  el('span', {}, [
                    el('span', { className: 'match-id', text: m.id }),
                    m.name ? ` — ${m.name}` : '',
                  ]),
                  el('span', {
                    className: 'pill pill-ink',
                    text: m.recommended ? 'Apply match' : 'Use ID',
                  }),
                ]
              )
            )
          ),
        ])
      );
    }

    // Metadata KV list
    nodes.push(
      el('ul', { className: 'kv-list' }, [
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Original value' }),
          el('span', { className: 'kv-value', text: originalVal !== '' ? originalVal : '(empty)' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Current value' }),
          el('span', { className: 'kv-value', text: currentVal !== '' ? currentVal : '(empty)' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Remaining issues' }),
          el('span', { className: 'kv-value', text: String(state.issues.length) }),
        ]),
      ])
    );

    if (cellIssues.length > 1) {
      nodes.push(
        el('div', {
          className: 'sidebar-note',
          text: `Additional issue on this cell: ${cellIssues.slice(1).map((i) => i.message).join(' ')}`,
        })
      );
    }

    for (const warning of getWarningsForCell(sheet, cellRef)) {
      nodes.push(el('div', { className: 'sidebar-note', text: `Warning (does not block export): ${warning.message}` }));
    }

    elSidebar.replaceChildren(...nodes);
  }

  function renderStep3Passed() {
    elPageTitle.textContent = 'Built-in validation passed';
    const s = state.summary;

    const head = el('div', { className: 'section-head' }, [
      el('span', { className: 'section-kicker', text: 'VALIDATION STATUS' }),
      el('span', { className: 'pill pill-ok', text: 'Ready to export' }),
    ]);

    const cards = el('div', { className: 'check-cards' }, [
      el('div', { className: 'check-card is-passed' }, [
        el('div', {}, [
          el('h2', { className: 'check-title', text: 'Built-in workbook checks' }),
          el('p', {
            className: 'check-desc',
            text: `${s.mappedSheetCount} of ${s.expectedSheetCount} sheets mapped. All structural, stop ID, coordinate, service, and timetable ordering checks passed.`,
          }),
        ]),
        el('span', { className: 'pill pill-ok', text: 'Passed' }),
      ]),
      el('div', { className: 'check-card' }, [
        el('div', {}, [
          el('h2', { className: 'check-title', text: 'MobilityData GTFS Validator' }),
          el('p', {
            className: 'check-desc',
            text: 'Not run. No external MobilityData GTFS Validator is bundled in this local tool. Validate the downloaded ZIP separately with MobilityData GTFS Validator for full specification compliance.',
          }),
        ]),
        el('span', { className: 'pill pill-neutral', text: 'Not run' }),
      ]),
    ]);

    const disclaimer = el('div', {
      className: 'disclaimer-box',
      text: 'Only TransitLens built-in workbook checks were executed locally. External GTFS specification validation is a separate step after export.',
    });

    const primaryNodes = [head, cards, networkOverview(), warningsBox(), disclaimer].filter(Boolean);

    if (state.changes.size > 0) {
      primaryNodes.push(
        el('div', { className: 'changes-box' }, [
          el('div', { className: 'changes-header' }, [
            el('span', {
              className: 'section-kicker',
              text: `CORRECTIONS APPLIED IN THIS COPY (${state.changes.size})`,
            }),
            el('div', { className: 'sample-buttons' }, [
              correctedXlsxButton(),
              el('button', {
                type: 'button',
                className: 'btn btn-secondary btn-sm',
                text: 'Edit cells',
                onClick: () => focusFirstAvailableCell(),
              }),
            ]),
          ]),
          el(
            'ul',
            { className: 'changes-list' },
            Array.from(state.changes.values()).map((ch) =>
              el('li', { className: 'change-item' }, [
                el('span', { className: 'change-ref', text: `${ch.sheet}!${ch.cell}` }),
                el('span', { className: 'change-diff' }, [
                  el('span', { className: 'change-old', text: ch.originalValue || '(empty)' }),
                  ' → ',
                  el('span', { className: 'change-new', text: ch.newValue || '(empty)' }),
                ]),
              ])
            )
          ),
        ])
      );
    }

    elPrimary.replaceChildren(...primaryNodes);

    // Sidebar (Figma 3:234)
    elSidebar.replaceChildren(
      el('span', { className: 'pill pill-ok-dark', text: 'FEED SUMMARY' }),
      el('h2', {
        className: 'sidebar-title',
        text: routeLabel(s) || state.filename,
      }),
      el('p', { className: 'sidebar-desc', text: s.agencyName || 'Transit agency' }),
      el('ul', { className: 'kv-list' }, [
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: s.calendarCount ? 'Service period' : 'Service date' }),
          el('span', { className: 'kv-value', text: serviceLabel(s) }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Scheduled service' }),
          el('span', {
            className: 'kv-value',
            text: `${pluralize(s.tripCount, 'trip', 'trips')}, ${pluralize(s.stopTimeCount, 'stop time', 'stop times')}`,
          }),
        ]),
        s.skippedStopCount > 0
          ? el('li', { className: 'kv-item' }, [
              el('span', { className: 'kv-label', text: 'Skipped stops' }),
              el('span', { className: 'kv-value', text: String(s.skippedStopCount) }),
            ])
          : null,
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Corrections applied' }),
          el('span', { className: 'kv-value', text: pluralize(state.changes.size, 'edit', 'edits') }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Export package' }),
          el('span', { className: 'kv-value', text: s.zipFilename }),
        ]),
      ]),
      el('div', {
        className: 'sidebar-note',
        text: `Built-in checks passed. Proceed to review the ${state.gtfsPreview ? `${state.gtfsPreview.fileCount} ` : ''}GTFS files and download the ZIP.`,
      })
    );

    // Bottom Nav
    elBtnBack.hidden = false;
    elBtnBack.textContent = state.changes.size > 0 ? 'Review corrections' : 'Edit workbook';
    elBtnBack.disabled = state.busy;
    elBtnBack.onclick = () => focusFirstAvailableCell();

    elBtnNext.textContent = 'Review export';
    elBtnNext.disabled = state.busy;
    elBtnNext.onclick = () => {
      state.step = 4;
      state.exportSubView = 'review';
      render();
    };
    elBottomStatus.textContent = 'Ready to export GTFS ZIP.';
  }

  // ---------------------------------------------------------------------------
  // Step 04: Export ZIP
  // ---------------------------------------------------------------------------
  function renderStep4() {
    if (!state.valid || state.issues.length > 0) {
      state.step = 3;
      state.validateSubView = 'issues';
      render();
      return;
    }
    if (state.exportSubView === 'complete' && state.lastDownload) {
      renderStep4Complete();
    } else {
      renderStep4Review();
    }
  }

  function renderStep4Review() {
    elPageTitle.textContent = 'Review and download GTFS ZIP';
    const s = state.summary;
    const preview = state.gtfsPreview;
    const files = (preview && Array.isArray(preview.files) ? preview.files : []);

    const head = el('div', { className: 'section-head' }, [
      el('span', { className: 'section-kicker', text: 'GENERATED GTFS FEED FILES' }),
      el('span', {
        className: 'pill pill-blue',
        text: pluralize(files.length || 6, 'file', 'files'),
      }),
    ]);

    const fileRows = el(
      'div',
      { className: 'gtfs-file-list' },
      files.map((f) => {
        const meta = GTFS_DESCRIPTIONS[f.name] || { desc: 'GTFS table', singular: 'row', plural: 'rows' };
        return el('div', { className: 'gtfs-file-row' }, [
          el('span', { className: 'gtfs-filename', text: f.name }),
          el('span', { className: 'gtfs-desc', text: meta.desc }),
          el('span', {
            className: 'gtfs-stat',
            text: `${pluralize(f.rows, meta.singular, meta.plural)} · ${formatBytes(f.bytes)}`,
          }),
        ]);
      })
    );

    elPrimary.replaceChildren(...[head, fileRows, warningsBox()].filter(Boolean));

    // Sidebar (Figma 3:267)
    elSidebar.replaceChildren(
      el('span', { className: 'pill pill-ink', text: 'GTFS SCHEDULE' }),
      el('h2', { className: 'sidebar-title', text: s.zipFilename }),
      el('p', {
        className: 'sidebar-desc',
        text: `${pluralize(files.length || 6, 'UTF-8 text file', 'UTF-8 text files')}${preview ? ` · ${formatBytes(preview.totalBytes)}` : ''}`,
      }),
      el('ul', { className: 'kv-list' }, [
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: s.routeCount > 1 ? 'Routes' : 'Route' }),
          el('span', { className: 'kv-value', text: routeLabel(s) || '—' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Service calendar' }),
          el('span', { className: 'kv-value', text: serviceLabel(s) }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Built-in checks' }),
          el('span', { className: 'kv-value', text: 'Passed' }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'MobilityData validator' }),
          el('span', { className: 'kv-value', text: 'Not run' }),
        ]),
      ]),
      el('div', {
        className: 'sidebar-note',
        text: 'Built in memory by builder/engine.py and downloaded directly to your browser.',
      }),
      ...(state.changes.size > 0
        ? [el('div', { className: 'inspector-form' }, correctedXlsxButton('btn btn-ghost-dark btn-sm'))]
        : [])
    );

    // Bottom Nav
    elBtnBack.hidden = false;
    elBtnBack.textContent = 'Back to validation';
    elBtnBack.disabled = state.busy;
    elBtnBack.onclick = () => {
      state.step = 3;
      state.validateSubView = 'passed';
      render();
    };

    elBtnNext.textContent = state.busy ? 'Building ZIP…' : 'Download ZIP';
    elBtnNext.disabled = state.busy || !state.valid || state.issues.length > 0;
    elBtnNext.onclick = downloadGtfsZip;
    elBottomStatus.textContent = `Ready to build and download ${s.zipFilename}.`;
  }

  function renderStep4Complete() {
    elPageTitle.textContent = 'GTFS ZIP downloaded';
    const s = state.summary;
    const dl = state.lastDownload;

    const hero = el('div', { className: 'download-hero' }, [
      el('div', {}, [
        el('h2', { className: 'download-hero-title', text: dl.filename }),
        el('p', {
          className: 'download-hero-sub',
          text: `Your GTFS feed contains ${state.gtfsPreview ? state.gtfsPreview.fileCount : 6} UTF-8 files (${formatBytes(dl.bytes)}), downloaded at ${dl.timestamp}.`,
        }),
      ]),
      el('div', { className: 'sample-buttons' }, [
        state.changes.size > 0 ? correctedXlsxButton() : null,
        el('button', {
          type: 'button',
          className: 'btn btn-secondary btn-sm',
          disabled: state.busy,
          text: 'Download ZIP again',
          onClick: downloadGtfsZip,
        }),
      ]),
    ]);

    // Final timetable summary (Figma 3:300)
    const timesRows = (state.workbook && state.workbook.Times) || [];
    const timetableWrap = el('div', { className: 'sample-strip' }, [
      el('div', { className: 'section-head' }, [
        el('span', {
          className: 'section-kicker',
          text: routeLabel(s) ? `EXPORTED TIMETABLE — ${routeLabel(s).toUpperCase()}` : 'EXPORTED TIMETABLE',
        }),
        el('span', {
          className: 'pill pill-neutral',
          text: `${pluralize(s.tripCount, 'trip', 'trips')}, ${pluralize(s.stopCount, 'stop', 'stops')}`,
        }),
      ]),
      el('div', { className: 'light-table-wrap' }, [timesTable('light-table', timesRows.slice(1))]),
    ]);

    elPrimary.replaceChildren(hero, timetableWrap);

    elSidebar.replaceChildren(
      el('span', { className: 'pill pill-ok-dark', text: 'EXPORT COMPLETE' }),
      el('h2', { className: 'sidebar-title', text: dl.filename }),
      el('p', {
        className: 'sidebar-desc',
        text: 'Start another import to convert a new workbook.',
      }),
      el('ul', { className: 'kv-list' }, [
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Source workbook' }),
          el('span', { className: 'kv-value', text: state.filename }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'ZIP size' }),
          el('span', { className: 'kv-value', text: formatBytes(dl.bytes) }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'Edits included' }),
          el('span', { className: 'kv-value', text: pluralize(state.changes.size, 'edit', 'edits') }),
        ]),
        el('li', { className: 'kv-item' }, [
          el('span', { className: 'kv-label', text: 'External GTFS validator' }),
          el('span', { className: 'kv-value', text: 'Not run' }),
        ]),
      ]),
      el('div', {
        className: 'sidebar-note',
        text: 'Next step: run the downloaded ZIP through MobilityData GTFS Validator if you need full external GTFS spec verification.',
      })
    );

    // Bottom Nav
    elBtnBack.hidden = false;
    elBtnBack.textContent = 'Back to export';
    elBtnBack.disabled = state.busy;
    elBtnBack.onclick = () => {
      state.exportSubView = 'review';
      render();
    };

    elBtnNext.textContent = 'Start a new import';
    elBtnNext.disabled = state.busy;
    elBtnNext.onclick = resetAll;
    elBottomStatus.textContent = `Downloaded ${dl.filename}.`;
  }

  // ---------------------------------------------------------------------------
  // Optional comparison with a previous version (step 04)
  // ---------------------------------------------------------------------------
  // Independent of state.busy, so a slow or failed comparison never blocks the export.
  const elCompare = document.getElementById('compare-panel');
  const elCompareForm = document.getElementById('compare-form');
  const elCompareFile = document.getElementById('compare-file');
  const elCompareDate = document.getElementById('compare-date');
  const elCompareSubmit = document.getElementById('compare-submit');
  const elCompareClear = document.getElementById('compare-clear');
  const elCompareStatus = document.getElementById('compare-status');
  const elCompareError = document.getElementById('compare-error');
  const elCompareResults = document.getElementById('compare-results');
  const MAX_COMPARE_ROWS = 50;

  let compareRequest = null; // AbortController of the running comparison
  let compareDateChosen = false; // false while the date is only our suggestion

  function setCompareFieldError(input, message) {
    const error = document.getElementById(`${input.id}-error`);
    error.textContent = message || '';
    error.hidden = !message;
    input.setAttribute('aria-invalid', String(Boolean(message)));
    input.setAttribute('aria-describedby', `${message ? `${input.id}-error ` : ''}${input.id}-hint`);
  }

  function setCompareError(message) {
    elCompareError.textContent = message || '';
    elCompareError.hidden = !message;
  }

  // Drops the result and any running request. Call it whenever an input of the comparison changes.
  function invalidateComparison() {
    const hadResult = Boolean(compareRequest) || elCompareResults.hasChildNodes();
    if (compareRequest) compareRequest.abort();
    compareRequest = null;
    elCompareSubmit.textContent = 'Compare';
    elCompareSubmit.removeAttribute('aria-disabled');
    elCompareResults.replaceChildren();
    setCompareError('');
    elCompareStatus.textContent = hadResult ? 'The inputs changed. Compare again to see current results.' : '';
  }

  function resetComparison() {
    invalidateComparison();
    elCompareStatus.textContent = '';
    elCompareForm.reset();
    compareDateChosen = false;
    setCompareFieldError(elCompareFile, '');
    setCompareFieldError(elCompareDate, '');
    renderCompare();
  }

  // First date on which a service with trips runs, as YYYY-MM-DD. Removed dates are skipped.
  function suggestedCompareDate() {
    const withTrips = new Set((state.summary.services || []).filter((s) => s.tripCount > 0).map((s) => s.id));
    const added = [];
    const removed = new Set();
    for (const [id, raw, type] of (state.workbook['Service dates'] || []).slice(1)) {
      if (type === '2') removed.add(`${id}/${raw}`);
      else if (withTrips.has(id)) added.push(raw);
    }
    let first = added.sort()[0] || '';
    for (const service of state.summary.services || []) {
      const match = /^(\d{4})(\d{2})(\d{2})$/.exec(service.startDate || '');
      if (!service.weekdays || !match || !withTrips.has(service.id)) continue;
      const day = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
      for (;;) {
        const raw = day.toISOString().slice(0, 10).replaceAll('-', '');
        if (raw > service.endDate || (first && raw >= first)) break;
        if (service.weekdays[(day.getUTCDay() + 6) % 7] && !removed.has(`${service.id}/${raw}`)) {
          first = raw;
          break;
        }
        day.setUTCDate(day.getUTCDate() + 1);
      }
    }
    return /^\d{8}$/.test(first) ? `${first.slice(0, 4)}-${first.slice(4, 6)}-${first.slice(6)}` : '';
  }

  function renderCompare() {
    elCompare.hidden = !(state.step === 4 && state.exportSubView === 'review' && state.valid && state.workbook);
    if (elCompare.hidden) return;
    if (!compareDateChosen) elCompareDate.value = suggestedCompareDate();
    document.getElementById('compare-file-hint').textContent =
      `GTFS .zip or valid Builder .xlsx, up to ${formatBytes(state.serverHealth.maxUploadBytes)}.`;
    document.getElementById('compare-date-hint').textContent = `This workbook: ${serviceLabel(state.summary)}.`;
    elCompareClear.hidden = !(elCompareFile.files.length || compareDateChosen);
  }

  function compareFileProblem(file) {
    const max = state.serverHealth.maxUploadBytes;
    if (!file) return 'Choose a previous GTFS .zip or Builder .xlsx.';
    if (!/\.(zip|xlsx)$/i.test(file.name)) return 'Choose a .zip or .xlsx file.';
    if (file.size === 0) return 'This file is empty. Choose another file.';
    if (file.size > max) return `This file is over the ${formatBytes(max)} limit. Choose a smaller file.`;
    return '';
  }

  function readBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result.slice(reader.result.indexOf(',') + 1));
      reader.onerror = () => reject(new Error('The previous version could not be read. Choose the file again.'));
      reader.readAsDataURL(file);
    });
  }

  function formatDelta(delta) {
    if (delta === 0) return '0';
    return `${delta > 0 ? '+' : '\u2212'}${Math.abs(delta).toLocaleString('en-GB')}`;
  }

  // rows: [{ label, before, after, delta }]; label is a list of cell texts.
  function compareTable(caption, headers, rows) {
    const body = el('tbody');
    const show = (count) =>
      body.replaceChildren(
        ...rows.slice(0, count).map((row) =>
          el('tr', {}, [
            ...row.label.map((text, i) => el(i === 0 ? 'th' : 'td', i === 0 ? { scope: 'row', text } : { text })),
            el('td', { className: 'num', text: row.before.toLocaleString('en-GB') }),
            el('td', { className: 'num', text: row.after.toLocaleString('en-GB') }),
            el('td', {
              className: `num compare-delta${row.delta > 0 ? ' is-up' : row.delta < 0 ? ' is-down' : ''}`,
              text: formatDelta(row.delta),
            }),
          ])
        )
      );
    show(MAX_COMPARE_ROWS);
    const wrap = el('div', { className: 'light-table-wrap' }, [
      el('table', { className: 'light-table compare-table' }, [
        el('caption', { className: 'sr-only', text: caption }),
        el('thead', {}, el('tr', {}, [
          ...headers.map((text) => el('th', { scope: 'col', text })),
          ...['Before', 'After', 'Change'].map((text) => el('th', { scope: 'col', className: 'num', text })),
        ])),
        body,
      ]),
    ]);
    if (rows.length <= MAX_COMPARE_ROWS) return [wrap];
    const more = el('button', {
      type: 'button',
      className: 'btn btn-secondary btn-sm compare-more',
      text: `Show all ${rows.length.toLocaleString('en-GB')} rows`,
      onClick: () => {
        show(rows.length);
        const firstNew = body.rows[MAX_COMPARE_ROWS].cells[0];
        firstNew.tabIndex = -1;
        more.remove();
        firstNew.focus();
      },
    });
    return [wrap, more];
  }

  function compareChanges(kind, changes, sheet, nameHeader) {
    const names = new Map((state.workbook[sheet] || []).slice(1).map((row) => [row[0], row[1]]));
    const rows = [...changes]
      .sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta) || (a.id < b.id ? -1 : 1))
      .map((c) => ({ ...c, label: [c.id, names.has(c.id) ? names.get(c.id) || '—' : 'Not in this workbook'] }));
    const title = `${kind} with a different number of departures (${rows.length.toLocaleString('en-GB')})`;
    return [
      el('h3', { className: 'compare-subtitle', text: title }),
      ...(rows.length
        ? compareTable(title, [`${kind.slice(0, -1)} ID`, nameHeader], rows)
        : [el('p', { className: 'check-desc', text: 'None.' })]),
    ];
  }

  function showComparison(data, baselineName) {
    const day = formatServiceDate(data.date.replaceAll('-', ''));
    const metrics = [['Trips', 'trips'], ['Departures', 'departures'], ['Stops served', 'stops'], ['Routes running', 'routes']];
    const rows = metrics.map(([name, key]) => ({
      label: [name],
      before: data.before[key],
      after: data.after[key],
      delta: data.delta[key],
    }));
    const changed = rows.some((row) => row.delta !== 0) || data.routes.length > 0 || data.stops.length > 0;
    const noService = data.before.departures === 0 && data.after.departures === 0;
    let oneSided = '';
    if (!noService && data.before.departures === 0) oneSided = baselineName;
    if (!noService && data.after.departures === 0) oneSided = state.filename;
    let status = `Service counts compared for ${day}: trips ${formatDelta(data.delta.trips)}, departures ${formatDelta(data.delta.departures)}.`;
    if (noService) status = `Neither version has departures on ${day}. Choose another date.`;
    else if (oneSided) status = `Warning: ${oneSided} has no departures on ${day}.`;
    else if (!changed) status = `No change in service counts on ${day}. Times may still differ.`;

    elCompareResults.replaceChildren(
      ...(noService
        ? []
        : [
            el('h3', { className: 'compare-subtitle', text: `Service counts on ${day}` }),
            el('p', { className: 'check-desc compare-files', text: `Before: ${baselineName}. After: ${state.filename}${state.changes.size > 0 ? ', with your current edits' : ''}.` }),
            oneSided
              ? el('p', {
                  className: 'warnings-box compare-files',
                  text: `${oneSided} has no departures on this date, so the other version's service appears entirely as a change. The date may be outside its service period. Try a date that both versions cover.`,
                })
              : null,
            ...compareTable(`Service counts on ${day}`, ['Measure'], rows),
            ...(changed
              ? [
                  ...compareChanges('Routes', data.routes, 'Routes', 'Short name'),
                  ...compareChanges('Stops', data.stops, 'Stops', 'Name'),
                ]
              : []),
            el('p', {
              className: 'compare-hint',
              text: 'Service counts only. Departures are stop times, including the last stop of each trip. These results do not show whether times, stop order or other details are the same.',
            }),
          ].filter(Boolean))
    );
    elCompareStatus.textContent = status;
  }

  async function runComparison() {
    if (compareRequest || !state.workbook || !state.valid) return;
    const file = elCompareFile.files[0];
    const date = elCompareDate.value;
    const fileProblem = compareFileProblem(file);
    const dateProblem = date ? '' : 'Choose a valid service date.';
    invalidateComparison();
    setCompareFieldError(elCompareFile, fileProblem);
    setCompareFieldError(elCompareDate, dateProblem);
    if (fileProblem || dateProblem) {
      elCompareStatus.textContent = '';
      (fileProblem ? elCompareFile : elCompareDate).focus();
      return;
    }

    const request = new AbortController();
    compareRequest = request;
    // aria-disabled instead of disabled: the button keeps keyboard focus.
    elCompareSubmit.setAttribute('aria-disabled', 'true');
    elCompareSubmit.textContent = 'Comparing…';
    elCompareStatus.textContent = 'Comparing versions…';
    let failure = '';
    try {
      const baselineBase64 = await readBase64(file);
      if (compareRequest !== request) return;
      const res = await fetch('/api/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ workbook: state.workbook, baselineBase64, baselineName: file.name, date }),
        signal: request.signal,
      }).catch(() => {
        throw new Error('The local server did not respond. Check that it is still running, then try again.');
      });
      const data = await res.json().catch(() => null);
      if (compareRequest !== request) return;
      if (!res.ok || !data) {
        throw new Error((data && data.error) || `The comparison failed (HTTP ${res.status}).`);
      }
      showComparison(data, file.name);
    } catch (err) {
      failure = err.message || 'The comparison failed.';
    } finally {
      // An aborted request was already cleaned up by invalidateComparison().
      if (compareRequest === request) {
        compareRequest = null;
        elCompareSubmit.textContent = 'Compare';
        elCompareSubmit.removeAttribute('aria-disabled');
        if (failure) {
          elCompareResults.replaceChildren();
          elCompareStatus.textContent = '';
          setCompareError(failure);
        }
      }
    }
  }

  elCompareForm.addEventListener('submit', (ev) => {
    ev.preventDefault();
    runComparison();
  });

  elCompareFile.addEventListener('change', () => {
    invalidateComparison();
    const file = elCompareFile.files[0];
    setCompareFieldError(elCompareFile, file ? compareFileProblem(file) : '');
    renderCompare();
  });

  elCompareDate.addEventListener('input', () => {
    compareDateChosen = true;
    invalidateComparison();
    setCompareFieldError(elCompareDate, '');
    renderCompare();
  });

  elCompareClear.addEventListener('click', () => {
    resetComparison();
    elCompareFile.focus();
  });

  // ---------------------------------------------------------------------------
  // Master render & event bindings
  // ---------------------------------------------------------------------------
  // Panels are rebuilt on every render, so keyboard focus is put back by hand.
  let focusTarget = null; // selector to focus once the next idle render is done
  let findLastFocused = null;
  let lastView = null;

  function rememberFocus() {
    const node = document.activeElement;
    if (!node || node === document.body) return;
    const { id, tagName, textContent, dataset } = node;
    if (id) {
      findLastFocused = () => document.getElementById(id);
    } else if (dataset.cell) {
      const selector = `[data-sheet="${dataset.sheet}"][data-cell="${dataset.cell}"]`;
      findLastFocused = () => document.querySelector(selector);
    } else {
      findLastFocused = () =>
        Array.from(document.querySelectorAll(tagName)).find((n) => n.textContent === textContent);
    }
  }

  function currentView() {
    if (state.step === 3) {
      const matches = state.validateSubView === 'issues' ? state.issues.length > 0 : state.issues.length === 0;
      return `3/${state.validateSubView !== 'editor' && matches ? state.validateSubView : 'editor'}`;
    }
    return state.step === 4 ? `4/${state.exportSubView}` : String(state.step);
  }

  function restoreFocus() {
    if (state.busy) return; // controls are disabled; the render that follows restores focus
    const view = currentView();
    const viewChanged = lastView !== null && lastView !== view;
    lastView = view;

    const active = document.activeElement;
    const lost = !active || active === document.body || active.disabled;
    let node = null;
    if (focusTarget) {
      node = document.querySelector(focusTarget);
    } else if (viewChanged) {
      node = elPageTitle;
    } else if (lost && findLastFocused) {
      node = findLastFocused() || elPageTitle;
    }
    focusTarget = null;
    if (!node) return;
    node.focus();
    if (node.id === 'cell-editor-input') node.select();
  }

  function render() {
    rememberFocus();
    renderStepNav();
    renderSummaryBar();
    renderAlert();

    if (state.step === 1) {
      renderStep1();
    } else if (state.step === 2) {
      renderStep2();
    } else if (state.step === 3) {
      renderStep3();
    } else if (state.step === 4) {
      renderStep4();
    }
    renderCompare();
    restoreFocus();
  }

  stepButtons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = Number(btn.dataset.step);
      if (btn.disabled || target === state.step) return;
      if (target === 4 && (!state.valid || state.issues.length > 0)) return;
      state.step = target;
      if (target === 3) {
        state.validateSubView = state.issues.length > 0 ? 'issues' : 'passed';
      }
      if (target === 4) {
        state.exportSubView = 'review';
      }
      render();
    });
  });

  elFileInput.addEventListener('change', (ev) => {
    const file = ev.target.files && ev.target.files[0];
    if (file) {
      uploadWorkbookFile(file);
    }
    elFileInput.value = '';
  });

  window.addEventListener('beforeunload', (ev) => {
    if (hasUnsavedEdits() || hasUnappliedInput()) ev.preventDefault();
  });

  // A file dropped outside the drop zone must not navigate away from the app.
  for (const type of ['dragover', 'drop']) {
    window.addEventListener(type, (ev) => ev.preventDefault());
  }

  render();
  checkHealth();
})();
