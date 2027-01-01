/* BlocksUI: interactive Vehicle Blocks & Fleet Timeline tab inside Timetable Studio (P13.0 + P13.1).
   Shares the exact same edit snapshot, Undo/Redo history, date scope and verified ZIP export pipeline. */
window.BlocksUI = (function () {
  'use strict';

  const BC = window.BlocksCore, BV = window.BlocksView, TC = window.TimesCore;
  let drag = null;

  const minsText = (sec) => {
    const m = sec / 60;
    return Number.isInteger(m) ? String(m) : (Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0'));
  };
  const parseMins = (text) => {
    const m = /^\s*(\d{1,3})(?::([0-5]\d))?\s*$/.exec(String(text || ''));
    if (!m) return null;
    const secs = (+m[1]) * 60 + (+(m[2] || 0));
    return secs <= 720 * 60 ? secs : null;
  };
  const many = (n, one, more = one + 's') => n + ' ' + (n === 1 ? one : more);

  function ensureState(M) {
    if (!M.blk) {
      M.blk = {
        minLayover: 300,
        deadheads: {},
        mode: 'unassigned',
        prefix: 'B',
        scale: null,
        selId: '',
        dhFrom: '',
        dhTo: '',
        dhMin: '5',
        dhBoth: true,
        openDh: false,
        openOld: false,
        newBlockName: '',
      };
    }
    return M.blk;
  }

  function compute(M, edit, scope) {
    const cfg = ensureState(M);
    const allTrips = M.data.trips;
    const stops = M.feed.stops;
    const routes = M.feed.routes;
    const days = M.data.days;
    const mates = M.data.mates;
    const eff = (window.TransfersUI && M.trf) ? window.TransfersUI.effectiveTransfers(M, cfg.deadheads) : { vehicleDeadheads: cfg.deadheads };
    const bCfg = { minLayover: cfg.minLayover, deadheads: eff.vehicleDeadheads, allBlocks: M.data.allBlocks || [] };
    const dayInfo = M.dayList.length
      ? BC.buildDay(M.day, allTrips, mates, edit, days, scope, stops, routes, bCfg, false)
      : { day: M.day, vehicles: [], unassigned: [], conflicts: [], unknownTransfers: [], stats: { vehicleCount: 0, assignedTrips: 0, unassignedTrips: 0, conflictCount: 0, unknownTransferCount: 0, overlapCount: 0, deadheadConflictCount: 0, shortLayoverCount: 0, overnightCount: 0 } };
    const survey = BC.survey(allTrips, mates, edit, days, scope, stops, routes, bCfg);
    return { dayInfo, survey, bCfg };
  }

  function stopLabel(M, id) {
    const s = M.feed.stops.find((x) => x.id === id);
    return s ? s.name + ' [' + id + ']' : id;
  }

  function stopDrag() {
    if (!drag) return;
    const ls = drag.listeners;
    drag = null;
    for (const [type, fn] of ls) window.removeEventListener(type, fn, type === 'keydown');
  }

  function panel(ctx) {
    const { M, h, btn, edit, change, scope, statusText, dateText, dates, show, find, jumpToTimetable, approval } = ctx;
    const cfg = ensureState(M);
    const { dayInfo, survey, bCfg } = M.blkData;
    const st = dayInfo.stats;
    const freshConflicts = survey.conflicts.filter((c) => c.fresh && c.type !== 'unknown_transfer');
    const oldConflicts = survey.conflicts.filter((c) => !c.fresh && c.type !== 'unknown_transfer');
    const unkFresh = survey.unknownTransfers.filter((c) => c.fresh);
    const unkOld = survey.unknownTransfers.filter((c) => !c.fresh);

    const editableRuns = [...dayInfo.vehicles.flatMap((v) => v.runs), ...dayInfo.unassigned].filter((r) => !r.mate && !r.ghost);
    if (!editableRuns.some((r) => r.id === cfg.selId)) {
      cfg.selId = editableRuns.length ? editableRuns[0].id : '';
    }
    const selRun = editableRuns.find((r) => r.id === cfg.selId) || null;

    const usedIds = new Set(M.data.allBlocks || []);
    for (const v of dayInfo.vehicles) usedIds.add(v.block);
    for (const t of M.data.trips) if (t.block) usedIds.add(t.block);
    for (const b of Object.values(edit().blocks || {})) if (b) usedIds.add(b);
    for (const m of edit().made || []) if (m.block) usedIds.add(m.block);

    const assignTrip = (tripId, targetBlock, focusKey) => {
      const bad = BC.validateBlockId(targetBlock);
      if (bad) { statusText(bad); return; }
      const isMade = (edit().made || []).some((m) => m.id === tripId);
      const trip = isMade
        ? (edit().made || []).find((m) => m.id === tripId)
        : M.data.trips.find((t) => t.id === tripId);
      if (!trip) return;
      const baseTrip = isMade ? M.data.trips.find((t) => t.id === trip.like) : trip;
      if (baseTrip && baseTrip.frequency) {
        statusText('Trip ' + tripId + ' repeats by frequency (frequencies.txt) and cannot be reassigned.');
        return;
      }
      const next = BC.setTripBlock(edit(), trip, targetBlock, isMade);
      cfg.selId = tripId;
      change(next, 'Trip ' + tripId + ' assigned to ' + (targetBlock || 'Unassigned') + '.', focusKey || ('blk ' + tripId));
    };

    function optimizer() {
      const single = scope()?.size === 1 && scope().has(M.day);
      const locked = editableRuns.filter(r => r.frequency || (!r.made && r.refs.length && M.data.days.get(r.service)?.size > 1));
      const warning = !single ? 'Select “Only on” under Where the changes apply to preview one service date.'
        : locked.length ? locked.length + ' protected or frequency trips cannot be rebuilt on this date.'
        : !editableRuns.length || editableRuns.length > 400 ? 'Choose a day with 1–400 departures.' : '';
      const preview = M.blkData.plan;
      const run = () => {
        let plan;
        try { plan = BC.optimizeFleet(editableRuns, bCfg); }
        catch (error) { statusText(error.message); return; }
        let next = edit();
        const trips = new Map(M.data.trips.map(t => [t.id, t]));
        const rows = plan.chains.map(chain => {
          const id = BC.nextBlockId(usedIds, 'OPT');
          for (const r of chain) next = BC.setTripBlock(next, r.made ? r : trips.get(r.id), id, r.made);
          return { id, chain };
        });
        const check = compute(M, next, scope());
        if (check.survey.conflicts.some(c => c.fresh) || check.dayInfo.stats.unassignedTrips) {
          statusText('Resolve outstanding vehicle conflicts before applying a plan.');
          return;
        }
        // Every edit, scope or transfer change replaces blkData, discarding the preview.
        M.blkData.plan = { ...plan, rows, next };
        show('opt apply');
      };
      const title = h('h4', {}, 'Fleet Optimizer');
      const hint = h('p', { class: 'update-hint' }, warning || 'Minimize vehicles, then empty driving time, then idle time. Only known transfers are eligible. This rebuilds one line independently of other lines and depot movements.');
      if (!preview) return h('section', { class: 'blk-controls' }, title, hint,
        btn('Compare fleet plans', run, { 'data-key': 'opt preview', disabled: !!warning }));
      const current = new Map();
      for (const r of editableRuns) if (r.block) {
        if (!current.has(r.block)) current.set(r.block, []);
        current.get(r.block).push(r);
      }
      let drive = 0, span = 0, empty = 0, bad = 0, unknown = 0;
      for (const chain of current.values()) {
        span += chain[chain.length - 1].end - chain[0].start;
        chain.forEach((r, i) => {
          drive += r.end - r.start;
          if (!i) return;
          const link = BC.transition(chain[i - 1], r, bCfg.deadheads, bCfg.minLayover);
          if (!link.known) unknown++;
          else if (link.type !== 'ok') bad++;
          empty += link.deadhead || 0;
        });
      }
      const row = (label, a, b) => h('tr', {}, h('th', { scope: 'row' }, label), h('td', {}, String(a)), h('td', {}, String(b)));
      const percent = n => n === null ? '—' : n + '%';
      const apply = () => {
        if (M.blkData.plan !== preview) return;
        change(preview.next, 'Fleet plan applied. Review and approve the changes before export.', 'opt preview');
      };
      const cancel = () => { delete M.blkData.plan; show('opt preview'); };
      return h('section', { id: 'opt-results', class: 'blk-controls' }, title, hint,
        h('p', { role: 'status' }, dateText(M.day) + ' · ' + editableRuns.length + ' trips. All assignments on this line will receive new IDs. Shared vehicles may be detached from other lines.'),
        h('table', { class: 'blk-dh-table' },
          h('thead', {}, h('tr', {}, ['Line only', 'Current', 'Proposed'].map(t => h('th', { scope: 'col' }, t)))),
          h('tbody', {},
            row('Vehicles', current.size, preview.rows.length),
            row('Unassigned', st.unassignedTrips, 0),
            row('Invalid links', bad, 0),
            row('Unknown transfers', unknown, 0),
            row('Empty driving (min)', unknown || bad || st.unassignedTrips ? '—' : minsText(empty), minsText(preview.empty)),
            row('Utilization', span && !bad && !unknown && !st.unassignedTrips ? percent(Math.round(100 * drive / span)) : '—', percent(preview.utilization)))),
        h('p', { class: 'update-hint' }, 'Utilization is scheduled trip time divided by time from first departure to last arrival per vehicle. Incomplete or invalid plans cannot establish savings.'),
        h('details', {}, h('summary', {}, 'Proposed trip order'), preview.rows.map(({ id, chain }) =>
          h('p', { class: 'opt-order' }, h('b', {}, id + ' · '), chain.map(r => r.id).join(' → ')))),
        h('div', { class: 'pdf-actions' }, btn('Apply fleet plan', apply, { class: 'primary', 'data-key': 'opt apply' }),
          btn('Discard preview', cancel, { 'data-key': 'opt cancel' })));
    }

    const runGenerate = () => {
      const res = BC.generate(M.data.trips, M.data.mates, edit(), M.data.days, scope(), M.feed.stops, M.feed.routes, {
        ...bCfg,
        mode: cfg.mode,
        prefix: cfg.prefix,
      });
      const notes = [
        'Generated blocks: ' + many(res.assignedCount, 'trip') + ' assigned' + (res.createdBlocks.length ? ', ' + many(res.createdBlocks.length, 'new vehicle') : '') + '.',
      ];
      if (res.skippedFrequency.length) notes.push(many(res.skippedFrequency.length, 'frequency trip') + ' left unchanged.');
      if (res.skippedProtected.length) notes.push(many(res.skippedProtected.length, 'referenced trip') + ' skipped (cannot split across dates).');
      change(res.edit, notes.join(' '), 'blk generate');
    };

    const runClear = () => {
      const res = BC.clearBlocks(edit(), M.data.trips, M.data.days, scope());
      const note = 'Cleared vehicle blocks on ' + many(res.changed, 'trip') + '.' + (res.skippedProtected.length ? ' ' + many(res.skippedProtected.length, 'protected trip') + ' left unchanged.' : '');
      change(res.edit, note, 'blk clear');
    };

    const setDh = (fromId, toId, raw, both) => {
      if (raw === null) {
        cfg.deadheads = BC.setDeadhead(cfg.deadheads, fromId, toId, null, both);
        ctx.update('Removed deadhead ' + fromId + ' → ' + toId + '. It is now unknown (not assumed zero).', 'blk dh-summary');
        return;
      }
      const secs = parseMins(raw);
      if (secs === null) {
        statusText('Write deadhead time as minutes or minutes:seconds (0 to 720), for example 5 or 0.');
        return;
      }
      cfg.deadheads = BC.setDeadhead(cfg.deadheads, fromId, toId, secs, both);
      ctx.update('Deadhead ' + fromId + (both ? ' ↔ ' : ' → ') + toId + ' set to ' + minsText(secs) + ' min.', 'blk dh-summary');
    };

    // Deadhead editor rows: all unknown pairs seen in survey + all configured pairs.
    const lineStops = [...new Set(M.data.trips.flatMap((t) => t.stops))]
      .map((i) => M.feed.stops[i])
      .filter(Boolean)
      .sort((a, b) => BC.compareId(a.id, b.id));
    if (!cfg.dhFrom && lineStops.length) cfg.dhFrom = lineStops[0].id;
    if (!cfg.dhTo && lineStops.length > 1) cfg.dhTo = lineStops[1].id;

    const dhRows = [];
    const seenPairs = new Set();
    for (const u of survey.unknownPairs) {
      const k = BC.deadheadKey(u.fromStopId, u.toStopId);
      seenPairs.add(k);
      const inp = h('input', { type: 'text', inputmode: 'numeric', value: '', placeholder: 'min', 'aria-label': 'Deadhead minutes from ' + u.fromStopId + ' to ' + u.toStopId, 'data-key': 'dh-in ' + u.fromStopId + '|' + u.toStopId });
      dhRows.push(h('tr', {},
        h('td', {}, stopLabel(M, u.fromStopId)),
        h('td', {}, stopLabel(M, u.toStopId)),
        h('td', {}, h('span', { class: 'match-tag open' }, 'Unknown — not assumed 0'), ' ', u.fresh ? '(new)' : '(in feed)'),
        h('td', {}, inp, ' ', btn('Set', () => setDh(u.fromStopId, u.toStopId, inp.value, cfg.dhBoth), { 'data-key': 'dh-set ' + u.fromStopId + '|' + u.toStopId }))
      ));
    }
    for (const [k, secs] of Object.entries(cfg.deadheads)) {
      const [fromId, toId] = BC.parseDeadheadKey(k);
      dhRows.push(h('tr', {},
        h('td', {}, stopLabel(M, fromId)),
        h('td', {}, stopLabel(M, toId)),
        h('td', {}, h('span', { class: 'match-tag yes' }, minsText(secs) + ' min (configured)')),
        h('td', {}, btn('Remove', () => setDh(fromId, toId, null, false), { 'data-key': 'dh-del ' + fromId + '|' + toId }))
      ));
    }

    // Selected trip accessible reassignment panel
    const vehicleOptions = dayInfo.vehicles.map((v) => v.block);
    if (selRun && selRun.block && !vehicleOptions.includes(selRun.block)) vehicleOptions.push(selRun.block);
    vehicleOptions.sort(BC.compareId);
    const makeNewId = () => BC.nextBlockId(new Set(usedIds), cfg.prefix);

    const onePanel = () => {
      if (!selRun) return h('section', { id: 'blocks-one', class: 'blk-one' }, h('p', {}, 'No editable trip on ' + dateText(M.day) + '.'));
      const curIdx = selRun.block ? vehicleOptions.indexOf(selRun.block) : vehicleOptions.length;
      const allLanes = [...vehicleOptions, ''];
      const moveLane = (delta, key) => {
        const idx = allLanes.indexOf(selRun.block);
        const nextIdx = Math.max(0, Math.min(allLanes.length - 1, (idx < 0 ? allLanes.length - 1 : idx) + delta));
        if (nextIdx !== idx) assignTrip(selRun.id, allLanes[nextIdx], key);
      };
      const tripsConflicts = (survey.byTrip.get(selRun.id) || []).filter((c) => c.block === selRun.block && c.days.includes(M.day));
      const newId = makeNewId();
      const customInp = h('input', { type: 'text', value: cfg.newBlockName, placeholder: newId, maxlength: '64', 'aria-label': 'Custom vehicle block ID', 'data-key': 'blk custom-id', oninput: (e) => { cfg.newBlockName = e.target.value; } });
      return h('section', { id: 'blocks-one', class: 'blk-one', 'aria-labelledby': 'blocks-one-title' },
        h('h4', { id: 'blocks-one-title' }, (selRun.made ? 'New trip ' : 'Trip ') + selRun.id + ' · ' + (selRun.routeShort || selRun.routeId) + ' ' + BV.dirArrow(selRun.direction) + ' ' + BC.hm(selRun.start) + '–' + BC.hm(selRun.end)),
        h('p', {}, [
          selRun.headsign ? 'Towards ' + selRun.headsign : '',
          'Stops: ' + stopLabel(M, selRun.firstStopId) + ' → ' + stopLabel(M, selRun.lastStopId),
          'Service ' + selRun.service,
          selRun.rawEnd >= BC.DAY ? 'Overnight (ends ' + BC.hm(selRun.rawEnd) + ')' : '',
          selRun.frequency ? 'Frequency trip (protected)' : '',
        ].filter(Boolean).join(' · ')),
        tripsConflicts.length > 0 && h('p', { class: 'match-note' }, tripsConflicts.map((c) => conflictText(c)).join(' ')),
        h('div', { class: 'studio-row' },
          h('label', {}, 'Assign to vehicle',
            h('select', { 'data-key': 'blk assign-select', disabled: selRun.frequency, onchange: (e) => {
              const val = e.target.value;
              assignTrip(selRun.id, val === '__NEW__' ? makeNewId() : val, 'blk assign-select');
            } },
              h('option', { value: '', selected: selRun.block === '' }, 'Unassigned'),
              vehicleOptions.map((bid) => h('option', { value: bid, selected: selRun.block === bid }, bid)),
              h('option', { value: '__NEW__' }, '+ New vehicle (' + newId + ')')
            )
          ),
          h('label', {}, 'Or custom ID', customInp),
          btn('Assign ID', () => {
            const name = (cfg.newBlockName || '').trim() || makeNewId();
            cfg.newBlockName = '';
            assignTrip(selRun.id, name, 'blk assign-select');
          }, { 'data-key': 'blk assign-custom', disabled: selRun.frequency })
        ),
        h('div', { class: 'pdf-actions' },
          btn('Move up a vehicle', () => moveLane(-1, 'blk move-up'), { 'data-key': 'blk move-up', disabled: selRun.frequency || curIdx <= 0 }),
          btn('Move down a vehicle', () => moveLane(1, 'blk move-down'), { 'data-key': 'blk move-down', disabled: selRun.frequency || selRun.block === '' }),
          btn('New vehicle (' + newId + ')', () => assignTrip(selRun.id, newId, 'blk ' + selRun.id), { 'data-key': 'blk new-vehicle', disabled: selRun.frequency }),
          btn('Unassign', () => assignTrip(selRun.id, '', 'blk ' + selRun.id), { 'data-key': 'blk unassign', disabled: selRun.frequency || !selRun.block }),
          !selRun.mate && btn('Open in Timetable', () => jumpToTimetable(selRun), { 'data-key': 'blk to-timetable' })
        )
      );
    };

    const conflictText = (c) => {
      const pair = c.ids[0] + ' and ' + c.ids[1] + (c.before ? ' (from day before)' : '');
      if (c.type === 'overlap') return 'Overlap on ' + c.block + ': ' + pair + ' (' + BV.mins(c.gap) + ').';
      if (c.type === 'deadhead_conflict') return 'Insufficient deadhead on ' + c.block + ': ' + pair + ' (' + c.fromStopId + ' → ' + c.toStopId + ', gap ' + BV.mins(c.gap) + ', deadhead ' + BV.mins(c.deadhead) + ').';
      if (c.type === 'short_layover') return 'Layover too short on ' + c.block + ': ' + pair + ' (' + BV.mins(c.layover) + ' left after ' + BV.mins(c.deadhead || 0) + ' deadhead).';
      return 'Unknown transfer on ' + c.block + ': ' + pair + ' (' + c.fromStopId + ' → ' + c.toStopId + ', gap ' + BV.mins(c.gap) + '; deadhead not configured).';
    };

    const conflictList = (list, id) => h('ul', { class: 'studio-clashes', id },
      list.slice(0, 60).map((c, i) => {
        const go = () => {
          const d = c.days.includes(M.day) ? M.day : c.days.find((x) => M.dayList.includes(x));
          if (d !== undefined) M.day = d;
          const target = c.ids.find((x) => x !== c.before && M.data.trips.some((t) => t.id === x)) || c.ids.find((x) => x !== c.before) || c.ids[0];
          cfg.selId = target;
          ctx.update('', 'blk ' + target);
        };
        return h('li', { 'data-type': c.type },
          h('span', { class: 'match-tag ' + (c.fresh ? 'open' : 'yes') }, c.fresh ? 'New' : 'In feed'), ' ',
          conflictText(c),
          h('small', {}, ' ' + dates(c.days) + ' '),
          btn('Show', go, { 'data-key': 'blk-show ' + id + i, 'aria-label': 'Show conflict ' + (i + 1) })
        );
      }),
      list.length > 60 && h('p', {}, 'Only the first 60 of ' + list.length + ' are shown.')
    );

    const zoomTool = (sign, label, onclick) => btn(sign, onclick, { 'data-key': 'blk-zoom ' + label, 'aria-label': label, title: label });
    const zoomBy = (factor) => {
      if (!M.blkDraw) return;
      const box = document.getElementById('blocks-scroll');
      const midT = factor ? M.blkDraw.from + ((box.scrollLeft + box.clientWidth / 2 - 16) / M.blkDraw.scale) * 60 : null;
      cfg.scale = factor ? Math.max(M.blkDraw.fit, M.blkDraw.scale * factor) : null;
      show();
      if (midT !== null && M.blkDraw) {
        const next = document.getElementById('blocks-scroll');
        if (next) next.scrollLeft = M.blkDraw.x(midT) - next.clientWidth / 2;
      }
    };
    const pan = (by) => { const box = document.getElementById('blocks-scroll'); if (box) box.scrollLeft += by * box.clientWidth * 0.7; };

    return [
      h('h3', {}, 'Vehicle Blocks & Fleet Timeline'),
      h('p', {}, 'Manage GTFS block_id across both directions of this line on ' + dateText(M.day) + '. Same-stop transitions assume 0 deadhead; different-stop transitions are flagged as unknown until you configure deadhead time. Unrelated lines, trips and calendars stay untouched.'),
      h('div', { class: 'update-counts blk-stats', role: 'region', 'aria-label': 'Fleet summary' },
        h('div', { class: 'ok' }, h('b', { id: 'blk-stat-vehicles' }, String(st.vehicleCount)), h('span', {}, 'Vehicles (' + dateText(M.day).split(' ').slice(0, 3).join(' ') + ')')),
        h('div', {}, h('b', { id: 'blk-stat-assigned' }, String(st.assignedTrips)), h('span', {}, 'Assigned trips')),
        h('div', { class: st.unassignedTrips ? 'unk' : 'ok' }, h('b', { id: 'blk-stat-unassigned' }, String(st.unassignedTrips)), h('span', {}, 'Unassigned trips')),
        h('div', { class: st.conflictCount ? 'bad' : 'ok' }, h('b', { id: 'blk-stat-conflicts' }, String(st.conflictCount)), h('span', {}, 'Conflicts on date')),
        h('div', { class: st.unknownTransferCount ? 'unk' : 'ok' }, h('b', { id: 'blk-stat-unknown' }, String(st.unknownTransferCount)), h('span', {}, 'Unknown transfers'))
      ),
      h('div', { class: 'blk-controls' },
        h('div', { class: 'studio-row' },
          h('label', {}, 'Min layover (min)',
            h('input', { type: 'text', inputmode: 'numeric', value: minsText(cfg.minLayover), 'data-key': 'blk min-layover', autocomplete: 'off', onchange: (e) => {
              const s = parseMins(e.target.value);
              if (s === null || s > 120 * 60) { statusText('Write minimum layover between 0 and 120 minutes.'); return; }
              cfg.minLayover = s;
              ctx.update('Minimum layover set to ' + minsText(s) + ' min.', 'blk min-layover');
            } })
          ),
          h('label', {}, 'Generator mode',
            h('select', { 'data-key': 'blk mode', onchange: (e) => { cfg.mode = e.target.value; } },
              h('option', { value: 'unassigned', selected: cfg.mode === 'unassigned' }, 'Assign unassigned trips only'),
              h('option', { value: 'rebuild', selected: cfg.mode === 'rebuild' }, 'Rebuild line blocks')
            )
          ),
          h('label', {}, 'Block ID prefix',
            h('input', { type: 'text', value: cfg.prefix, maxlength: '16', 'data-key': 'blk prefix', oninput: (e) => { cfg.prefix = e.target.value; } })
          )
        ),
        h('div', { class: 'pdf-actions' },
          btn('Generate feasible blocks', runGenerate, { 'data-key': 'blk generate', class: 'primary' }),
          btn('Clear line blocks', runClear, { 'data-key': 'blk clear' })
        ),
        h('p', { class: 'update-hint' }, 'Deterministic earliest-available-vehicle chaining across all selected dates (no optimization). Never chains different stops without a configured deadhead.')
      ),
      optimizer(),
      h('details', { class: 'blk-deadheads', open: cfg.openDh, ontoggle: (e) => { cfg.openDh = e.target.open; } },
        h('summary', { 'data-key': 'blk dh-summary' }, 'Deadhead times (' + Object.keys(cfg.deadheads).length + ' configured, ' + survey.unknownPairs.length + ' unknown)'),
        h('label', { class: 'pdf-check' }, h('input', { type: 'checkbox', checked: cfg.dhBoth, 'data-key': 'blk dh-both', onchange: (e) => { cfg.dhBoth = e.target.checked; } }), 'Apply new deadheads in both directions (A → B and B → A)'),
        dhRows.length > 0 && h('div', { class: 'pdf-scroll' },
          h('table', { class: 'blk-dh-table' },
            h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'From stop'), h('th', { scope: 'col' }, 'To stop'), h('th', { scope: 'col' }, 'Status'), h('th', { scope: 'col' }, 'Action'))),
            h('tbody', {}, dhRows)
          )
        ),
        h('div', { class: 'studio-row' },
          h('label', {}, 'From stop',
            h('select', { 'data-key': 'blk dh-from', onchange: (e) => { cfg.dhFrom = e.target.value; } },
              lineStops.map((s) => h('option', { value: s.id, selected: cfg.dhFrom === s.id }, s.name + ' [' + s.id + ']'))
            )
          ),
          h('label', {}, 'To stop',
            h('select', { 'data-key': 'blk dh-to', onchange: (e) => { cfg.dhTo = e.target.value; } },
              lineStops.map((s) => h('option', { value: s.id, selected: cfg.dhTo === s.id }, s.name + ' [' + s.id + ']'))
            )
          ),
          h('label', {}, 'Minutes',
            h('input', { type: 'text', inputmode: 'numeric', value: cfg.dhMin, 'data-key': 'blk dh-min', oninput: (e) => { cfg.dhMin = e.target.value; } })
          ),
          btn('Add deadhead', () => setDh(cfg.dhFrom, cfg.dhTo, cfg.dhMin, cfg.dhBoth), { 'data-key': 'blk dh-add' })
        )
      ),
      h('section', { 'aria-labelledby': 'blocks-gantt-title' },
        h('h4', { id: 'blocks-gantt-title' }, 'Fleet timeline Gantt · ' + dateText(M.day)),
        h('div', { class: 'pdf-actions route-tools' },
          zoomTool('+', 'Zoom in', () => zoomBy(1.6)),
          zoomTool('−', 'Zoom out', () => zoomBy(1 / 1.6)),
          btn('Whole day', () => zoomBy(0), { 'data-key': 'blk-zoom whole' }),
          zoomTool('←', 'Earlier', () => pan(-1)),
          zoomTool('→', 'Later', () => pan(1))
        ),
        h('div', { id: 'blocks-gantt', class: 'blk-gantt-wrap' }),
        h('ul', { class: 'update-key', 'aria-label': 'Timeline legend' },
          h('li', {}, h('span', { class: 'blk-legend-chip dir0', 'aria-hidden': 'true' }), 'Direction 0 (→)'),
          h('li', {}, h('span', { class: 'blk-legend-chip dir1', 'aria-hidden': 'true' }), 'Direction 1 (←)'),
          h('li', {}, h('span', { class: 'blk-legend-chip mate', 'aria-hidden': 'true' }), 'Other line (read-only)'),
          h('li', {}, h('span', { class: 'blk-legend-chip ghost', 'aria-hidden': 'true' }), 'Overnight from day before'),
          h('li', {}, h('span', { class: 'blk-legend-chip layover', 'aria-hidden': 'true' }), 'Layover'),
          h('li', {}, h('span', { class: 'blk-legend-chip deadhead', 'aria-hidden': 'true' }), 'Deadhead (configured)'),
          h('li', {}, h('span', { class: 'blk-legend-chip unk', 'aria-hidden': 'true' }), 'Unknown transfer (?)'),
          h('li', {}, h('span', { class: 'blk-legend-chip bad', 'aria-hidden': 'true' }), 'Conflict (!)')
        ),
        h('p', { class: 'update-hint', id: 'blocks-gantt-help' }, 'Drag a trip bar up or down across vehicles to reassign it. Keyboard: Arrow keys move between trips, Shift+ArrowUp/ArrowDown reassigns the trip across vehicles, Enter opens the assignment panel below. Escape cancels a drag.')
      ),
      onePanel(),
      h('h3', {}, 'Conflicts & unknown transfers (all selected dates)'),
      h('div', { class: 'studio-steps' },
        freshConflicts.length > 0
          ? h('div', { class: 'pdf-box wrong', id: 'blk-fresh-box' }, h('p', {}, h('b', {}, many(freshConflicts.length, 'new conflict') + ' — export blocked until resolved.')), conflictList(freshConflicts, 'blk-fresh'))
          : h('div', { class: 'pdf-box done' }, h('p', {}, 'No new overlap, deadhead or layover conflicts.')),
        unkFresh.length > 0 && h('div', { class: 'pdf-box must', id: 'blk-unk-box' }, h('p', {}, h('b', {}, many(unkFresh.length, 'new unknown transfer') + ' (deadhead not configured; never assumed zero).')), conflictList(unkFresh, 'blk-unk-fresh')),
        (oldConflicts.length > 0 || unkOld.length > 0) && h('details', { open: cfg.openOld, ontoggle: (e) => { cfg.openOld = e.target.open; } },
          h('summary', { 'data-key': 'blk old-summary' }, 'Already in the feed: ' + oldConflicts.length + ' conflicts, ' + unkOld.length + ' unknown transfers'),
          oldConflicts.length > 0 && conflictList(oldConflicts, 'blk-old'),
          unkOld.length > 0 && conflictList(unkOld, 'blk-unk-old')
        )
      ),
      approval(),
    ];
  }

  function drawGantt(ctx) {
    const { M, edit, change, scope, statusText } = ctx;
    const host = document.getElementById('blocks-gantt');
    if (!host || !M.blkData) return;
    stopDrag();
    const cfg = ensureState(M);
    const oldScroll = document.getElementById('blocks-scroll');
    const prevLeft = oldScroll ? oldScroll.scrollLeft : 0;
    const wide = Math.max(260, (host.parentElement ? host.parentElement.clientWidth : innerWidth - 48));
    const m = {
      dayInfo: M.blkData.dayInfo,
      selId: cfg.selId,
      conflictsByTrip: M.blkData.survey.byTrip,
      width: wide,
      scale: cfg.scale,
      narrow: innerWidth <= 820,
    };
    const { labels, plot } = BV.gantt(m);
    M.blkDraw = m;
    const scrollBox = document.createElement('div');
    scrollBox.id = 'blocks-scroll';
    scrollBox.className = 'blk-scroll';
    scrollBox.append(plot);
    host.replaceChildren(labels, scrollBox);
    scrollBox.scrollLeft = prevLeft;

    const selectTrip = (tripId, focus = true) => {
      cfg.selId = tripId;
      ctx.show(focus ? 'blk ' + tripId : undefined);
    };

    const assignTrip = (tripId, targetBlock) => {
      const isMade = (edit().made || []).some((x) => x.id === tripId);
      const trip = isMade ? (edit().made || []).find((x) => x.id === tripId) : M.data.trips.find((t) => t.id === tripId);
      if (!trip) return;
      const baseTrip = isMade ? M.data.trips.find((t) => t.id === trip.like) : trip;
      if (baseTrip && baseTrip.frequency) { statusText('Trip ' + tripId + ' repeats by frequency (frequencies.txt) and cannot be reassigned.'); return; }
      cfg.selId = tripId;
      change(BC.setTripBlock(edit(), trip, targetBlock, isMade), 'Trip ' + tripId + ' moved to ' + (targetBlock || 'Unassigned') + '.', 'blk ' + tripId);
    };

    // Click & pointer drag across vehicle lanes
    plot.addEventListener('pointerdown', (e) => {
      if (e.button) return;
      const bar = e.target.closest('.blk-bar[data-trip-id]');
      if (!bar || bar.classList.contains('mate') || bar.classList.contains('ghost')) return;
      const tripId = bar.dataset.tripId;
      const origIdx = +bar.dataset.rowIdx;
      const touch = e.pointerType === 'touch';
      // On touch, drag only from an already-selected bar so normal scrolling works.
      if (touch && tripId !== cfg.selId) {
        const sx = e.clientX, sy = e.clientY;
        const onUp = (u) => {
          window.removeEventListener('pointerup', onUp);
          if (Math.hypot(u.clientX - sx, u.clientY - sy) < 10) selectTrip(tripId, true);
        };
        window.addEventListener('pointerup', onUp);
        return;
      }
      e.preventDefault();
      const rect = plot.getBoundingClientRect();
      const dropLayer = plot.querySelector('.blk-drop-layer');
      const startY = e.clientY;
      const origBlock = m.rows[origIdx].id;
      let targetIdx = origIdx, moved = false;

      const drawPreview = (idx) => {
        if (!dropLayer) return;
        const row = m.rows[idx];
        const y = m.rowY(idx);
        const r = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
        r.setAttribute('x', '0');
        r.setAttribute('y', String(y));
        r.setAttribute('width', String(m.wide));
        r.setAttribute('height', '44');
        r.setAttribute('class', 'blk-drop-target');
        dropLayer.replaceChildren(r);
        statusText('Release to move trip ' + tripId + ' to ' + row.label + '. Press Escape to cancel.');
      };

      const onMove = (ev) => {
        if (!drag || ev.pointerId !== drag.pointer) return;
        if (!moved && Math.abs(ev.clientY - startY) < 6) return;
        moved = true;
        const localY = ev.clientY - plot.getBoundingClientRect().top;
        const nextIdx = m.rowAtY(localY);
        if (nextIdx !== targetIdx && nextIdx >= 0) {
          targetIdx = nextIdx;
          drawPreview(targetIdx);
        }
      };

      const onUp = (ev) => {
        if (!drag || ev.pointerId !== drag.pointer) return;
        const didMove = moved, toIdx = targetIdx;
        stopDrag();
        if (didMove && toIdx >= 0 && m.rows[toIdx].id !== origBlock) {
          assignTrip(tripId, m.rows[toIdx].id);
        } else if (didMove) {
          if (dropLayer) dropLayer.replaceChildren();
          statusText('Trip ' + tripId + ' stayed on ' + (origBlock || 'Unassigned') + '.');
        } else {
          selectTrip(tripId, true);
        }
      };

      const onCancel = (ev) => {
        if (!drag) return;
        if (ev.type === 'keydown' && ev.key !== 'Escape') return;
        if (ev.type === 'pointercancel' && ev.pointerId !== drag.pointer) return;
        if (ev.type === 'keydown') { ev.preventDefault(); ev.stopPropagation(); }
        stopDrag();
        if (dropLayer) dropLayer.replaceChildren();
        statusText('Reassignment cancelled. Nothing changed.');
      };

      const listeners = [['pointermove', onMove], ['pointerup', onUp], ['pointercancel', onCancel], ['keydown', onCancel]];
      drag = { pointer: e.pointerId, listeners };
      plot.setPointerCapture(e.pointerId);
      for (const [type, fn] of listeners) window.addEventListener(type, fn, type === 'keydown');
    });

    // Keyboard navigation & accessible Shift+Arrow reassignment
    plot.addEventListener('keydown', (e) => {
      const bar = e.target.closest('.blk-bar[data-trip-id]');
      if (!bar || drag || e.ctrlKey || e.metaKey || e.altKey) return;
      const tripId = bar.dataset.tripId;
      const rowIdx = +bar.dataset.rowIdx;
      const row = m.rows[rowIdx];
      if (!row) return;
      const interactiveInRow = row.runs.filter((r) => !r.mate && !r.ghost);
      const pos = interactiveInRow.findIndex((r) => r.id === tripId);

      if (e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault();
        const toIdx = Math.max(0, Math.min(m.rows.length - 1, rowIdx + (e.key === 'ArrowUp' ? -1 : 1)));
        if (toIdx !== rowIdx) assignTrip(tripId, m.rows[toIdx].id);
        return;
      }
      if (e.key === 'ArrowLeft' && pos > 0) {
        e.preventDefault(); selectTrip(interactiveInRow[pos - 1].id, true);
      } else if (e.key === 'ArrowRight' && pos >= 0 && pos < interactiveInRow.length - 1) {
        e.preventDefault(); selectTrip(interactiveInRow[pos + 1].id, true);
      } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !e.shiftKey) {
        e.preventDefault();
        const step = e.key === 'ArrowUp' ? -1 : 1;
        for (let i = rowIdx + step; i >= 0 && i < m.rows.length; i += step) {
          const list = m.rows[i].runs.filter((r) => !r.mate && !r.ghost);
          if (list.length) {
            const cur = interactiveInRow[pos];
            const best = list.reduce((a, b) => (Math.abs(b.start - cur.start) < Math.abs(a.start - cur.start) ? b : a));
            selectTrip(best.id, true);
            break;
          }
        }
      } else if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        const sel = ctx.find('blk assign-select');
        if (sel) sel.focus();
      }
    });
  }

  return { ensureState, compute, panel, drawGantt, stopDrag };
}());
