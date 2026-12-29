/* ScenariosUI: offline Scenario Planning tab inside Timetable Studio & Vehicle Blocks (MIC-471).
   Manages immutable baseline, independent A/B variants, per-scenario Undo/Redo boundaries,
   side-by-side comparison + offline SVG map, versioned local project save/reopen,
   formula-safe XLSX export, and printable PDF report. */
window.ScenariosUI = (function () {
  'use strict';

  const SC = window.ScenariosCore;
  const SV = window.ScenariosView;
  const TC = window.TimesCore;

  function makeHist(editSnapshot) {
    const snap = SC.cloneEdit(editSnapshot);
    return { list: [snap], now: 0, saved: SC.cloneEdit(snap), mark: null };
  }

  function feedMeta(M) {
    if (!M || !M.feed) return { name: '', fingerprint: '', range: null, routeCount: 0 };
    const f = M.feed;
    const fp = [f.name || '', f.routes ? f.routes.length : 0, f.stops ? f.stops.length : 0, f.range ? f.range.join('-') : ''].join('|');
    return {
      name: f.name || '',
      fingerprint: fp,
      range: Array.isArray(f.range) ? [...f.range] : null,
      routeCount: f.routes ? f.routes.length : 0,
    };
  }

  function ensure(M) {
    if (!M || !M.feed || M.line < 0 || !M.groups || !M.groups.length) return null;
    const route = M.feed.routes[M.line];
    const lineId = route ? route.id : String(M.line);
    if (!M.scn || M.scn.lineId !== lineId) {
      const baseEdit = (M.hist && M.hist.list && M.hist.list[0]) ? M.hist.list[0] : TC.start();
      M.scn = SC.createProject({
        feedMeta: feedMeta(M),
        lineId,
        day: M.day,
        initialEdit: baseEdit,
      });
      M.scnHist = new Map();
      M.scnHist.set('baseline', makeHist(baseEdit));
      M.scnUi = {
        newName: 'Variant A',
        renameDraft: '',
        renamingId: null,
        openCost: false,
        costDraft: { ...M.scn.costConfig },
        costError: '',
        message: '',
        warnings: [],
        error: '',
      };
      // Keep the studio active history pointed at baseline's history unless a variant already existed
      if (M.hist && M.hist.now > 0) {
        // User already made edits before opening Scenarios: auto-clone them into Variant A so nothing is lost!
        const cloned = SC.cloneScenario(M.scn, 'baseline', 'Working copy');
        if (cloned.ok) {
          const curEdit = M.hist.list[M.hist.now];
          const updated = SC.updateScenarioEdit(cloned.project, cloned.scenario.id, curEdit);
          M.scn = updated.ok ? updated.project : cloned.project;
          M.scn = SC.switchScenario(M.scn, cloned.scenario.id).project;
          M.scnHist.set(cloned.scenario.id, M.hist);
        }
      } else {
        M.hist = M.scnHist.get('baseline');
      }
    }
    return M.scn;
  }

  function activeScenario(M) {
    const p = ensure(M);
    if (!p) return null;
    return SC.getScenario(p, p.activeId);
  }

  function isBaselineActive(M) {
    const s = activeScenario(M);
    return Boolean(s && s.immutable);
  }

  function syncActiveEdit(M, edit) {
    if (!M || !M.scn) return;
    const active = SC.getScenario(M.scn, M.scn.activeId);
    if (!active || active.immutable) return;
    const res = SC.updateScenarioEdit(M.scn, active.id, edit);
    if (res.ok && !res.unchanged) M.scn = res.project;
  }

  function switchTo(M, targetId, update, statusText) {
    const p = ensure(M);
    if (!p) return;
    if (p.activeId === targetId) return;
    // Persist current mutable scenario's edit & undo stack
    const cur = SC.getScenario(p, p.activeId);
    if (cur && !cur.immutable && M.hist) {
      M.scnHist.set(cur.id, M.hist);
      syncActiveEdit(M, M.hist.list[M.hist.now]);
    }
    const sw = SC.switchScenario(M.scn, targetId);
    if (!sw.ok) { statusText(sw.error); return; }
    M.scn = sw.project;
    if (!M.scnHist.has(targetId)) {
      M.scnHist.set(targetId, makeHist(sw.scenario.edit));
    }
    M.hist = M.scnHist.get(targetId);
    M.approved.clear();
    update('Switched to scenario "' + sw.scenario.name + '"' + (sw.scenario.immutable ? ' (frozen baseline, read-only).' : '.'), 'scn-switch-' + targetId);
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function safeFilePart(s) {
    return String(s || 'line').replace(/[^\w.-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48) || 'line';
  }

  async function buildXlsxBlob(files) {
    const compressed = {};
    if (typeof CompressionStream !== 'undefined') {
      for (const [key, str] of Object.entries(files)) {
        try {
          const stream = new Blob([str]).stream().pipeThrough(new CompressionStream('deflate-raw'));
          compressed[key] = new Uint8Array(await new Response(stream).arrayBuffer());
        } catch { /* fall back to stored */ }
      }
    }
    return pack(files, compressed);
  }

  function openPrintPreview(html, h, onClose) {
    const old = document.getElementById('scn-print-root');
    if (old) old.remove();
    const parser = new DOMParser();
    const doc = parser.parseFromString(html, 'text/html');
    const styleText = doc.querySelector('style') ? doc.querySelector('style').textContent : '';
    const content = h('div', { id: 'scn-print-root', class: 'scn-print-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Printable scenario report' },
      h('style', null, styleText),
      h('div', { class: 'pdf-actions scn-no-print', style: 'margin-bottom:16px;' },
        h('button', { type: 'button', class: 'primary', onclick: () => window.print() }, 'Print / Save as PDF'),
        h('button', { type: 'button', onclick: () => {
          downloadBlob(new Blob([html], { type: 'text/html;charset=utf-8' }), 'scenario-report.html');
        } }, 'Download HTML report'),
        h('button', { type: 'button', onclick: () => { content.remove(); if (onClose) onClose(); } }, 'Close preview')),
      ...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true))
    );
    document.body.appendChild(content);
    content.querySelector('button').focus();
  }

  function frozenBanner(M, h, btn, update, statusText) {
    const s = activeScenario(M);
    if (!s || !s.immutable) return null;
    return h('div', { class: 'scn-banner scn-banner-frozen', role: 'status', id: 'scn-frozen-banner' },
      h('strong', null, 'Read-only baseline: "' + s.name + '" is frozen. '),
      'Clone it into a named variant to edit timetables or vehicle blocks without altering the baseline. ',
      btn('Clone to edit', () => {
        const name = suggestName(M.scn);
        const res = SC.cloneScenario(M.scn, s.id, name);
        if (!res.ok) { statusText(res.error); return; }
        M.scn = res.project;
        M.scnHist.set(res.scenario.id, makeHist(res.scenario.edit));
        switchTo(M, res.scenario.id, update, statusText);
      }, { 'data-key': 'scn-quick-clone', class: 'primary' }));
  }

  function suggestName(project) {
    const used = new Set(project.scenarios.map((s) => s.name.toLowerCase()));
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const ch of letters) {
      const n = 'Variant ' + ch;
      if (!used.has(n.toLowerCase())) return n;
    }
    return 'Variant ' + (project.scenarios.length + 1);
  }

  function panel(ctx) {
    const { M, h, btn, scope, statusText, dateText, update, lineText } = ctx;
    const p = ensure(M);
    if (!p) return [h('p', { class: 'update-empty' }, 'Choose a line to start Scenario Planning.')];
    const ui = M.scnUi;
    const active = SC.getScenario(p, p.activeId);
    const compA = SC.getScenario(p, p.compareIds.a) || p.scenarios[0];
    const compB = p.compareIds.b ? SC.getScenario(p, p.compareIds.b) : null;
    const bCfg = M.blkData ? M.blkData.bCfg : { minLayover: 300, deadheads: {} };
    const route = M.feed.routes[M.line];
    const lineLabel = lineText ? lineText(route) : (route.short || route.id);
    const dateLabel = Number.isInteger(M.day) ? dateText(M.day) : '';

    // Always compute metrics using the live active history for mutable active scenario
    const getEditFor = (s) => {
      if (!s) return TC.start();
      if (!s.immutable && s.id === p.activeId && M.hist) return M.hist.list[M.hist.now];
      return s.edit;
    };

    const metricsOf = (s) => SC.computeScenarioMetrics({
      edit: getEditFor(s),
      groups: M.groups,
      allTrips: M.data.trips,
      mates: M.data.mates,
      days: M.data.days,
      day: M.day,
      scope: scope(),
      stops: M.feed.stops,
      routes: M.feed.routes,
      shapes: M.data.shapes || null,
      blkCfg: bCfg,
      costConfig: p.costConfig,
      deadheadMatrix: p.deadheadMatrix || null,
    });

    const mA = metricsOf(compA);
    const mB = compB ? metricsOf(compB) : null;
    const comparison = mB ? SC.compareMetrics(mA, mB) : null;

    const badge = (st) => h('span', { class: 'scn-badge scn-badge-' + st }, st);
    const fmtVal = (m, unit) => (m && m.value !== null ? (m.value + (unit ? ' ' + unit : '')) : '—');
    const fmtDelta = (d, unit) => {
      if (!d || d.delta === null) return '—';
      const sign = d.delta > 0 ? '+' : '';
      const pct = d.pct !== null ? ' (' + (d.pct > 0 ? '+' : '') + d.pct + '%)' : '';
      return sign + d.delta + (unit ? ' ' + unit : '') + pct;
    };

    const doClone = (sourceId, name) => {
      const targetName = String(name || '').trim() || suggestName(M.scn);
      const res = SC.cloneScenario(M.scn, sourceId, targetName);
      if (!res.ok) { ui.error = res.error; statusText(res.error); update(); return; }
      ui.error = '';
      ui.newName = suggestName(res.project);
      M.scn = res.project;
      M.scnHist.set(res.scenario.id, makeHist(res.scenario.edit));
      M.scn = { ...M.scn, compareIds: { a: M.scn.compareIds.a || sourceId, b: res.scenario.id } };
      statusText('Cloned "' + res.scenario.name + '" from "' + (SC.getScenario(M.scn, sourceId)?.name || sourceId) + '".');
      update('', 'scn-name');
    };

    const doFreeze = () => {
      const curEdit = M.hist ? M.hist.list[M.hist.now] : TC.start();
      const name = 'Baseline ' + (M.scn.scenarios.filter((s) => s.immutable).length + 1);
      const res = SC.freezeNewBaseline(M.scn, name, curEdit);
      if (!res.ok) { ui.error = res.error; statusText(res.error); update(); return; }
      ui.error = '';
      M.scn = res.project;
      M.scnHist.set(res.scenario.id, makeHist(res.scenario.edit));
      statusText('Froze immutable snapshot "' + res.scenario.name + '".');
      update();
    };

    const doSaveProject = () => {
      if (active && !active.immutable && M.hist) syncActiveEdit(M, M.hist.list[M.hist.now]);
      const json = SC.serializeProject({ ...M.scn, day: M.day });
      const fname = 'transitlens-project-' + safeFilePart(route.short || route.id) + '.json';
      downloadBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), fname);
      statusText('Saved project file ' + fname + '.');
    };

    const doOpenProject = async (file) => {
      if (!file) return;
      try {
        const text = await file.text();
        const res = SC.parseAndValidateProject(text, feedMeta(M));
        if (!res.ok) { ui.error = res.error; statusText(res.error); update(); return; }
        ui.error = '';
        ui.warnings = res.warnings || [];
        M.scn = res.project;
        M.scnHist = new Map();
        for (const s of M.scn.scenarios) M.scnHist.set(s.id, makeHist(s.edit));
        M.hist = M.scnHist.get(M.scn.activeId) || M.scnHist.get(M.scn.scenarios[0].id);
        ui.costDraft = { ...M.scn.costConfig };
        if (Number.isInteger(M.scn.day) && M.dayList.includes(M.scn.day)) M.day = M.scn.day;
        statusText('Opened project with ' + M.scn.scenarios.length + ' scenario(s).' + (ui.warnings.length ? ' Warning: ' + ui.warnings.join(' ') : ''));
        update();
      } catch (e) {
        ui.error = 'Could not read project file: ' + (e && e.message ? e.message : String(e));
        statusText(ui.error);
        update();
      }
    };

    const doExportXlsx = async () => {
      if (!comparison) { statusText('Select two scenarios to export a comparison workbook.'); return; }
      const { files } = SC.buildScenarioWorkbookFiles(comparison, M.scn, {
        nameA: compA.name,
        nameB: compB.name,
        feedName: M.feed.name,
        lineLabel,
        dateLabel,
      });
      const blob = await buildXlsxBlob(files);
      const fname = 'scenario-comparison-' + safeFilePart(route.short || route.id) + '.xlsx';
      downloadBlob(blob, fname);
      statusText('Exported formula-safe XLSX: ' + fname + '.');
    };

    const doPrintPdf = () => {
      if (!comparison) { statusText('Select two scenarios to generate a printable report.'); return; }
      const html = SC.buildPrintableReportHtml(comparison, M.scn, {
        nameA: compA.name,
        nameB: compB.name,
        feedName: M.feed.name,
        lineLabel,
        dateLabel,
      });
      openPrintPreview(html, h, () => statusText('Closed printable report preview.'));
    };

    const doImportMatrix = async (file) => {
      if (!file) return;
      try {
        const text = await file.text();
        const isJson = /\.json$/i.test(file.name);
        const res = isJson ? SC.parseDeadheadMatrixJson(text, file.name) : SC.parseDeadheadMatrixCsv(text, file.name);
        if (!res.ok) { ui.error = res.error; statusText(res.error); update(); return; }
        ui.error = '';
        M.scn = { ...M.scn, deadheadMatrix: res.matrix };
        statusText('Loaded directed deadhead matrix "' + file.name + '" (' + res.matrix.rowCount + ' rows, source: ' + res.matrix.source + ').');
        update();
      } catch (e) {
        ui.error = 'Could not read deadhead matrix: ' + (e && e.message ? e.message : String(e));
        statusText(ui.error);
        update();
      }
    };

    const SR = window.ScenariosRouting;
    const missingPairsInfo = SR ? SR.collectMissingDirectedPairs({
      metricsList: comparison ? [comparison.a, comparison.b] : [mA],
      stops: M.feed.stops,
      deadheadMatrix: p.deadheadMatrix || null,
      blkCfg: bCfg,
    }) : { routable: [], capped: [], overflowCount: 0, skippedMissingCoords: [] };

    const doAutoRoute = async () => {
      if (!SR || ui.routingBusy) return;
      if (!missingPairsInfo.capped.length) {
        statusText('No missing directed deadhead pairs to route.');
        return;
      }
      const ctrl = new AbortController();
      const token = (ui.routeToken || 0) + 1;
      const snapCtx = { lineId: p.lineId, day: M.day, fp: feedMeta(M).fingerprint };
      ui.routeToken = token;
      ui.routeCtrl = ctrl;
      ui.routingBusy = true;
      ui.routeStatus = 'Routing 0/' + missingPairsInfo.capped.length + ' pair(s)...';
      ui.routeErrors = [];
      ui.error = '';
      update();
      try {
        const res = await SR.routeMissingPairs({
          pairs: missingPairsInfo.capped,
          signal: ctrl.signal,
          onProgress: ({ index, total, pair, cached }) => {
            if (ui.routeToken !== token) return;
            ui.routeStatus = 'Routing ' + index + '/' + total + ': ' + pair.fromStopId + ' → ' + pair.toStopId + (cached ? ' (cached)' : '') + '...';
            const el = document.getElementById('scn-route-progress');
            if (el) el.textContent = ui.routeStatus;
          },
        });
        // Stale-state guard: discard if line/date/feed changed or newer action started!
        if (ui.routeToken !== token || !M.scn || M.scn.lineId !== snapCtx.lineId || M.day !== snapCtx.day || feedMeta(M).fingerprint !== snapCtx.fp) {
          return;
        }
        ui.routingBusy = false;
        ui.routeCtrl = null;
        ui.routeErrors = res.failed || [];
        if (res.succeeded.length > 0) {
          const merged = SR.mergeRoutedRowsIntoMatrix(M.scn.deadheadMatrix, res.succeeded, res.source);
          if (merged.ok) {
            M.scn = { ...M.scn, deadheadMatrix: merged.matrix };
          }
        }
        const msg = (res.cancelled ? 'Routing cancelled. ' : '')
          + 'Routed ' + res.succeeded.length + '/' + res.total + ' directed pair(s)'
          + (res.failed.length ? ' (' + res.failed.length + ' failed).' : '.')
          + (missingPairsInfo.overflowCount ? ' ' + missingPairsInfo.overflowCount + ' more remain (batch cap ' + SR.MAX_BATCH + ').' : '');
        ui.routeStatus = msg;
        statusText(msg);
        update();
      } catch (e) {
        if (ui.routeToken !== token) return;
        ui.routingBusy = false;
        ui.routeCtrl = null;
        ui.error = 'Auto-routing failed: ' + (e && e.message ? e.message : String(e));
        statusText(ui.error);
        update();
      }
    };

    const doCancelRoute = () => {
      if (ui.routeCtrl) ui.routeCtrl.abort();
      ui.routingBusy = false;
      ui.routeCtrl = null;
      ui.routeStatus = 'Routing cancelled by user.';
      statusText(ui.routeStatus);
      update();
    };

    const matrixFile = h('input', {
      type: 'file',
      accept: '.csv,.json',
      hidden: true,
      id: 'scn-matrix-file',
      onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; doImportMatrix(f); },
    });

    const projectFile = h('input', {
      type: 'file',
      accept: '.json',
      hidden: true,
      id: 'scn-project-file',
      onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; doOpenProject(f); },
    });

    const mapResult = comparison
      ? SV.renderMap({
        stops: M.feed.stops,
        groups: M.groups,
        editA: getEditFor(compA),
        editB: getEditFor(compB),
        days: M.data.days,
        day: M.day,
        scope: scope(),
        nameA: compA.name,
        nameB: compB.name,
      })
      : null;

    const cc = p.costConfig;
    const costInput = (label, key, attrs) => h('label', null, label, h('input', {
      type: 'number',
      step: 'any',
      min: key === 'deadheadSpeedKmh' ? '1' : '0',
      value: ui.costDraft[key],
      'data-key': 'scn-cost-' + key,
      oninput: (e) => { ui.costDraft[key] = e.target.value; },
      ...attrs,
    }));

    return [
      h('section', { class: 'blk-controls', 'aria-labelledby': 'scn-heading' },
        h('h3', { id: 'scn-heading' }, 'Scenario Planning (A/B)'),
        h('p', { class: 'update-hint' }, 'Freeze an immutable baseline, clone independent named variants, edit them using Timetable Studio and Vehicle Blocks, and compare line/date metrics offline by default (optional OSRM routing only on explicit click). Original GTFS files and other dates are preserved.'),
        ui.error && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, ui.error)),
        ui.warnings.map((w) => h('div', { class: 'scn-banner scn-banner-warn', role: 'status' }, w)),
        frozenBanner(M, h, btn, update, statusText),
        h('div', { class: 'pdf-actions' },
          btn('Save project (.json)', doSaveProject, { 'data-key': 'scn-save-project' }),
          btn('Open project (.json)', () => projectFile.click(), { 'data-key': 'scn-open-project' }),
          btn('Freeze snapshot', doFreeze, { 'data-key': 'scn-freeze' }),
          projectFile,
          btn('Export XLSX', doExportXlsx, { 'data-key': 'scn-export-xlsx', disabled: !comparison }),
          btn('Print / Save PDF report', doPrintPdf, { 'data-key': 'scn-export-pdf', disabled: !comparison }),
          btn('Import deadhead matrix', () => matrixFile.click(), { 'data-key': 'scn-import-matrix' }),
          p.deadheadMatrix && btn('Clear matrix', () => { M.scn = { ...M.scn, deadheadMatrix: null }; statusText('Cleared deadhead matrix.'); update(); }, { 'data-key': 'scn-clear-matrix' }),
          matrixFile),
        p.deadheadMatrix && h('div', { class: 'scn-banner scn-banner-ok', role: 'status', id: 'scn-matrix-status' },
          h('strong', null, 'Deadhead matrix: '), p.deadheadMatrix.filename || 'imported',
          ' · ', p.deadheadMatrix.rowCount, ' directed pair(s) · source: ', p.deadheadMatrix.source),
        SR && h('div', { class: 'scn-banner', id: 'scn-autoroute-panel' },
          h('strong', null, 'Automatic road routing (opt-in, offline by default): '),
          missingPairsInfo.routable.length > 0
            ? missingPairsInfo.routable.length + ' unique missing directed deadhead pair(s): '
              + missingPairsInfo.capped.slice(0, 6).map((x) => x.fromStopId + ' → ' + x.toStopId).join(', ')
              + (missingPairsInfo.routable.length > 6 ? '…' : '')
              + (missingPairsInfo.overflowCount ? ' (batch cap: ' + SR.MAX_BATCH + ' per click)' : '') + '.'
            : '0 missing directed deadhead pairs across compared plans (no request needed).',
          missingPairsInfo.skippedMissingCoords.length > 0 && h('p', { class: 'scn-note' },
            missingPairsInfo.skippedMissingCoords.length + ' missing pair(s) skipped due to missing stop coordinates: '
            + missingPairsInfo.skippedMissingCoords.map((x) => x.fromStopId + ' → ' + x.toStopId).join(', ')),
          h('p', { class: 'scn-note' },
            'Provider: router.project-osrm.org (driving profile, max 1 req/sec, cap ' + SR.MAX_BATCH + '/click). '
            + 'Only stop coordinates (lon, lat) are sent when you click the button — no GTFS feed, trip IDs, or other files are uploaded. '
            + 'Only proceed if you are permitted to share these coordinates; the provider may log requested coordinates and IP. Manual overrides are never overwritten. '
            + 'Map data © OpenStreetMap contributors · OSRM · ',
            h('a', { href: SR.FIX_MAP_URL, target: '_blank', rel: 'noopener noreferrer' }, 'Fix the map'), '.'),
          h('div', { class: 'pdf-actions', style: 'margin-top:6px;' },
            !ui.routingBusy && btn(
              missingPairsInfo.capped.length > 0
                ? 'Route ' + missingPairsInfo.capped.length + ' missing pair' + (missingPairsInfo.capped.length === 1 ? '' : 's') + ' (OSRM)'
                : 'No missing pairs to route',
              doAutoRoute,
              { 'data-key': 'scn-autoroute', disabled: !missingPairsInfo.capped.length }
            ),
            ui.routingBusy && btn('Cancel routing', doCancelRoute, { 'data-key': 'scn-autoroute-cancel' })),
          ui.routeStatus && h('p', { class: 'scn-note', id: 'scn-route-progress', role: 'status' }, ui.routeStatus),
          ui.routeErrors && ui.routeErrors.length > 0 && h('div', { class: 'pdf-box wrong', role: 'alert', style: 'margin-top:6px;' },
            ui.routeErrors.map((er) => h('p', { class: 'scn-note' }, er.fromStopId + ' → ' + er.toStopId + ': ' + er.error)))),
        h('div', { class: 'studio-row' },
          h('label', null, 'New variant name', h('input', {
            type: 'text',
            value: ui.newName,
            placeholder: 'e.g. Variant A (10-min peak)',
            'data-key': 'scn-name',
            oninput: (e) => { ui.newName = e.target.value; },
          })),
          btn('Clone active scenario', () => doClone(active.id, ui.newName), { class: 'primary', 'data-key': 'scn-clone' }))),

      h('section', { class: 'blk-controls', 'aria-labelledby': 'scn-list-heading' },
        h('h4', { id: 'scn-list-heading' }, 'Scenarios (' + p.scenarios.length + ')'),
        h('div', { class: 'scn-grid' }, p.scenarios.map((s) => {
          const isActive = s.id === p.activeId;
          const ed = getEditFor(s);
          const editSummary = Object.keys(ed.trips || {}).length + ' trip · ' + Object.keys(ed.blocks || {}).length + ' block · ' + (ed.made || []).length + ' new';
          return h('article', { class: 'scn-card' + (isActive ? ' scn-card-active' : '') },
            h('div', { class: 'scn-card-head' },
              h('strong', null, s.name),
              h('span', null,
                s.immutable && h('span', { class: 'scn-badge scn-badge-frozen' }, 'Frozen'),
                isActive && h('span', { class: 'scn-badge scn-badge-exact', style: 'margin-left:4px;' }, 'Active'))),
            h('p', { class: 'scn-note' }, editSummary + (s.notes ? ' · ' + s.notes : '')),
            ui.renamingId === s.id && h('div', { class: 'studio-row', style: 'margin-top:6px;' },
              h('input', { type: 'text', value: ui.renameDraft, 'aria-label': 'New name for ' + s.name, oninput: (e) => { ui.renameDraft = e.target.value; } }),
              btn('Save name', () => {
                const res = SC.renameScenario(M.scn, s.id, ui.renameDraft);
                if (!res.ok) { ui.error = res.error; statusText(res.error); update(); return; }
                ui.renamingId = null; ui.error = ''; M.scn = res.project; statusText('Renamed scenario.'); update();
              }),
              btn('Cancel', () => { ui.renamingId = null; update(); })),
            h('div', { class: 'pdf-actions', style: 'margin-top:6px;' },
              !isActive && btn('Switch', () => switchTo(M, s.id, update, statusText), { 'data-key': 'scn-switch-' + s.id }),
              btn('Clone', () => doClone(s.id, suggestName(M.scn)), { 'data-key': 'scn-clone-' + s.id }),
              !s.immutable && btn('Rename', () => { ui.renamingId = s.id; ui.renameDraft = s.name; update(); }, { 'data-key': 'scn-rename-' + s.id }),
              !s.immutable && btn('Delete', () => {
                if (!confirm('Delete scenario "' + s.name + '"?')) return;
                const res = SC.deleteScenario(M.scn, s.id);
                if (!res.ok) { ui.error = res.error; statusText(res.error); update(); return; }
                M.scn = res.project;
                M.scnHist.delete(s.id);
                M.hist = M.scnHist.get(M.scn.activeId) || makeHist(SC.getScenario(M.scn, M.scn.activeId).edit);
                statusText('Deleted scenario "' + s.name + '".');
                update();
              }, { 'data-key': 'scn-delete-' + s.id })));
        }))),

      h('section', { class: 'blk-controls', 'aria-labelledby': 'scn-cmp-heading' },
        h('h4', { id: 'scn-cmp-heading' }, 'Side-by-Side Comparison · ' + lineLabel + ' · ' + dateLabel),
        h('div', { class: 'scn-form-grid' },
          h('label', null, 'Scenario A (reference)', h('select', {
            'data-key': 'scn-compare-a',
            onchange: (e) => { M.scn = { ...M.scn, compareIds: { ...M.scn.compareIds, a: e.target.value } }; update(); },
          }, p.scenarios.map((s) => h('option', { value: s.id, selected: s.id === compA.id }, s.name)))),
          h('label', null, 'Scenario B (variant)', h('select', {
            'data-key': 'scn-compare-b',
            onchange: (e) => { M.scn = { ...M.scn, compareIds: { ...M.scn.compareIds, b: e.target.value || null } }; update(); },
          }, h('option', { value: '', selected: !compB }, '— Choose variant —'),
          p.scenarios.map((s) => h('option', { value: s.id, selected: compB && s.id === compB.id }, s.name))))),
        !comparison
          ? h('p', { class: 'update-hint' }, 'Clone a variant above to compare A vs B side by side.')
          : [
            h('div', { class: 'scn-scroll' },
              h('table', { class: 'scn-table' },
                h('thead', null, h('tr', null,
                  h('th', { scope: 'col' }, 'Metric'),
                  h('th', { scope: 'col' }, compA.name),
                  h('th', { scope: 'col' }, compB.name),
                  h('th', { scope: 'col', title: 'Right minus left' }, 'Delta (' + compB.name + ' − ' + compA.name + ')'))),
                h('tbody', null, [
                  ['Scheduled trips', '', comparison.a.scheduledTrips, comparison.b.scheduledTrips, comparison.deltas.scheduledTrips],
                  ['Vehicles', '', comparison.a.vehicles, comparison.b.vehicles, comparison.deltas.vehicles],
                  ['Service distance', cc.distanceUnit, comparison.a.serviceKm, comparison.b.serviceKm, comparison.deltas.serviceKm],
                  ['Deadhead distance', cc.distanceUnit, comparison.a.deadheadKm, comparison.b.deadheadKm, comparison.deltas.deadheadKm],
                  ['Vehicle hours', 'h', comparison.a.vehicleHours, comparison.b.vehicleHours, comparison.deltas.vehicleHours],
                  ['Operating cost', cc.currency, comparison.a.operatingCost, comparison.b.operatingCost, comparison.deltas.operatingCost],
                ].map(([label, unit, ma, mb, dl]) => h('tr', null,
                  h('th', { scope: 'row' }, label),
                  h('td', { class: 'num' }, fmtVal(ma, unit), ' ', badge(ma.status),
                    ma.reasons && ma.reasons.length > 0 && h('div', { class: 'scn-note' }, ma.reasons[0])),
                  h('td', { class: 'num' }, fmtVal(mb, unit), ' ', badge(mb.status),
                    mb.reasons && mb.reasons.length > 0 && h('div', { class: 'scn-note' }, mb.reasons[0])),
                  h('td', { class: 'num' }, fmtDelta(dl, unit),
                    dl.status === 'estimate' && h('span', null, ' ', badge('estimate')),
                    dl.reason && h('div', { class: 'scn-note' }, dl.reason))))))),
            h('p', { class: 'scn-note' }, 'Exact totals require complete distances, known transfers, zero conflicts and zero unassigned trips. Incomplete, unknown, infeasible or stale values are shown as “—” instead of partial numbers.'),
            h('details', { class: 'blk-controls', style: 'margin-top:10px;', open: Boolean(ui.openBreakdown), ontoggle: (e) => { ui.openBreakdown = e.target.open; } },
              h('summary', { 'data-key': 'scn-breakdown-summary' }, 'Time & Cost Breakdown (paid time includes layovers, no double counting)'),
              h('div', { class: 'scn-scroll' },
                h('table', { class: 'scn-table' },
                  h('thead', null, h('tr', null,
                    h('th', { scope: 'col' }, 'Component'),
                    h('th', { scope: 'col' }, compA.name),
                    h('th', { scope: 'col' }, compB.name),
                    h('th', { scope: 'col', title: 'Right minus left' }, 'Delta (' + compB.name + ' − ' + compA.name + ')'))),
                  h('tbody', null, [
                    ['Revenue trip hours', 'h', comparison.a.timeBreakdown?.revenueHours, comparison.b.timeBreakdown?.revenueHours, comparison.deltas.timeBreakdown?.revenueHours],
                    ['Deadhead hours', 'h', comparison.a.timeBreakdown?.deadheadHours, comparison.b.timeBreakdown?.deadheadHours, comparison.deltas.timeBreakdown?.deadheadHours],
                    ['Layover hours', 'h', comparison.a.timeBreakdown?.layoverHours, comparison.b.timeBreakdown?.layoverHours, comparison.deltas.timeBreakdown?.layoverHours],
                    ['Paid vehicle hours (total)', 'h', comparison.a.timeBreakdown?.paidVehicleHours, comparison.b.timeBreakdown?.paidVehicleHours, comparison.deltas.timeBreakdown?.paidVehicleHours],
                    ['Service km cost', cc.currency, comparison.a.operatingCost?.breakdown?.serviceCost, comparison.b.operatingCost?.breakdown?.serviceCost, comparison.deltas.costBreakdown?.serviceCost],
                    ['Deadhead km cost', cc.currency, comparison.a.operatingCost?.breakdown?.deadheadCost, comparison.b.operatingCost?.breakdown?.deadheadCost, comparison.deltas.costBreakdown?.deadheadCost],
                    ['Paid vehicle time cost', cc.currency, comparison.a.operatingCost?.breakdown?.paidVehicleHoursCost, comparison.b.operatingCost?.breakdown?.paidVehicleHoursCost, comparison.deltas.costBreakdown?.paidVehicleHoursCost],
                    ['Fixed vehicle/day cost', cc.currency, comparison.a.operatingCost?.breakdown?.vehicleFixedCost, comparison.b.operatingCost?.breakdown?.vehicleFixedCost, comparison.deltas.costBreakdown?.vehicleFixedCost],
                  ].map(([label, unit, va, vb, dl]) => h('tr', null,
                    h('th', { scope: 'row' }, label),
                    h('td', { class: 'num' }, (va !== null && va !== undefined) ? (va + ' ' + unit) : '—'),
                    h('td', { class: 'num' }, (vb !== null && vb !== undefined) ? (vb + ' ' + unit) : '—'),
                    h('td', { class: 'num' }, fmtDelta(dl, unit))))))),
              h('p', { class: 'scn-note' }, 'Service distance coverage (' + compA.name + '): '
                + comparison.a.serviceKm.source + (comparison.a.serviceKm.coverage ? ' (' + comparison.a.serviceKm.coverage.shapeDistTrips + ' shape_dist, ' + comparison.a.serviceKm.coverage.shapeGeometryTrips + ' shape_geom, ' + comparison.a.serviceKm.coverage.estimateTrips + ' estimate, ' + comparison.a.serviceKm.coverage.missingTrips + ' missing)' : '') + '.'),
              h('p', { class: 'scn-note' }, 'Assumption: all gaps within a vehicle block (including long layovers) count as paid vehicle time. Driver duties, split shifts, depot pull-in/out and actual accounting totals are excluded.')),
            h('h4', { style: 'margin-top:14px;' }, 'Directional Headways'),
            h('div', { class: 'scn-scroll' },
              h('table', { class: 'scn-table' },
                h('thead', null, h('tr', null,
                  h('th', { scope: 'col' }, 'Direction'),
                  h('th', { scope: 'col' }, compA.name),
                  h('th', { scope: 'col' }, compB.name),
                  h('th', { scope: 'col' }, 'Trip Delta'))),
                h('tbody', null, comparison.directions.map((d) => h('tr', null,
                  h('th', { scope: 'row' }, d.label),
                  h('td', null, (d.a ? d.a.tripCount : 0) + ' trips · ' + (d.a ? d.a.headwayLabel : 'No service')),
                  h('td', null, (d.b ? d.b.tripCount : 0) + ' trips · ' + (d.b ? d.b.headwayLabel : 'No service')),
                  h('td', { class: 'num' }, d.tripDelta !== null ? (d.tripDelta > 0 ? '+' : '') + d.tripDelta : '—')))))),
            mapResult && h('div', { class: 'scn-map-wrap' },
              h('h4', null, 'Map Comparison (Offline Schematic)'),
              mapResult.svg || h('p', { class: 'update-hint' }, mapResult.summary),
              h('ul', { class: 'scn-legend' },
                h('li', null, h('span', { class: 'scn-swatch', style: 'background:#0f766e;' }), 'Unchanged stop'),
                h('li', null, h('span', { class: 'scn-swatch', style: 'background:#b45309;border:2px solid #d97706;' }), 'Stop with shifted departure times')),
              h('p', { class: 'scn-note' }, mapResult.summary))]),

      h('details', { class: 'blk-controls', open: ui.openCost, ontoggle: (e) => { ui.openCost = e.target.open; } },
        h('summary', { 'data-key': 'scn-cost-summary' }, 'Operating Cost Assumptions (' + cc.currency + ' · ' + cc.distanceUnit + ')'),
        h('p', { class: 'scn-note' }, 'Formula: serviceKm × rate + deadheadKm × rate + vehicleHours × rate + vehicles × fixed/day. Visible in UI, XLSX and PDF exports.'),
        ui.costError && h('div', { class: 'pdf-box wrong', role: 'alert' }, h('p', null, ui.costError)),
        h('div', { class: 'scn-form-grid' },
          h('label', null, 'Currency', h('select', {
            'data-key': 'scn-cost-currency',
            onchange: (e) => { ui.costDraft.currency = e.target.value; },
          }, SC.ALLOWED_CURRENCIES.map((cur) => h('option', { value: cur, selected: ui.costDraft.currency === cur }, cur)))),
          h('label', null, 'shape_dist_traveled unit', h('select', {
            'data-key': 'scn-cost-shapedist-unit',
            onchange: (e) => { ui.costDraft.shapeDistUnit = e.target.value; },
          }, SC.ALLOWED_SHAPE_DIST_UNITS.map((u) => h('option', { value: u, selected: (ui.costDraft.shapeDistUnit || 'unknown') === u }, u === 'unknown' ? 'unknown (ignore column)' : u)))),
          costInput('Cost / service km', 'costPerServiceKm'),
          costInput('Cost / deadhead km', 'costPerDeadheadKm'),
          costInput('Cost / vehicle hour', 'costPerVehicleHour'),
          costInput('Cost / vehicle day', 'costPerVehicleDay'),
          costInput('Deadhead speed (km/h)', 'deadheadSpeedKmh')),
        h('div', { class: 'pdf-actions' },
          btn('Apply assumptions', () => {
            const check = SC.validateCostConfig(ui.costDraft);
            if (!check.ok) { ui.costError = check.error; statusText(check.error); update(); return; }
            ui.costError = '';
            M.scn = { ...M.scn, costConfig: check.config };
            ui.costDraft = { ...check.config };
            statusText('Updated operating cost assumptions.');
            update();
          }, { class: 'primary', 'data-key': 'scn-cost-apply' }),
          btn('Reset defaults', () => {
            ui.costError = '';
            M.scn = { ...M.scn, costConfig: { ...SC.DEFAULT_COST_CONFIG } };
            ui.costDraft = { ...SC.DEFAULT_COST_CONFIG };
            statusText('Reset operating cost assumptions to defaults.');
            update();
          }, { 'data-key': 'scn-cost-reset' })),
        h('p', { class: 'scn-note' }, cc.assumptionsNote)),
    ];
  }

  return { ensure, activeScenario, isBaselineActive, syncActiveEdit, switchTo, frozenBanner, panel };
}());
