/* TransfersUI: Transfer Review Center tab inside Timetable Studio (P15.3.0 - P15.3.2).
   Integrates stop clustering, movement classification, directed pair review, explicit bulk approval,
   rejection, manual override protection, Undo/Redo, reusable scoped rules, matrix & rules round-trip,
   offline SVG map, and opt-in P14.2 OSRM road routing strictly for eligible road deadheads. */
window.TransfersUI = (function () {
  'use strict';

  const TC = window.TransfersCore;
  const TV = window.TransfersView;
  const getRouting = () => window.ScenariosRouting || null;

  const isoOf = (d) => (Number.isInteger(d) ? new Date(d * 86400000).toISOString().slice(0, 10).replaceAll('-', '') : '');
  const fmtSec = (s) => {
    if (!Number.isFinite(s)) return '—';
    const r = Math.round(s);
    if (r < 60) return r + ' s';
    const m = Math.floor(r / 60), rem = r % 60;
    return r + ' s (' + m + ':' + String(rem).padStart(2, '0') + ')';
  };

  function feedFingerprint(M) {
    if (!M || !M.feed) return '';
    const f = M.feed;
    return [f.name || '', f.size || 0, f.routes ? f.routes.length : 0, f.stops ? f.stops.length : 0, f.range ? f.range.join('-') : ''].join('|');
  }

  function ensureState(M) {
    const fp = feedFingerprint(M);
    if (!M.trf || M.trf.feedFingerprint !== fp) {
      M.trf = {
        feedFingerprint: fp,
        hist: { list: [TC.emptyState(fp)], now: 0 },
        sourceView: 'duties', // 'duties' | 'blocks' | 'all_dates'
        clusterOnlyLine: true,
        clusterMaxDist: 250,
        selectedKeys: new Set(),
        selKey: '',
        bulkDuration: '120',
        bulkSimulation: false,
        bulkScopeDates: 'all',
        bulkNotes: '',
        drafts: {}, // key -> text
        ruleDraft: {
          fromStopId: '',
          toStopId: '',
          actor: 'vehicle',
          movementType: 'depot_rule',
          durationSec: '300',
          scopeLine: '*',
          scopeDirection: '*',
          scopeDates: 'all',
          notes: '',
        },
        openClusters: true,
        openRules: false,
        openRoundTrip: false,
        msg: '',
        msgErr: false,
        warnings: [],
        routingBusy: false,
        routeCtrl: null,
        routeToken: 0,
        routeStatus: '',
        routeErrors: [],
      };
    }
    return M.trf;
  }

  function currentState(M) {
    const u = ensureState(M);
    return u.hist.list[u.hist.now];
  }

  function pushState(M, nextState, msg, isErr = false) {
    const u = ensureState(M);
    u.hist.list = u.hist.list.slice(0, u.hist.now + 1);
    u.hist.list.push(TC.cloneState(nextState));
    if (u.hist.list.length > 100) u.hist.list.shift();
    u.hist.now = u.hist.list.length - 1;
    u.msg = msg || '';
    u.msgErr = Boolean(isErr);
  }

  function stepHistory(M, by, show, focusKey) {
    const u = ensureState(M);
    const to = Math.max(0, Math.min(u.hist.list.length - 1, u.hist.now + by));
    if (to === u.hist.now) return;
    u.hist.now = to;
    u.drafts = {};
    u.msg = by < 0 ? 'Transfer review change undone.' : 'Transfer review change redone.';
    u.msgErr = false;
    show(focusKey || (by < 0 ? 'trf undo' : 'trf redo'));
  }

  // Returns flat vehicle deadheads & driver travel maps incorporating Transfer Review state.
  // Safe to call from BlocksUI & DutiesUI; strictly feed-isolated.
  function effectiveTransfers(M, baseDeadheads = {}) {
    if (!M || !M.trf) {
      return { vehicleDeadheads: { ...(baseDeadheads || {}) }, vehicleSources: {}, driverTravel: {}, driverSources: {}, protectedKeys: new Set() };
    }
    const fp = feedFingerprint(M);
    if (M.trf.feedFingerprint !== fp) {
      return { vehicleDeadheads: { ...(baseDeadheads || {}) }, vehicleSources: {}, driverTravel: {}, driverSources: {}, protectedKeys: new Set() };
    }
    const route = M.feed && M.line >= 0 ? M.feed.routes[M.line] : null;
    const lineId = route ? route.id : '';
    const dateIso = isoOf(M.day);
    const deadheadMatrix = M.scn && M.scn.deadheadMatrix ? M.scn.deadheadMatrix : null;
    return TC.effectiveMaps({
      state: currentState(M),
      feedFingerprint: fp,
      lineId,
      dateIso,
      deadheadMatrix,
      legacyDeadheads: baseDeadheads,
    });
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

  function panel(ctx) {
    const { M, h, btn, statusText, dateText, show, update, scope } = ctx;
    const SR = getRouting();
    const u = ensureState(M);
    const st = currentState(M);
    const fp = feedFingerprint(M);
    const route = M.feed.routes[M.line];
    const lineId = route ? route.id : '';
    const dateIso = isoOf(M.day);
    const minLayover = (M.blk && Number.isFinite(M.blk.minLayover)) ? M.blk.minLayover : 300;
    const baseDeadheads = (M.blk && M.blk.deadheads) ? M.blk.deadheads : {};
    const deadheadMatrix = (M.scn && M.scn.deadheadMatrix) ? M.scn.deadheadMatrix : null;

    // Ensure duty eval & raw block dayInfo exist for accurate counts and before/after simulation.
    const rawDayInfo = (M.data && M.feed && window.BlocksCore && M.dayList.length)
      ? window.BlocksCore.buildDay(M.day, M.data.trips, M.data.mates, ctx.edit(), M.data.days, scope(), M.feed.stops, M.feed.routes, { minLayover, deadheads: baseDeadheads }, false)
      : { day: M.day, vehicles: [], unassigned: [], conflicts: [], unknownTransfers: [], stats: { vehicleCount: 0, assignedTrips: 0, unassignedTrips: 0, conflictCount: 0, unknownTransferCount: 0 } };

    // Build baseline duty eval with NO transfer review overrides so "Before" is always honest!
    const effDutyDayInfo = (window.DutiesUI && M.dty && M.dty.planningBlocks && Object.keys(M.dty.planningBlocks).length && window.DutiesCore.overlayPlanningBlocks)
      ? window.DutiesCore.overlayPlanningBlocks(rawDayInfo, M.dty.planningBlocks)
      : rawDayInfo;
    const dutyCfgBase = {
      ...(window.DutiesUI ? {
        preset: (M.dty && M.dty.preset) || 'standard',
        maxContinuousSec: ((M.dty && M.dty.maxContinuousMin) || 270) * 60,
        maxWorkingTimeSec: ((M.dty && M.dty.maxWorkingTimeMin) || 480) * 60,
        maxDutySpanSec: ((M.dty && M.dty.maxDutySpanMin) || 600) * 60,
        breakDurationSec: ((M.dty && M.dty.breakDurationMin) || 30) * 60,
        breakAfterSec: ((M.dty && M.dty.breakAfterMin) || 180) * 60,
        minRestSec: ((M.dty && M.dty.minRestMin) || 660) * 60,
        minHandoverSec: ((M.dty && M.dty.minHandoverMin) || 5) * 60,
        breaksPaid: Boolean(M.dty && M.dty.breaksPaid),
      } : {}),
      deadheads: baseDeadheads,
      deadheadSources: {},
      driverTravel: (M.dty && M.dty.driverTravel) || {},
    };
    const baseDutyState = window.DutiesCore.generateDuties(effDutyDayInfo, dutyCfgBase);
    const baseDutyEval = window.DutiesCore.evaluate(baseDutyState, effDutyDayInfo, dutyCfgBase);

    // Effective maps after Transfer Review Center approvals/overrides/rules/matrix.
    const afterMaps = TC.effectiveMaps({
      state: st,
      feedFingerprint: fp,
      lineId,
      dateIso,
      deadheadMatrix,
      legacyDeadheads: baseDeadheads,
    });
    const beforeMaps = {
      vehicleDeadheads: baseDeadheads,
      vehicleSources: {},
      driverTravel: (M.dty && M.dty.driverTravel) || {},
      driverSources: {},
    };

    const surveyRes = (M.blkData && M.blkData.survey) ? M.blkData.survey : null;

    // P15.3.0 clustering (line stops or whole feed)
    const lineStopIds = [...new Set((M.data.trips || []).flatMap((t) => [t.stops[0], t.stops[t.stops.length - 1]]))]
      .map((idx) => (M.feed.stops[idx] ? M.feed.stops[idx].id : ''))
      .filter(Boolean);
    const allLineStopIds = [...new Set((M.data.trips || []).flatMap((t) => t.stops || []))]
      .map((idx) => (M.feed.stops[idx] ? M.feed.stops[idx].id : ''))
      .filter(Boolean);
    const clusterResult = TC.suggestClusters({
      stops: M.feed.stops,
      trips: M.data.trips,
      routes: M.feed.routes,
      options: {
        maxDistanceM: u.clusterMaxDist,
        onlyStopIds: u.clusterOnlyLine ? allLineStopIds : null,
      },
    });

    // Review items from selected view (default: Driver Duties so Nysse tram 1 reproduces 307 trips & 261 unknown!)
    const items = TC.buildReviewItems({
      dayInfo: rawDayInfo,
      dutyEval: baseDutyEval,
      survey: surveyRes,
      sourceView: u.sourceView,
      stops: M.feed.stops,
      routes: M.feed.routes,
      trips: M.data.trips,
      clusterResult,
      state: st,
      feedFingerprint: fp,
      lineId,
      dateIso,
      minLayover,
      deadheadMatrix,
      legacyDeadheads: baseDeadheads,
    });

    // Before/after impact simulation
    const impact = TC.simulateImpact({
      dayInfo: effDutyDayInfo,
      dutyEval: baseDutyEval,
      trips: M.data.trips,
      mates: M.data.mates,
      edit: ctx.edit(),
      days: M.data.days,
      scope: scope(),
      stops: M.feed.stops,
      routes: M.feed.routes,
      minLayover,
      beforeMaps,
      afterMaps,
      day: M.day,
      sourceView: u.sourceView === 'duties' ? 'duties' : 'blocks',
    });

    // Refresh downstream views whenever Transfer Review mutates state.
    const commitAndRefresh = (nextState, msg, focusKey, isErr = false) => {
      pushState(M, nextState, msg, isErr);
      statusText(msg);
      if (update) update(msg, focusKey);
      else show(focusKey);
    };

    const getDraft = (it) => {
      if (Object.prototype.hasOwnProperty.call(u.drafts, it.key)) return u.drafts[it.key];
      return it.resolved.known ? String(it.resolved.seconds) : '';
    };

    const doApproveOne = (it, asManual = false, asSimulation = false) => {
      const raw = getDraft(it);
      const secs = TC.parseDurationSec(raw);
      if (secs === null) {
        u.msg = 'Enter a valid duration in seconds (or MM:SS) for ' + it.fromStopId + ' → ' + it.toStopId + ' before approving. No value is inferred.';
        u.msgErr = true;
        statusText(u.msg);
        show('trf-dur-' + it.key);
        return;
      }
      const res = TC.approvePair(st, {
        fromStopId: it.fromStopId,
        toStopId: it.toStopId,
        actor: it.actor,
        durationSec: secs,
        movementType: it.movementType,
        simulation: asSimulation,
        operatorConfirmed: !asSimulation && !it.hasMate,
        manualOverride: asManual,
        scopeDates: u.bulkScopeDates,
        dateTag: dateIso,
        scopeLine: '*',
        notes: asSimulation ? 'Test simulation — not operator-confirmed duration' : '',
      });
      if (!res.ok) { u.msg = res.error; u.msgErr = true; show(); return; }
      const gapWarn = (it.minGapSec !== null && secs > it.minGapSec)
        ? ' WARNING: ' + secs + ' s exceeds the minimum available gap of ' + it.minGapSec + ' s (will create conflict!).'
        : '';
      commitAndRefresh(
        res.state,
        (asManual ? 'Saved protected manual override ' : 'Approved ') + it.fromStopId + ' → ' + it.toStopId + ' = ' + secs + ' s' + (asSimulation ? ' (simulation, not operator-confirmed).' : '.') + gapWarn,
        'trf-approve-' + it.key,
        Boolean(gapWarn)
      );
    };

    const doRejectOne = (it) => {
      const res = TC.rejectPair(st, { fromStopId: it.fromStopId, toStopId: it.toStopId, actor: it.actor, reason: 'Rejected in Transfer Review Center' });
      if (!res.ok) { u.msg = res.error; u.msgErr = true; show(); return; }
      delete u.drafts[it.key];
      commitAndRefresh(res.state, 'Rejected ' + it.fromStopId + ' → ' + it.toStopId + ' (' + it.actor + '). Duration remains unresolved.', 'trf-reject-' + it.key);
    };

    const doClearOne = (it) => {
      const res = TC.clearDecision(st, { fromStopId: it.fromStopId, toStopId: it.toStopId, actor: it.actor });
      if (!res.ok) return;
      delete u.drafts[it.key];
      commitAndRefresh(res.state, 'Cleared decision for ' + it.fromStopId + ' → ' + it.toStopId + '. Reverted to unknown/matrix.', 'trf-clear-' + it.key);
    };

    const doBulkApprove = () => {
      const chosen = items.filter((it) => u.selectedKeys.has(it.key));
      if (!chosen.length) {
        u.msg = 'Select at least one directed pair checkbox before bulk approving.';
        u.msgErr = true;
        statusText(u.msg);
        show('trf bulk-approve');
        return;
      }
      const secs = TC.parseDurationSec(u.bulkDuration);
      if (secs === null) {
        u.msg = 'Enter a valid bulk duration in seconds (0 to 43200) or MM:SS. No value is inferred.';
        u.msgErr = true;
        statusText(u.msg);
        show('trf bulk-dur');
        return;
      }
      const res = TC.bulkApprovePairs(
        st,
        chosen.map((it) => ({
          fromStopId: it.fromStopId,
          toStopId: it.toStopId,
          actor: it.actor,
          durationSec: secs,
          movementType: it.movementType,
          notes: u.bulkNotes || (u.bulkSimulation ? 'Test simulation — not operator-confirmed duration' : 'Bulk approved in Transfer Review Center'),
        })),
        {
          simulation: u.bulkSimulation,
          operatorConfirmed: !u.bulkSimulation,
          scopeDates: u.bulkScopeDates,
          dateTag: dateIso,
          allowOverwriteManual: false,
        }
      );
      for (const it of chosen) delete u.drafts[it.key];
      u.selectedKeys.clear();
      const note = 'Bulk approved ' + res.applied + ' pair(s) at ' + secs + ' s'
        + (u.bulkSimulation ? ' (simulation — not operator-confirmed)' : '')
        + (res.skippedProtected ? '; ' + res.skippedProtected + ' protected manual override(s) preserved.' : '.');
      commitAndRefresh(res.state, note, 'trf bulk-approve');
    };

    // Road-routing eligible missing pairs (strictly road_deadhead + road vehicle mode + missing duration + valid coords!)
    const eligibleToRoute = items
      .filter((it) => it.roadRoutingEligible && !it.resolved.known && !it.resolved.protected && it.fromLat !== '' && it.fromLon !== '' && it.toLat !== '' && it.toLon !== '')
      .map((it) => ({
        fromStopId: it.fromStopId,
        toStopId: it.toStopId,
        fromName: it.fromName,
        toName: it.toName,
        fromLat: Number(it.fromLat),
        fromLon: Number(it.fromLon),
        toLat: Number(it.toLat),
        toLon: Number(it.toLon),
      }));
    const excludedNonRoad = items.filter((it) => !it.roadRoutingEligible && !it.resolved.known);

    const doRouteEligible = async () => {
      if (!SR || u.routingBusy || !eligibleToRoute.length) return;
      const batch = eligibleToRoute.slice(0, SR.MAX_BATCH);
      const ctrl = new AbortController();
      const token = (u.routeToken || 0) + 1;
      const snapFp = fp;
      u.routeToken = token;
      u.routeCtrl = ctrl;
      u.routingBusy = true;
      u.routeStatus = 'Routing 0/' + batch.length + ' eligible road deadhead pair(s)...';
      u.routeErrors = [];
      show();
      try {
        const res = await SR.routeMissingPairs({
          pairs: batch,
          signal: ctrl.signal,
          onProgress: ({ index, total, pair, cached }) => {
            if (u.routeToken !== token) return;
            u.routeStatus = 'Routing ' + index + '/' + total + ': ' + pair.fromStopId + ' → ' + pair.toStopId + (cached ? ' (cached)' : '') + '...';
            const el = document.getElementById('trf-route-progress');
            if (el) el.textContent = u.routeStatus;
          },
        });
        if (u.routeToken !== token || feedFingerprint(M) !== snapFp) return;
        u.routingBusy = false;
        u.routeCtrl = null;
        u.routeErrors = res.failed || [];
        if (res.succeeded.length > 0 && M.scn) {
          const merged = SR.mergeRoutedRowsIntoMatrix(M.scn.deadheadMatrix, res.succeeded, res.source);
          if (merged.ok) M.scn = { ...M.scn, deadheadMatrix: merged.matrix };
        }
        // Keep routed results as matrix proposals (NOT auto-approved operator durations!)
        let nextSt = TC.cloneState(currentState(M));
        let added = 0, skippedManual = 0;
        for (const row of res.succeeded) {
          const sk = TC.scopedPairKey(row.from_stop_id, row.to_stop_id, 'vehicle');
          if (nextSt.manualOverrides[sk]) { skippedManual++; continue; }
          nextSt.drafts[sk] = String(row.duration_sec);
          added++;
        }
        u.routeStatus = (res.cancelled ? 'Routing cancelled. ' : '')
          + 'Routed ' + res.succeeded.length + '/' + res.total + ' road pair(s) via OSRM'
          + (skippedManual ? ' (' + skippedManual + ' manual override(s) protected)' : '')
          + (added ? '. Review durations in the table and explicitly approve.' : '.');
        if (added > 0) commitAndRefresh(nextSt, u.routeStatus, 'trf-route-btn');
        else show('trf-route-btn');
      } catch (e) {
        if (u.routeToken !== token) return;
        u.routingBusy = false;
        u.routeCtrl = null;
        u.routeStatus = 'Routing failed: ' + (e && e.message ? e.message : String(e));
        show();
      }
    };

    const doExportMatrixCsv = () => {
      const csv = TC.exportMatrixCsv(st, M.feed.stops, deadheadMatrix);
      downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), 'transfer-matrix-' + (route.short || route.id) + '.csv');
      statusText('Exported directed transfer matrix CSV.');
    };
    const doExportMatrixJson = () => {
      const json = TC.exportMatrixJson(st, M.feed.stops, deadheadMatrix);
      downloadBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), 'transfer-matrix-' + (route.short || route.id) + '.json');
      statusText('Exported directed transfer matrix JSON.');
    };
    const doImportMatrix = async (file) => {
      if (!file) return;
      try {
        const text = await file.text();
        const res = TC.importMatrixIntoState(st, { text, filename: file.name, protectManual: true });
        if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(u.msg); show(); return; }
        u.drafts = {};
        commitAndRefresh(
          res.state,
          'Imported ' + res.imported + ' directed transfer row(s) from ' + file.name + (res.skippedManual ? ' (' + res.skippedManual + ' manual override(s) preserved).' : '.'),
          'trf undo'
        );
      } catch (e) {
        u.msg = 'Could not read matrix file: ' + e.message;
        u.msgErr = true;
        show();
      }
    };
    const doExportRules = () => {
      const json = TC.exportRulesJson(st, fp);
      downloadBlob(new Blob([json], { type: 'application/json;charset=utf-8' }), 'transfer-rules-' + (route.short || route.id) + '.json');
      statusText('Exported scoped transfer rules JSON.');
    };
    const doImportRules = async (file) => {
      if (!file) return;
      try {
        const text = await file.text();
        const res = TC.importRulesJson(text, fp);
        if (!res.ok) { u.msg = res.error; u.msgErr = true; statusText(u.msg); show(); return; }
        u.warnings = res.warnings || [];
        u.drafts = {};
        commitAndRefresh(res.state, 'Imported rules JSON (' + res.state.rules.length + ' rule(s), ' + Object.keys(res.state.manualOverrides).length + ' manual override(s), ' + Object.keys(res.state.approved).length + ' approved).', 'trf undo');
      } catch (e) {
        u.msg = 'Could not read rules file: ' + e.message;
        u.msgErr = true;
        show();
      }
    };

    const matrixInput = h('input', { type: 'file', accept: '.csv,.json', hidden: true, id: 'trf-matrix-file', onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; doImportMatrix(f); } });
    const rulesInput = h('input', { type: 'file', accept: '.json', hidden: true, id: 'trf-rules-file', onchange: (e) => { const f = e.target.files[0]; e.target.value = ''; doImportRules(f); } });

    const mapOut = TV.renderMap({
      items,
      clusters: clusterResult.clusters.filter((c) => items.some((it) => c.stopIds.includes(it.fromStopId) || c.stopIds.includes(it.toStopId)) || clusterResult.clusters.length <= 20),
      stops: M.feed.stops,
      selectedKey: u.selKey,
      onSelect: (k) => { u.selKey = k; show(); },
    });

    const unkCount = impact ? impact.unknownAfter : items.filter((it) => !it.resolved.known).reduce((s, x) => s + x.count, 0);
    const confCount = impact ? impact.conflictsAfter : items.filter((it) => it.hasConflict).reduce((s, x) => s + x.overWindowCount, 0);
    const tripsCount = impact ? impact.tripsAfter : (M.data.trips || []).length;
    const stopOptions = allLineStopIds.map((id) => M.feed.stops.find((s) => s.id === id)).filter(Boolean).sort((a, b) => TC.compareId(a.id, b.id));
    if (!u.ruleDraft.fromStopId && stopOptions.length) u.ruleDraft.fromStopId = stopOptions[0].id;
    if (!u.ruleDraft.toStopId && stopOptions.length > 1) u.ruleDraft.toStopId = stopOptions[1].id;

    return [
      h('h3', {}, 'Transfer Review Center'),
      h('div', { class: 'trf-banner', role: 'note' },
        h('b', {}, 'Explicit review only — no automatic approvals or inferred zeros: '),
        'Offline by default. Directed pairs (A → B vs B → A), vehicle deadheads vs driver walks, manual overrides, dates, and feed isolation (',
        h('code', {}, M.feed.name), ') are strictly preserved.'),

      u.msg && h('div', { id: 'trf-msg', class: u.msgErr ? 'trf-err' : 'trf-banner', role: u.msgErr ? 'alert' : 'status' }, u.msg),
      u.warnings.map((w) => h('div', { class: 'trf-warn', role: 'status' }, w)),

      h('div', { class: 'update-counts trf-stats', role: 'region', 'aria-label': 'Transfer review summary' },
        h('div', { class: 'ok' }, h('b', { id: 'trf-stat-trips' }, String(tripsCount)), h('span', {}, 'Trips (' + dateText(M.day).split(' ').slice(0, 3).join(' ') + ')')),
        h('div', { class: unkCount ? 'unk' : 'ok' }, h('b', { id: 'trf-stat-unknown' }, String(unkCount)), h('span', {}, 'Unknown transitions')),
        h('div', { class: confCount ? 'bad' : 'ok' }, h('b', { id: 'trf-stat-conflicts' }, String(confCount)), h('span', {}, 'Conflicts / too-long')),
        h('div', {}, h('b', { id: 'trf-stat-pairs' }, String(items.length)), h('span', {}, 'Directed pairs')),
        h('div', {}, h('b', { id: 'trf-stat-clusters' }, String(clusterResult.clusters.length)), h('span', {}, 'Suggested clusters')),
        h('div', {}, h('b', { id: 'trf-stat-overrides' }, String(Object.keys(st.manualOverrides).length)), h('span', {}, 'Protected overrides'))
      ),

      h('div', { class: 'trf-controls' },
        h('div', { class: 'studio-row' },
          h('label', {}, 'Transition view',
            h('select', { 'data-key': 'trf source-view', onchange: (e) => { u.sourceView = e.target.value; u.selectedKeys.clear(); show('trf source-view'); } },
              h('option', { value: 'duties', selected: u.sourceView === 'duties' }, 'Driver Duties transitions (within-duty, ' + baseDutyEval.stats.unknownTransferCount + ' unk)'),
              h('option', { value: 'blocks', selected: u.sourceView === 'blocks' }, 'Vehicle Blocks transitions (incl. cross-line mates, ' + rawDayInfo.stats.unknownTransferCount + ' unk)'),
              h('option', { value: 'all_dates', selected: u.sourceView === 'all_dates' }, 'All selected dates survey')
            )
          ),
          h('div', { class: 'pdf-actions' },
            btn('Undo transfer edit', () => stepHistory(M, -1, (f) => (update ? update('Transfer review change undone.', f) : show(f)), 'trf undo'), { 'data-key': 'trf undo', disabled: !u.hist.now, 'aria-keyshortcuts': 'Control+Z' }),
            btn('Redo transfer edit', () => stepHistory(M, 1, (f) => (update ? update('Transfer review change redone.', f) : show(f)), 'trf redo'), { 'data-key': 'trf redo', disabled: u.hist.now >= u.hist.list.length - 1, 'aria-keyshortcuts': 'Control+Y' })
          )
        )
      ),

      impact && h('section', { class: 'trf-controls', 'aria-labelledby': 'trf-impact-title' },
        h('h4', { id: 'trf-impact-title', style: 'margin:0 0 6px' }, 'Before / After Impact Preview (' + (impact.view === 'duties' ? 'Driver Duties' : 'Vehicle Blocks') + ')'),
        h('table', { class: 'trf-impact-table', id: 'trf-impact-table' },
          h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Metric'), h('th', { scope: 'col' }, 'Before'), h('th', { scope: 'col' }, 'After'), h('th', { scope: 'col' }, 'Delta'))),
          h('tbody', {},
            h('tr', {}, h('td', {}, 'Trips (must never lose trips)'), h('td', {}, String(impact.tripsBefore)), h('td', {}, String(impact.tripsAfter)), h('td', {}, impact.lostTrips === 0 ? '0 (ok)' : ('-' + impact.lostTrips + ' LOST!'))),
            h('tr', {}, h('td', {}, 'Unknown transitions'), h('td', {}, String(impact.unknownBefore)), h('td', {}, String(impact.unknownAfter)), h('td', {}, String(impact.unknownAfter - impact.unknownBefore))),
            h('tr', {}, h('td', {}, 'Hard conflicts / too-long'), h('td', {}, String(impact.conflictsBefore)), h('td', {}, String(impact.conflictsAfter)), h('td', {}, String(impact.conflictsAfter - impact.conflictsBefore)))
          )
        ),
        impact.tooLongCount > 0 && h('div', { class: 'trf-err', id: 'trf-too-long-alert', role: 'alert' },
          h('b', {}, impact.tooLongCount + ' transition(s) exceed the available schedule window! '),
          impact.tooLongSample.slice(0, 4).map((x) => x.fromStopId + ' → ' + x.toStopId + ' (gap ' + x.gap + ' s < ' + x.required + ' s)').join(' · '))
      ),

      h('section', { class: 'trf-map-wrap', 'aria-labelledby': 'trf-map-title' },
        h('h4', { id: 'trf-map-title', style: 'margin:0 0 6px' }, 'Cluster & Directed Transfer Map (offline)'),
        mapOut.svg || h('p', { class: 'trf-note' }, mapOut.summary),
        h('ul', { class: 'trf-legend' },
          h('li', {}, h('span', { class: 'trf-chip unk', 'aria-hidden': 'true' }), 'Unknown (requires input)'),
          h('li', {}, h('span', { class: 'trf-chip', 'aria-hidden': 'true' }), 'Approved / rule / matrix'),
          h('li', {}, h('span', { class: 'trf-chip bad', 'aria-hidden': 'true' }), 'Too-long / conflict'),
          h('li', {}, h('span', { class: 'trf-chip rej', 'aria-hidden': 'true' }), 'Rejected')
        ),
        h('p', { class: 'trf-note' }, mapOut.summary)
      ),

      h('section', { class: 'trf-controls', 'aria-labelledby': 'trf-pairs-title' },
        h('h4', { id: 'trf-pairs-title', style: 'margin:0 0 6px' }, 'Directed Transfer Pairs (' + items.length + ')'),
        items.length > 0 && h('div', { class: 'studio-row' },
          h('label', {}, 'Bulk duration (s or MM:SS)',
            h('input', { type: 'text', inputmode: 'numeric', value: u.bulkDuration, 'data-key': 'trf bulk-dur', oninput: (e) => { u.bulkDuration = e.target.value; } })
          ),
          h('label', {}, 'Apply scope',
            h('select', { 'data-key': 'trf bulk-scope', onchange: (e) => { u.bulkScopeDates = e.target.value; } },
              h('option', { value: 'all', selected: u.bulkScopeDates === 'all' }, 'All dates (current feed)'),
              h('option', { value: 'date_local', selected: u.bulkScopeDates === 'date_local' }, 'Date-local (' + dateIso + ')')
            )
          ),
          h('label', { class: 'pdf-check' },
            h('input', { type: 'checkbox', checked: u.bulkSimulation, 'data-key': 'trf bulk-sim', onchange: (e) => { u.bulkSimulation = e.target.checked; } }),
            'Mark as test simulation (not operator-confirmed)'
          ),
          btn('Select all unknown', () => { u.selectedKeys = new Set(items.filter((it) => !it.resolved.known).map((it) => it.key)); show(); }, { 'data-key': 'trf select-unk' }),
          btn('Bulk approve selected (' + u.selectedKeys.size + ')', doBulkApprove, { 'data-key': 'trf bulk-approve', class: 'primary', disabled: !u.selectedKeys.size })
        ),
        !items.length
          ? h('p', { class: 'trf-note' }, 'No different-stop transitions found in this view (' + u.sourceView + '). Same-stop transitions are always 0 s.')
          : h('div', { class: 'trf-scroll' },
            h('table', { class: 'trf-table', id: 'trf-pairs-table' },
              h('thead', {}, h('tr', {},
                h('th', { scope: 'col' }, 'Sel'),
                h('th', { scope: 'col' }, 'Directed pair'),
                h('th', { scope: 'col' }, 'Count'),
                h('th', { scope: 'col' }, 'Type / actor'),
                h('th', { scope: 'col' }, 'Window (min–max)'),
                h('th', { scope: 'col' }, 'Status / source'),
                h('th', { scope: 'col' }, 'Duration (s)'),
                h('th', { scope: 'col' }, 'Actions')
              )),
              h('tbody', {}, items.map((it) => {
                const rowCls = it.hasConflict ? 'trf-row-bad' : (it.resolved.known ? 'trf-row-ok' : '') + (it.key === u.selKey ? ' trf-row-sel' : '');
                const badgeCls = it.hasConflict ? 'bad' : it.resolved.status;
                return h('tr', { class: rowCls.trim(), 'data-pair-key': it.key },
                  h('td', {}, h('input', { type: 'checkbox', checked: u.selectedKeys.has(it.key), 'aria-label': 'Select ' + it.fromStopId + ' to ' + it.toStopId, 'data-key': 'trf-chk-' + it.key, onchange: (e) => { if (e.target.checked) u.selectedKeys.add(it.key); else u.selectedKeys.delete(it.key); show(); } })),
                  h('td', {},
                    h('b', {}, it.fromStopId + ' → ' + it.toStopId),
                    h('div', { class: 'trf-note' }, it.fromName + ' → ' + it.toName + (it.distanceM !== null ? ' · ' + it.distanceM + ' m' : '')),
                    it.cluster && h('div', { class: 'trf-note' }, 'Cluster: ' + it.cluster.id + ' (' + it.clusterConfidence + ')'),
                    h('div', { class: 'trf-note' }, 'Reverse ' + it.toStopId + ' → ' + it.fromStopId + ': ' + (it.reverseResolved.known ? it.reverseResolved.seconds + ' s' : it.reverseResolved.status))
                  ),
                  h('td', {}, h('b', {}, String(it.count)), it.hasMate && h('div', { class: 'trf-note' }, 'incl. other line')),
                  h('td', {},
                    h('span', { class: 'trf-badge ' + (it.actor === 'driver' ? 'manual' : 'rule') }, it.movementLabel),
                    h('div', { class: 'trf-note' }, 'actor: ' + it.actor + ' · mode: ' + it.mode),
                    h('div', { class: 'trf-note' }, it.roadRoutingEligible ? 'OSRM road-routing eligible' : 'No car OSRM routing')
                  ),
                  h('td', {},
                    it.minGapSec !== null ? (it.minGapSec + '–' + it.maxGapSec + ' s') : '—',
                    it.medianGapSec !== null && h('div', { class: 'trf-note' }, 'median ' + it.medianGapSec + ' s'),
                    it.overWindowCount > 0 && h('div', { class: 'trf-note', style: 'color:#a8371f;font-weight:700' }, it.overWindowCount + ' over window!')
                  ),
                  h('td', {},
                    h('span', { class: 'trf-badge ' + badgeCls }, it.hasConflict ? 'conflict' : it.resolved.status),
                    h('div', { class: 'trf-note' }, 'source: ' + it.resolved.source),
                    it.resolved.simulation && h('div', { class: 'trf-note', style: 'color:#9a5400' }, 'simulation (not confirmed)'),
                    it.resolved.protected && h('div', { class: 'trf-note', style: 'color:#1e3a8a' }, 'protected override')
                  ),
                  h('td', {},
                    h('input', {
                      type: 'text',
                      inputmode: 'numeric',
                      value: getDraft(it),
                      placeholder: 'sec',
                      'aria-label': 'Duration seconds for ' + it.fromStopId + ' to ' + it.toStopId,
                      'data-key': 'trf-dur-' + it.key,
                      oninput: (e) => { u.drafts[it.key] = e.target.value; },
                    })
                  ),
                  h('td', {},
                    h('div', { class: 'pdf-actions', style: 'gap:4px' },
                      btn('Approve', () => doApproveOne(it, false, u.bulkSimulation), { 'data-key': 'trf-approve-' + it.key }),
                      btn('Lock override', () => doApproveOne(it, true, false), { 'data-key': 'trf-lock-' + it.key, title: 'Save as protected manual override' }),
                      btn('Reject', () => doRejectOne(it), { 'data-key': 'trf-reject-' + it.key }),
                      (it.resolved.known || it.resolved.status === 'rejected') && btn('Clear', () => doClearOne(it), { 'data-key': 'trf-clear-' + it.key })
                    )
                  )
                );
              }))
            )
          )
      ),

      SR && h('section', { class: 'trf-controls', id: 'trf-routing-box' },
        h('h4', { style: 'margin:0 0 6px' }, 'Opt-in Road Routing (reuses P14.2 OSRM guardrails)'),
        h('p', { class: 'trf-note' },
          'Eligible road deadheads missing duration: ' + eligibleToRoute.length
          + (eligibleToRoute.length ? ' (' + eligibleToRoute.slice(0, 6).map((p) => p.fromStopId + '→' + p.toStopId).join(', ') + ')' : '')
          + '. Excluded (non-road / rail / tram / turnaround / driver walk): ' + excludedNonRoad.length + '.'),
        h('p', { class: 'trf-note' },
          'Offline by default. Sends only public stop coordinates (lon, lat) to router.project-osrm.org (max 1 req/sec, cap ' + SR.MAX_BATCH + '/click). '
          + 'Manual overrides are never overwritten. Results populate drafts for review — never auto-approved. '
          + 'Map data © OpenStreetMap contributors · OSRM.'),
        h('div', { class: 'pdf-actions', style: 'margin-top:6px' },
          !u.routingBusy && btn(
            eligibleToRoute.length ? 'Route ' + Math.min(eligibleToRoute.length, SR.MAX_BATCH) + ' eligible road pair(s) (OSRM)' : 'No eligible road deadheads to route',
            doRouteEligible,
            { 'data-key': 'trf-route-btn', disabled: !eligibleToRoute.length }
          ),
          u.routingBusy && btn('Cancel routing', () => { if (u.routeCtrl) u.routeCtrl.abort(); u.routingBusy = false; u.routeCtrl = null; show(); }, { 'data-key': 'trf-route-cancel' })
        ),
        u.routeStatus && h('p', { class: 'trf-note', id: 'trf-route-progress', role: 'status' }, u.routeStatus)
      ),

      h('details', { class: 'trf-controls', open: u.openClusters, ontoggle: (e) => { u.openClusters = e.target.open; } },
        h('summary', { 'data-key': 'trf clusters-summary' }, 'Stop Clustering Suggestions — P15.3.0 (' + clusterResult.clusters.length + ' cluster(s), GTFS IDs preserved)'),
        h('div', { class: 'studio-row' },
          h('label', {}, 'Max distance (m)',
            h('select', { 'data-key': 'trf cluster-dist', onchange: (e) => { u.clusterMaxDist = Number(e.target.value); show('trf cluster-dist'); } },
              [100, 150, 250, 400, 600].map((m) => h('option', { value: String(m), selected: u.clusterMaxDist === m }, m + ' m'))
            )
          ),
          h('label', { class: 'pdf-check' },
            h('input', { type: 'checkbox', checked: u.clusterOnlyLine, 'data-key': 'trf cluster-line-only', onchange: (e) => { u.clusterOnlyLine = e.target.checked; show(); } }),
            'Only stops served by active line'
          )
        ),
        !clusterResult.clusters.length
          ? h('p', { class: 'trf-note' }, 'No multi-stop clusters suggested within ' + u.clusterMaxDist + ' m.')
          : h('div', { class: 'trf-cluster-grid', id: 'trf-cluster-grid' }, clusterResult.clusters.slice(0, 60).map((cl) =>
            h('article', { class: 'trf-cluster-card' },
              h('h5', {}, h('span', {}, cl.label), h('span', { class: 'trf-badge ' + cl.confidence }, cl.confidence + ' (' + cl.score + ')')),
              h('p', { class: 'trf-note' }, h('b', {}, 'GTFS IDs: '), cl.stopIds.join(', ') + ' · max ' + cl.maxDistanceM + ' m' + (cl.modes.length ? ' · mode: ' + cl.modes.join(', ') : '')),
              cl.reasons.length > 0 && h('ul', {}, cl.reasons.map((r) => h('li', {}, r))),
              cl.ambiguities.length > 0 && h('p', { class: 'trf-note', style: 'color:#9a5400' }, h('b', {}, 'Ambiguity: '), cl.ambiguities.join('; '))
            )
          ))
      ),

      h('details', { class: 'trf-controls', open: u.openRules, ontoggle: (e) => { u.openRules = e.target.open; } },
        h('summary', { 'data-key': 'trf rules-summary' }, 'Reusable Scoped Rules & Depot Rules (' + st.rules.length + ')'),
        h('div', { class: 'studio-row' },
          h('label', {}, 'From stop', h('select', { 'data-key': 'trf rule-from', onchange: (e) => { u.ruleDraft.fromStopId = e.target.value; } }, stopOptions.map((s) => h('option', { value: s.id, selected: u.ruleDraft.fromStopId === s.id }, s.id + ' · ' + s.name)))),
          h('label', {}, 'To stop', h('select', { 'data-key': 'trf rule-to', onchange: (e) => { u.ruleDraft.toStopId = e.target.value; } }, stopOptions.map((s) => h('option', { value: s.id, selected: u.ruleDraft.toStopId === s.id }, s.id + ' · ' + s.name)))),
          h('label', {}, 'Type', h('select', { 'data-key': 'trf rule-type', onchange: (e) => { u.ruleDraft.movementType = e.target.value; if (e.target.value === 'driver_walk') u.ruleDraft.actor = 'driver'; } }, Object.values(TC.MOVEMENT_TYPES).map((mt) => h('option', { value: mt.id, selected: u.ruleDraft.movementType === mt.id }, mt.label)))),
          h('label', {}, 'Actor', h('select', { 'data-key': 'trf rule-actor', onchange: (e) => { u.ruleDraft.actor = e.target.value; } }, h('option', { value: 'vehicle', selected: u.ruleDraft.actor === 'vehicle' }, 'vehicle'), h('option', { value: 'driver', selected: u.ruleDraft.actor === 'driver' }, 'driver'))),
          h('label', {}, 'Duration (s)', h('input', { type: 'text', inputmode: 'numeric', value: u.ruleDraft.durationSec, 'data-key': 'trf rule-dur', oninput: (e) => { u.ruleDraft.durationSec = e.target.value; } })),
          h('label', {}, 'Date scope', h('select', { 'data-key': 'trf rule-dates', onchange: (e) => { u.ruleDraft.scopeDates = e.target.value; } }, h('option', { value: 'all', selected: u.ruleDraft.scopeDates === 'all' }, 'All dates'), h('option', { value: 'date_local', selected: u.ruleDraft.scopeDates === 'date_local' }, 'Only ' + dateIso))),
          btn('Add rule', () => {
            const res = TC.addOrUpdateRule(st, {
              ...u.ruleDraft,
              scopeFeed: fp,
              dateList: u.ruleDraft.scopeDates === 'date_local' ? [dateIso] : [],
              operatorConfirmed: true,
            });
            if (!res.ok) { u.msg = res.error; u.msgErr = true; show(); return; }
            commitAndRefresh(res.state, 'Added scoped rule ' + res.rule.id + ': ' + res.rule.fromStopId + ' → ' + res.rule.toStopId + ' (' + res.rule.durationSec + ' s, ' + res.rule.actor + ').', 'trf rules-summary');
          }, { 'data-key': 'trf rule-add', class: 'primary' })
        ),
        st.rules.length > 0 && h('div', { class: 'trf-scroll' },
          h('table', { class: 'trf-table' },
            h('thead', {}, h('tr', {}, h('th', {}, 'ID'), h('th', {}, 'Pair'), h('th', {}, 'Actor / Type'), h('th', {}, 'Scope'), h('th', {}, 'Duration'), h('th', {}, 'Action'))),
            h('tbody', {}, st.rules.map((r) => h('tr', {},
              h('td', {}, r.id),
              h('td', {}, r.fromStopId + ' → ' + r.toStopId),
              h('td', {}, r.actor + ' · ' + r.movementType),
              h('td', {}, (r.scopeLine === '*' ? 'all lines' : r.scopeLine) + ' · ' + (r.scopeDates === 'date_local' ? r.dateList.join(',') : 'all dates')),
              h('td', {}, fmtSec(r.durationSec)),
              h('td', {}, btn('Delete', () => { const res = TC.deleteRule(st, r.id); if (res.ok) commitAndRefresh(res.state, 'Deleted rule ' + r.id + '.', 'trf rules-summary'); }))
            )))
          )
        )
      ),

      h('details', { class: 'trf-controls', open: u.openRoundTrip, ontoggle: (e) => { u.openRoundTrip = e.target.open; } },
        h('summary', { 'data-key': 'trf rt-summary' }, 'Matrix & Scoped Rules Import / Export (Round-Trip)'),
        h('p', { class: 'trf-note' }, 'Local files only — nothing leaves your device. Manual overrides are protected during matrix import. P14.1 CSV/JSON format compatible.'),
        h('div', { class: 'pdf-actions' },
          btn('Export matrix CSV', doExportMatrixCsv, { 'data-key': 'trf export-csv' }),
          btn('Export matrix JSON', doExportMatrixJson, { 'data-key': 'trf export-json' }),
          btn('Import matrix CSV/JSON', () => matrixInput.click(), { 'data-key': 'trf import-matrix' }),
          btn('Export rules JSON', doExportRules, { 'data-key': 'trf export-rules' }),
          btn('Import rules JSON', () => rulesInput.click(), { 'data-key': 'trf import-rules' }),
          matrixInput,
          rulesInput
        )
      ),
    ];
  }

  return { ensureState, currentState, stepHistory, effectiveTransfers, panel };
}());
