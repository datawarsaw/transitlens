/* ScenariosCore: offline Scenario Planning engine for TransitLens Builder (MIC-471).
   Pure, deterministic, side-effect-free logic with zero network or browser storage access.
   Reuses UpdateCore, TimesCore and BlocksCore for calendars, overnight trips and fleet checks. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../update/update-core.js'),
      require('../times/times-core.js'),
      require('../blocks/blocks-core.js')
    );
  } else {
    root.ScenariosCore = factory(root.UpdateCore, root.TimesCore, root.BlocksCore);
  }
}(typeof self !== 'undefined' ? self : this, function (UC, TC, BC) {
  'use strict';

  const PROJECT_SCHEMA = 'transitlens-builder-project';
  const PROJECT_VERSION = 1;
  const MAX_PROJECT_BYTES = 16 * 1024 * 1024;
  const MAX_NAME_LEN = 80;
  const MAX_SCENARIOS = 40;
  const ALLOWED_CURRENCIES = ['EUR', 'PLN', 'USD', 'GBP', 'SEK', 'NOK', 'CHF'];
  const ALLOWED_SHAPE_DIST_UNITS = ['unknown', 'km', 'm', 'mi'];
  const MAX_MATRIX_BYTES = 5 * 1024 * 1024;
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  const DEFAULT_COST_CONFIG = Object.freeze({
    currency: 'EUR',
    distanceUnit: 'km',
    shapeDistUnit: 'unknown',
    costPerServiceKm: 3.5,
    costPerDeadheadKm: 1.8,
    costPerVehicleHour: 45,
    costPerVehicleDay: 120,
    deadheadSpeedKmh: 25,
    assumptionsNote: 'Planning estimates only. Excludes driver shifts, depot pull-in/out, capital amortization and taxes.',
  });

  function cloneEdit(edit) {
    const src = edit && typeof edit === 'object' ? edit : TC.start();
    const trips = {};
    if (src.trips && typeof src.trips === 'object') {
      for (const [k, v] of Object.entries(src.trips)) {
        if (FORBIDDEN_KEYS.has(k) || !v || typeof v !== 'object') continue;
        trips[k] = {
          ...v,
          ...(Array.isArray(v.arr) ? { arr: v.arr.slice() } : {}),
          ...(Array.isArray(v.dep) ? { dep: v.dep.slice() } : {}),
          ...(Array.isArray(v.how) ? { how: v.how.slice() } : {}),
          ...(v.dwell && typeof v.dwell === 'object' ? { dwell: { ...v.dwell } } : {}),
          ...(Array.isArray(v.rows) ? { rows: v.rows.map((r) => (Array.isArray(r) ? r.slice() : r)) } : {}),
        };
      }
    }
    const blocks = {};
    if (src.blocks && typeof src.blocks === 'object') {
      for (const [k, v] of Object.entries(src.blocks)) {
        if (FORBIDDEN_KEYS.has(k)) continue;
        if (v === null || v === undefined || typeof v === 'string') blocks[k] = v ?? '';
      }
    }
    const made = Array.isArray(src.made)
      ? src.made.filter((m) => m && typeof m === 'object' && typeof m.id === 'string').map((m) => ({
        ...m,
        ...(m.base && typeof m.base === 'object' ? {
          base: {
            ...m.base,
            ...(Array.isArray(m.base.arr) ? { arr: m.base.arr.slice() } : {}),
            ...(Array.isArray(m.base.dep) ? { dep: m.base.dep.slice() } : {}),
          },
        } : {}),
        ...(Array.isArray(m.arr) ? { arr: m.arr.slice() } : {}),
        ...(Array.isArray(m.dep) ? { dep: m.dep.slice() } : {}),
        ...(Array.isArray(m.how) ? { how: m.how.slice() } : {}),
        ...(m.dwell && typeof m.dwell === 'object' ? { dwell: { ...m.dwell } } : {}),
        ...(Array.isArray(m.rows) ? { rows: m.rows.map((r) => (Array.isArray(r) ? r.slice() : r)) } : {}),
      }))
      : [];
    const count = Number.isInteger(src.count) && src.count >= 0 ? src.count : made.length;
    return { trips, blocks, made, count };
  }

  function validateScenarioName(raw, existing, ignoreId) {
    if (typeof raw !== 'string') return { ok: false, error: 'Scenario name must be text.' };
    const name = raw.replace(/\s+/g, ' ').trim();
    if (!name) return { ok: false, error: 'Enter a scenario name.' };
    if (name.length > MAX_NAME_LEN) return { ok: false, error: 'Scenario name must be at most ' + MAX_NAME_LEN + ' characters.' };
    if (/[\x00-\x1f\x7f]/.test(name)) return { ok: false, error: 'Scenario name contains invalid control characters.' };
    const lower = name.toLowerCase();
    if (Array.isArray(existing) && existing.some((s) => s.id !== ignoreId && s.name.toLowerCase() === lower)) {
      return { ok: false, error: 'A scenario named "' + name + '" already exists.' };
    }
    return { ok: true, name };
  }

  function validateCostConfig(raw) {
    const base = { ...DEFAULT_COST_CONFIG };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Operating cost assumptions must be an object.' };
    }
    const numField = (key, allowZero) => {
      const v = raw[key] === undefined ? base[key] : Number(raw[key]);
      if (!Number.isFinite(v)) return { ok: false, error: key + ' must be a finite number.' };
      if (allowZero ? v < 0 : v <= 0) return { ok: false, error: key + (allowZero ? ' cannot be negative.' : ' must be greater than zero.') };
      return { ok: true, value: Math.round(v * 10000) / 10000 };
    };
    const currency = typeof raw.currency === 'string' ? raw.currency.trim().toUpperCase() : base.currency;
    if (!ALLOWED_CURRENCIES.includes(currency)) {
      return { ok: false, error: 'Unsupported currency "' + currency + '". Allowed: ' + ALLOWED_CURRENCIES.join(', ') + '.' };
    }
    const distanceUnit = raw.distanceUnit === undefined ? 'km' : String(raw.distanceUnit);
    if (distanceUnit !== 'km') {
      return { ok: false, error: 'Only km is supported for distanceUnit.' };
    }
    const shapeDistUnit = raw.shapeDistUnit === undefined ? base.shapeDistUnit : String(raw.shapeDistUnit).trim().toLowerCase();
    if (!ALLOWED_SHAPE_DIST_UNITS.includes(shapeDistUnit)) {
      return { ok: false, error: 'Unsupported shapeDistUnit "' + shapeDistUnit + '". Allowed: ' + ALLOWED_SHAPE_DIST_UNITS.join(', ') + '.' };
    }
    const cSvc = numField('costPerServiceKm', true); if (!cSvc.ok) return cSvc;
    const cDh = numField('costPerDeadheadKm', true); if (!cDh.ok) return cDh;
    const cVehH = numField('costPerVehicleHour', true); if (!cVehH.ok) return cVehH;
    const cVehD = numField('costPerVehicleDay', true); if (!cVehD.ok) return cVehD;
    const dhSpd = numField('deadheadSpeedKmh', false); if (!dhSpd.ok) return dhSpd;
    const note = raw.assumptionsNote === undefined
      ? base.assumptionsNote
      : String(raw.assumptionsNote).replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').slice(0, 500);
    return {
      ok: true,
      config: {
        currency,
        distanceUnit: 'km',
        shapeDistUnit,
        costPerServiceKm: cSvc.value,
        costPerDeadheadKm: cDh.value,
        costPerVehicleHour: cVehH.value,
        costPerVehicleDay: cVehD.value,
        deadheadSpeedKmh: dhSpd.value,
        assumptionsNote: note,
      },
    };
  }

  function nextScenarioId(scenarios) {
    const used = new Set(scenarios.map((s) => s.id));
    let n = 1;
    while (used.has('var_' + n)) n++;
    return 'var_' + n;
  }

  function makeScenario({ id, name, immutable, edit, now, notes, sourceId }) {
    const ts = now || new Date().toISOString();
    return {
      id,
      name,
      immutable: Boolean(immutable),
      sourceId: sourceId || null,
      createdAt: ts,
      updatedAt: ts,
      notes: typeof notes === 'string' ? notes.slice(0, 500) : '',
      edit: cloneEdit(edit),
    };
  }

  function createProject({ feedMeta, lineId, day, initialEdit, costConfig, now }) {
    const ts = now || new Date().toISOString();
    const costCheck = costConfig ? validateCostConfig(costConfig) : { ok: true, config: { ...DEFAULT_COST_CONFIG } };
    if (!costCheck.ok) throw new Error(costCheck.error);
    const baseline = makeScenario({
      id: 'baseline',
      name: 'Baseline',
      immutable: true,
      edit: initialEdit || TC.start(),
      now: ts,
      notes: 'Frozen baseline snapshot from the loaded GTFS feed.',
    });
    return {
      schema: PROJECT_SCHEMA,
      version: PROJECT_VERSION,
      createdAt: ts,
      updatedAt: ts,
      feed: feedMeta ? {
        name: String(feedMeta.name || ''),
        fingerprint: String(feedMeta.fingerprint || ''),
        range: Array.isArray(feedMeta.range) && feedMeta.range.length === 2 ? [feedMeta.range[0], feedMeta.range[1]] : null,
        routeCount: Number.isInteger(feedMeta.routeCount) ? feedMeta.routeCount : 0,
      } : { name: '', fingerprint: '', range: null, routeCount: 0 },
      lineId: lineId !== undefined && lineId !== null ? String(lineId) : '',
      day: Number.isInteger(day) ? day : null,
      costConfig: costCheck.config,
      activeId: baseline.id,
      compareIds: { a: baseline.id, b: null },
      scenarios: [baseline],
    };
  }

  function getScenario(project, id) {
    if (!project || !Array.isArray(project.scenarios)) return null;
    return project.scenarios.find((s) => s.id === id) || null;
  }

  function cloneScenario(project, sourceId, rawName, now) {
    if (!project || !Array.isArray(project.scenarios)) return { ok: false, error: 'No active scenario project.' };
    if (project.scenarios.length >= MAX_SCENARIOS) return { ok: false, error: 'Maximum of ' + MAX_SCENARIOS + ' scenarios reached.' };
    const src = getScenario(project, sourceId);
    if (!src) return { ok: false, error: 'Source scenario not found.' };
    const check = validateScenarioName(rawName, project.scenarios);
    if (!check.ok) return check;
    const ts = now || new Date().toISOString();
    const id = nextScenarioId(project.scenarios);
    const created = makeScenario({
      id,
      name: check.name,
      immutable: false,
      sourceId: src.id,
      edit: src.edit,
      now: ts,
      notes: 'Cloned from ' + src.name + '.',
    });
    const next = {
      ...project,
      updatedAt: ts,
      scenarios: [...project.scenarios, created],
      compareIds: project.compareIds.b ? { ...project.compareIds } : { a: src.id, b: id },
    };
    return { ok: true, project: next, scenario: created };
  }

  function freezeNewBaseline(project, rawName, edit, now) {
    if (!project || !Array.isArray(project.scenarios)) return { ok: false, error: 'No active scenario project.' };
    const check = validateScenarioName(rawName || 'Baseline', project.scenarios);
    if (!check.ok) return check;
    const ts = now || new Date().toISOString();
    const id = 'baseline_' + (project.scenarios.length + 1);
    const created = makeScenario({
      id,
      name: check.name,
      immutable: true,
      edit,
      now: ts,
      notes: 'Frozen immutable baseline snapshot.',
    });
    return {
      ok: true,
      project: { ...project, updatedAt: ts, scenarios: [...project.scenarios, created] },
      scenario: created,
    };
  }

  function renameScenario(project, id, rawName, now) {
    const target = getScenario(project, id);
    if (!target) return { ok: false, error: 'Scenario not found.' };
    if (target.immutable) return { ok: false, error: 'The frozen baseline cannot be renamed.' };
    const check = validateScenarioName(rawName, project.scenarios, id);
    if (!check.ok) return check;
    const ts = now || new Date().toISOString();
    return {
      ok: true,
      project: {
        ...project,
        updatedAt: ts,
        scenarios: project.scenarios.map((s) => (s.id === id ? { ...s, name: check.name, updatedAt: ts } : s)),
      },
    };
  }

  function deleteScenario(project, id, now) {
    const target = getScenario(project, id);
    if (!target) return { ok: false, error: 'Scenario not found.' };
    if (target.immutable) return { ok: false, error: 'The frozen baseline cannot be deleted.' };
    if (project.scenarios.length <= 1) return { ok: false, error: 'Cannot delete the last remaining scenario.' };
    const ts = now || new Date().toISOString();
    const remaining = project.scenarios.filter((s) => s.id !== id);
    const activeId = project.activeId === id ? remaining[0].id : project.activeId;
    let a = project.compareIds.a === id ? remaining[0].id : project.compareIds.a;
    let b = project.compareIds.b === id ? (remaining.find((s) => s.id !== a)?.id || null) : project.compareIds.b;
    return {
      ok: true,
      project: {
        ...project,
        updatedAt: ts,
        activeId,
        compareIds: { a, b },
        scenarios: remaining,
      },
    };
  }

  function updateScenarioEdit(project, id, edit, now) {
    const target = getScenario(project, id);
    if (!target) return { ok: false, error: 'Scenario not found.' };
    if (target.immutable) return { ok: false, error: 'Baseline is frozen and immutable. Clone it into a variant to edit.' };
    const nextEdit = cloneEdit(edit);
    if (TC.sameEdit(target.edit, nextEdit)) return { ok: true, project, unchanged: true };
    const ts = now || new Date().toISOString();
    return {
      ok: true,
      project: {
        ...project,
        updatedAt: ts,
        scenarios: project.scenarios.map((s) => (s.id === id ? { ...s, edit: nextEdit, updatedAt: ts } : s)),
      },
    };
  }

  function switchScenario(project, targetId) {
    const target = getScenario(project, targetId);
    if (!target) return { ok: false, error: 'Scenario not found.' };
    return { ok: true, project: { ...project, activeId: targetId }, scenario: target };
  }

  /* ---------- Deadhead matrix import & validation ---------- */
  function matrixKey(fromStopId, toStopId) {
    return BC && BC.deadheadKey ? BC.deadheadKey(fromStopId, toStopId) : (fromStopId + '\n' + toStopId);
  }

  function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; }
          else inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  }

  function validateDeadheadMatrix(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, error: 'Deadhead matrix must be an object.' };
    }
    if (!Array.isArray(raw.rows) || !raw.rows.length) {
      return { ok: false, error: 'Deadhead matrix contains no rows.' };
    }
    const entries = {};
    const seen = new Map();
    const sources = new Set();
    for (let idx = 0; idx < raw.rows.length; idx++) {
      const row = raw.rows[idx];
      if (!row || typeof row !== 'object') return { ok: false, error: 'Invalid matrix row at index ' + idx + '.' };
      const fromId = String(row.from_stop_id ?? '').trim();
      const toId = String(row.to_stop_id ?? '').trim();
      if (!fromId || !toId) return { ok: false, error: 'Matrix row ' + (idx + 1) + ' is missing from_stop_id or to_stop_id.' };
      if (/[\x00-\x1f\x7f]/.test(fromId) || /[\x00-\x1f\x7f]/.test(toId)) {
        return { ok: false, error: 'Matrix row ' + (idx + 1) + ' contains invalid control characters.' };
      }
      const dist = Number(row.distance_km);
      if (!Number.isFinite(dist) || dist < 0) {
        return { ok: false, error: 'Matrix row ' + (idx + 1) + ' has invalid distance_km.' };
      }
      let durSec;
      if (row.duration_sec !== undefined && row.duration_sec !== null && String(row.duration_sec).trim() !== '') {
        durSec = Number(row.duration_sec);
      } else if (row.duration_min !== undefined && row.duration_min !== null && String(row.duration_min).trim() !== '') {
        durSec = Number(row.duration_min) * 60;
      } else {
        return { ok: false, error: 'Matrix row ' + (idx + 1) + ' requires duration_sec or duration_min.' };
      }
      if (!Number.isFinite(durSec) || durSec < 0) {
        return { ok: false, error: 'Matrix row ' + (idx + 1) + ' has invalid duration.' };
      }
      durSec = Math.round(durSec);
      const src = String(row.source || raw.source || 'local_matrix').trim().slice(0, 120) || 'local_matrix';
      const notes = String(row.notes || '').trim().slice(0, 240);
      const key = matrixKey(fromId, toId);
      if (seen.has(key)) {
        const prev = seen.get(key);
        if (Math.abs(prev.distanceKm - dist) > 1e-6 || prev.durationSec !== durSec) {
          return { ok: false, error: 'Conflicting duplicate directed pair in matrix: ' + fromId + ' → ' + toId + '.' };
        }
        continue;
      }
      const rec = { fromStopId: fromId, toStopId: toId, distanceKm: dist, durationSec: durSec, source: src, notes };
      seen.set(key, rec);
      entries[key] = rec;
      sources.add(src);
    }
    return {
      ok: true,
      matrix: {
        filename: String(raw.filename || '').slice(0, 120),
        source: [...sources].join(', '),
        importedAt: typeof raw.importedAt === 'string' ? raw.importedAt : new Date().toISOString(),
        rowCount: Object.keys(entries).length,
        entries,
      },
    };
  }

  function parseDeadheadMatrixCsv(text, filename) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Deadhead matrix CSV is empty.' };
    if (text.length > MAX_MATRIX_BYTES) return { ok: false, error: 'Deadhead matrix CSV exceeds 5 MiB limit.' };
    const cleanText = text.replace(/^\uFEFF/, '');
    const lines = cleanText.split(/\r?\n/).filter((l) => l.trim() !== '');
    if (lines.length < 2) return { ok: false, error: 'Deadhead matrix CSV needs a header and at least one data row.' };
    const header = parseCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
    const idxOf = (name) => header.indexOf(name);
    const iFrom = idxOf('from_stop_id');
    const iTo = idxOf('to_stop_id');
    const iDist = idxOf('distance_km');
    const iSec = idxOf('duration_sec');
    const iMin = idxOf('duration_min');
    const iSrc = idxOf('source');
    const iNotes = idxOf('notes');
    if (iFrom < 0 || iTo < 0 || iDist < 0 || (iSec < 0 && iMin < 0)) {
      return { ok: false, error: 'CSV requires columns: from_stop_id, to_stop_id, distance_km, and duration_sec (or duration_min).' };
    }
    const rows = [];
    for (let i = 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      rows.push({
        from_stop_id: cols[iFrom],
        to_stop_id: cols[iTo],
        distance_km: cols[iDist],
        duration_sec: iSec >= 0 ? cols[iSec] : undefined,
        duration_min: iMin >= 0 ? cols[iMin] : undefined,
        source: iSrc >= 0 ? cols[iSrc] : undefined,
        notes: iNotes >= 0 ? cols[iNotes] : undefined,
      });
    }
    return validateDeadheadMatrix({ filename, rows });
  }

  function parseDeadheadMatrixJson(text, filename) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Deadhead matrix JSON is empty.' };
    if (text.length > MAX_MATRIX_BYTES) return { ok: false, error: 'Deadhead matrix JSON exceeds 5 MiB limit.' };
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, error: 'Deadhead matrix is not valid JSON.' }; }
    if (hasForbiddenKey(data, 0)) return { ok: false, error: 'Deadhead matrix contains forbidden object keys.' };
    if (Array.isArray(data)) return validateDeadheadMatrix({ filename, rows: data });
    if (data && typeof data === 'object' && Array.isArray(data.rows)) {
      return validateDeadheadMatrix({ filename: filename || data.filename, source: data.source, importedAt: data.importedAt, rows: data.rows });
    }
    return { ok: false, error: 'Deadhead matrix JSON must be an array of rows or an object with a rows array.' };
  }

  function mergeMatrixIntoBlkCfg(blkCfg, deadheadMatrix) {
    const base = blkCfg || { minLayover: 300, deadheads: {} };
    if (!deadheadMatrix || !deadheadMatrix.entries) return base;
    const deadheads = { ...(base.deadheads || {}) };
    const deadheadDistances = { ...(base.deadheadDistances || {}) };
    const deadheadSources = { ...(base.deadheadSources || {}) };
    for (const [k, rec] of Object.entries(deadheadMatrix.entries)) {
      if (FORBIDDEN_KEYS.has(k)) continue;
      deadheads[k] = rec.durationSec;
      deadheadDistances[k] = rec.distanceKm;
      deadheadSources[k] = rec.source || 'routed_matrix';
    }
    return { ...base, deadheads, deadheadDistances, deadheadSources };
  }

  /* ---------- Geometry & distances ---------- */
  function toCoord(v) {
    if (v === null || v === undefined || v === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function convertDistanceToKm(value, unit) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return null;
    if (unit === 'km') return n;
    if (unit === 'm') return n / 1000;
    if (unit === 'mi') return n * 1.609344;
    return null;
  }

  function haversineKm(a, b) {
    if (!a || !b) return null;
    const latA = toCoord(a.lat), lonA = toCoord(a.lon);
    const latB = toCoord(b.lat), lonB = toCoord(b.lon);
    if (!Number.isFinite(latA) || !Number.isFinite(lonA) || !Number.isFinite(latB) || !Number.isFinite(lonB)) {
      return null;
    }
    const R = 6371.0088;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(latB - latA);
    const dLon = toRad(lonB - lonA);
    const lat1 = toRad(latA);
    const lat2 = toRad(latB);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function sortShapePoints(points) {
    if (!Array.isArray(points) || !points.length) return [];
    const hasOrder = points.every((p) => p && Number.isFinite(Number(p.order)));
    return hasOrder ? [...points].sort((a, b) => Number(a.order) - Number(b.order)) : points;
  }

  function polylineKm(points) {
    const sorted = sortShapePoints(points);
    if (sorted.length < 2) return null;
    let total = 0;
    for (let i = 1; i < sorted.length; i++) {
      const seg = haversineKm(sorted[i - 1], sorted[i]);
      if (seg === null) return null;
      total += seg;
    }
    return total;
  }

  function shapeDistSpanKm(distArray, unit) {
    if (!ALLOWED_SHAPE_DIST_UNITS.includes(unit) || unit === 'unknown') return null;
    if (!Array.isArray(distArray) || distArray.length < 2) return null;
    const nums = distArray.map((v) => (v === null || v === undefined || String(v).trim() === '' ? NaN : Number(v)));
    if (!Number.isFinite(nums[0]) || !Number.isFinite(nums[nums.length - 1])) return null;
    for (let i = 1; i < nums.length; i++) {
      if (Number.isFinite(nums[i]) && Number.isFinite(nums[i - 1]) && nums[i] + 1e-9 < nums[i - 1]) {
        return null; // decreasing shape_dist_traveled is invalid
      }
    }
    if (nums.some((n) => !Number.isFinite(n))) return null;
    return convertDistanceToKm(nums[nums.length - 1] - nums[0], unit);
  }

  function tripDistanceKm(run, stops, shapes, shapeDistUnit) {
    const baseTrip = run.trip || run.base || null;
    const unit = shapeDistUnit || 'unknown';
    // 0. Explicit precomputed distance on trip or run (used in fixtures)
    if (run.distanceKm !== undefined && Number.isFinite(run.distanceKm) && run.distanceKm >= 0) {
      return { km: run.distanceKm, source: 'shape_dist_traveled', status: 'gtfs_dist' };
    }
    if (baseTrip && Number.isFinite(baseTrip.distanceKm) && baseTrip.distanceKm >= 0) {
      return { km: baseTrip.distanceKm, source: 'shape_dist_traveled', status: 'gtfs_dist' };
    }
    // 1. Trustworthy GTFS shape_dist_traveled along stop_times (only when unit is explicit!)
    if (baseTrip && Array.isArray(baseTrip.dist)) {
      const spanKm = shapeDistSpanKm(baseTrip.dist, unit);
      if (spanKm !== null && spanKm >= 0) {
        return { km: spanKm, source: 'shape_dist_traveled', status: 'gtfs_dist' };
      }
    }
    // 2. Matched shape geometry from shapes.txt (shape_dist_traveled if explicit unit & full coverage, else polyline geometry)
    const shapeId = (baseTrip && baseTrip.shape) || run.shape || '';
    if (shapeId && shapes) {
      let pts = null;
      if (typeof shapes.get === 'function') pts = shapes.get(shapeId);
      else if (Array.isArray(shapes)) {
        const hit = shapes.find((entry) => Array.isArray(entry) && entry[0] === shapeId);
        pts = hit ? hit[1] : null;
      } else {
        pts = shapes[shapeId];
      }
      const sorted = sortShapePoints(pts);
      if (sorted.length >= 2) {
        if (unit !== 'unknown' && sorted.every((p) => p && p.dist !== undefined && String(p.dist).trim() !== '')) {
          const sKm = shapeDistSpanKm(sorted.map((p) => p.dist), unit);
          if (sKm !== null && sKm >= 0) return { km: sKm, source: 'shape_dist_traveled', status: 'gtfs_dist' };
        }
        const d = polylineKm(sorted);
        if (d !== null && d >= 0) return { km: d, source: 'shape_geometry', status: 'geometry', points: sorted.length };
      }
    }
    // 3. Fallback: straight-line stop-to-stop Haversine estimate (never labeled exact)
    const seq = (baseTrip && Array.isArray(baseTrip.stops) && baseTrip.stops) || run.stops || [];
    if (!seq.length || !Array.isArray(stops)) {
      return { km: null, source: 'missing', status: 'incomplete', reason: 'Missing stop sequence for trip ' + (run.id || '') + '.' };
    }
    let total = 0;
    for (let i = 0; i < seq.length; i++) {
      const idx = seq[i];
      const st = typeof idx === 'number' ? stops[idx] : stops.find((s) => s.id === idx);
      if (!st || !Number.isFinite(toCoord(st.lat)) || !Number.isFinite(toCoord(st.lon))) {
        return { km: null, source: 'missing', status: 'incomplete', reason: 'Missing stop coordinates on trip ' + (run.id || '') + '.' };
      }
      if (i > 0) {
        const prevIdx = seq[i - 1];
        const prev = typeof prevIdx === 'number' ? stops[prevIdx] : stops.find((s) => s.id === prevIdx);
        const seg = haversineKm(prev, st);
        if (seg === null) {
          return { km: null, source: 'missing', status: 'incomplete', reason: 'Invalid stop coordinates on trip ' + (run.id || '') + '.' };
        }
        total += seg;
      }
    }
    return { km: total, source: 'stop_polyline_estimate', status: 'estimate' };
  }

  function round2(n) { return Math.round(n * 100) / 100; }
  function round1(n) { return Math.round(n * 10) / 10; }
  // Consistent half-away-from-zero cent rounding for monetary amounts.
  function roundCents(n) {
    if (!Number.isFinite(n)) return 0;
    const sign = n < 0 ? -1 : 1;
    return sign * (Math.floor(Math.abs(n) * 100 + 0.5 + 1e-12) / 100);
  }

  function formatDuration(sec) {
    if (!Number.isFinite(sec)) return '—';
    const m = sec / 60;
    return Number.isInteger(m) ? m + ' min' : round1(m) + ' min';
  }

  /* ---------- Core metrics computation ---------- */
  function computeScenarioMetrics({
    edit,
    groups,
    allTrips,
    mates,
    days,
    day,
    scope,
    stops,
    routes,
    shapes,
    blkCfg,
    costConfig,
    deadheadMatrix,
  }) {
    const costCheck = validateCostConfig(costConfig || DEFAULT_COST_CONFIG);
    const cc = costCheck.ok ? costCheck.config : { ...DEFAULT_COST_CONFIG };
    const safeEdit = cloneEdit(edit);
    const effScope = scope || (Number.isInteger(day) ? new Set([day]) : null);
    const bCfg = mergeMatrixIntoBlkCfg(blkCfg, deadheadMatrix);

    // 1. Scheduled trips & directional headways
    const directions = [];
    let totalTrips = 0;
    let overnightTrips = 0;
    let hasFrequency = false;
    let hasInvalidTimes = false;

    for (const g of groups || []) {
      const runs = Number.isInteger(day) ? TC.runs(safeEdit, g, day, { days, scope: effScope }) : [];
      const starts = [];
      for (const r of runs) {
        if (r.trip && r.trip.frequency) hasFrequency = true;
        const arrList = Array.isArray(r.arr) ? r.arr : [];
        const depList = Array.isArray(r.dep) ? r.dep : [];
        if (!arrList.length || !depList.length) { hasInvalidTimes = true; continue; }
        const firstDep = depList.find((t) => Number.isFinite(t));
        const lastArr = [...arrList].reverse().find((t) => Number.isFinite(t));
        if (!Number.isFinite(firstDep) || !Number.isFinite(lastArr) || lastArr < firstDep) {
          hasInvalidTimes = true;
        } else {
          starts.push(firstDep);
          if (lastArr >= 86400) overnightTrips++;
        }
      }
      starts.sort((a, b) => a - b);
      let minSec = null, maxSec = null, avgSec = null;
      if (starts.length >= 2) {
        const gaps = [];
        for (let i = 1; i < starts.length; i++) gaps.push(starts[i] - starts[i - 1]);
        minSec = Math.min(...gaps);
        maxSec = Math.max(...gaps);
        avgSec = gaps.reduce((s, x) => s + x, 0) / gaps.length;
      }
      const firstStop = stops && stops[g.stops[0]] ? stops[g.stops[0]].name : String(g.stops[0]);
      const lastStop = stops && stops[g.stops[g.stops.length - 1]] ? stops[g.stops[g.stops.length - 1]].name : String(g.stops[g.stops.length - 1]);
      const label = firstStop + ' → ' + lastStop + (g.headsigns && g.headsigns[0] ? ' (' + g.headsigns[0] + ')' : '');
      directions.push({
        key: g.key || (g.stops[0] + '>' + g.stops[g.stops.length - 1]),
        label,
        tripCount: runs.length,
        firstDepSec: starts.length ? starts[0] : null,
        lastDepSec: starts.length ? starts[starts.length - 1] : null,
        headwayMinSec: minSec,
        headwayAvgSec: avgSec,
        headwayMaxSec: maxSec,
        headwayLabel: avgSec !== null
          ? round1(avgSec / 60) + ' min avg' + (minSec !== maxSec ? ' (' + round1(minSec / 60) + '–' + round1(maxSec / 60) + ')' : '')
          : (runs.length === 1 ? 'Single trip' : 'No service'),
      });
      totalTrips += runs.length;
    }

    // 2. Vehicle blocks & feasibility for the selected date
    const dayInfo = Number.isInteger(day) && Array.isArray(allTrips)
      ? BC.buildDay(day, allTrips, mates || [], safeEdit, days, effScope, stops || [], routes || [], bCfg, false)
      : { vehicles: [], unassigned: [], conflicts: [], unknownTransfers: [], stats: { vehicleCount: 0, assignedTrips: 0, unassignedTrips: 0, conflictCount: 0, unknownTransferCount: 0, overlapCount: 0, deadheadConflictCount: 0, shortLayoverCount: 0, overnightCount: 0 } };

    // Only count line-owned runs for line metrics; keep track of cross-line conflicts
    const lineTripsById = new Map((allTrips || []).map((t) => [t.id, t]));
    const editableRuns = [...dayInfo.vehicles.flatMap((v) => v.runs), ...dayInfo.unassigned].filter((r) => !r.mate && !r.ghost);
    const conflictCount = dayInfo.conflicts.filter((c) => c.type !== 'unknown_transfer').length;
    const unknownTransferCount = dayInfo.unknownTransfers.length;
    const unassignedCount = dayInfo.stats.unassignedTrips;
    const lineVehicles = new Map();
    for (const r of editableRuns) {
      if (!r.block) continue;
      if (!lineVehicles.has(r.block)) lineVehicles.set(r.block, []);
      lineVehicles.get(r.block).push(r);
    }
    for (const list of lineVehicles.values()) {
      list.sort((a, b) => a.start - b.start || a.end - b.end || (a.id < b.id ? -1 : 1));
    }

    // Detect stale assignments (edited times that caused overlap or invalid link with assigned block)
    let staleAssignments = 0;
    for (const r of editableRuns) {
      if (r.block && safeEdit.trips[r.id] && dayInfo.conflicts.some((c) => c.type !== 'unknown_transfer' && c.ids && c.ids.includes(r.id))) {
        staleAssignments++;
      }
    }

    const vehReasons = [];
    if (hasInvalidTimes) vehReasons.push('Invalid trip times present');
    if (hasFrequency) vehReasons.push('Frequency-based trips cannot be blocked individually');
    if (unassignedCount > 0) vehReasons.push(unassignedCount + ' unassigned trip(s)');
    if (conflictCount > 0) vehReasons.push(conflictCount + ' vehicle conflict(s)');
    if (unknownTransferCount > 0) vehReasons.push(unknownTransferCount + ' unknown transfer(s)');
    if (staleAssignments > 0) vehReasons.push(staleAssignments + ' stale block assignment(s)');

    const feasible = vehReasons.length === 0;
    const vehStatus = hasInvalidTimes || conflictCount > 0
      ? 'infeasible'
      : staleAssignments > 0
        ? 'stale'
        : unknownTransferCount > 0
          ? 'unknown'
          : unassignedCount > 0 || hasFrequency
            ? 'incomplete'
            : 'exact';

    // 3. Service km with explicit coverage tracking (shape_dist_traveled > shape_geometry > estimate > missing)
    let serviceKmTotal = 0;
    let serviceStatus = 'gtfs_dist';
    let serviceSource = '';
    const serviceReasons = [];
    const coverage = { totalTrips: editableRuns.length, shapeDistTrips: 0, shapeGeometryTrips: 0, estimateTrips: 0, missingTrips: 0, pctExact: 100 };
    for (const r of editableRuns) {
      const tripObj = r.made ? (lineTripsById.get(r.like) || null) : (lineTripsById.get(r.id) || null);
      const dist = tripDistanceKm({ ...r, trip: tripObj }, stops, shapes, cc.shapeDistUnit);
      if (dist.status === 'incomplete') {
        coverage.missingTrips++;
        serviceStatus = 'incomplete';
        if (serviceReasons.length < 3) serviceReasons.push(dist.reason);
      } else {
        serviceKmTotal += dist.km;
        if (dist.source === 'shape_dist_traveled') coverage.shapeDistTrips++;
        else if (dist.source === 'shape_geometry') coverage.shapeGeometryTrips++;
        else coverage.estimateTrips++;
        if (dist.status === 'estimate') serviceStatus = 'estimate';
        else if (dist.status === 'geometry' && serviceStatus === 'gtfs_dist') serviceStatus = 'geometry';
      }
    }
    const exactTrips = coverage.shapeDistTrips + coverage.shapeGeometryTrips;
    coverage.pctExact = coverage.totalTrips ? Math.round((100 * exactTrips) / coverage.totalTrips) : 100;
    if (serviceStatus === 'incomplete') {
      serviceSource = 'missing';
    } else if (coverage.shapeDistTrips === coverage.totalTrips && coverage.totalTrips > 0) {
      serviceSource = 'shape_dist_traveled';
    } else if (coverage.shapeGeometryTrips === coverage.totalTrips && coverage.totalTrips > 0) {
      serviceSource = 'shape_geometry';
    } else if (coverage.estimateTrips === coverage.totalTrips && coverage.totalTrips > 0) {
      serviceSource = 'stop_polyline_estimate';
    } else if (exactTrips > 0 && coverage.estimateTrips > 0) {
      serviceSource = 'mixed';
    } else if (exactTrips > 0) {
      serviceSource = 'shape_geometry';
    } else {
      serviceSource = 'none';
    }
    if (serviceSource === 'stop_polyline_estimate') {
      serviceReasons.push('Straight-line stop-to-stop estimate (no shape geometry loaded).');
    } else if (serviceSource === 'shape_geometry') {
      serviceReasons.push('GTFS shapes.txt polyline geometry (not road odometer).');
    } else if (serviceSource === 'mixed') {
      serviceReasons.push(exactTrips + '/' + coverage.totalTrips + ' trips use GTFS shape data; ' + coverage.estimateTrips + ' use straight-line estimate.');
    }
    const serviceKm = serviceStatus === 'incomplete'
      ? { value: null, rawKm: null, status: 'incomplete', source: 'missing', coverage, reasons: serviceReasons }
      : {
        value: round2(serviceKmTotal),
        rawKm: serviceKmTotal,
        status: serviceStatus,
        source: serviceSource,
        coverage,
        reasons: serviceReasons,
      };

    // 4. Deadhead km & paid vehicle time breakdown (NO double counting!)
    //    For every vehicle block: paidSec = blockSpan = revenueSec + deadheadSec + layoverSec
    let deadheadSec = 0;
    let deadheadKmTotal = 0;
    let layoverSec = 0;
    let dhStatus = feasible ? 'exact' : vehStatus;
    let dhSource = 'same_stop';
    const dhReasons = [...vehReasons];
    let vehicleSpanSec = 0;
    let driveSec = 0;
    let routedMatrixLinks = 0;
    let configuredLinks = 0;
    let estimateLinks = 0;
    const unknownPairsMap = new Map();

    for (const chain of lineVehicles.values()) {
      if (!chain.length) continue;
      vehicleSpanSec += chain[chain.length - 1].end - chain[0].start;
      for (let i = 0; i < chain.length; i++) {
        driveSec += chain[i].end - chain[i].start;
        if (i === 0) continue;
        const link = BC.transition(chain[i - 1], chain[i], bCfg.deadheads || {}, bCfg.minLayover ?? 300);
        if (!link.known) {
          dhStatus = 'unknown';
          const uKey = matrixKey(link.fromStopId, link.toStopId);
          if (!unknownPairsMap.has(uKey)) unknownPairsMap.set(uKey, { fromStopId: link.fromStopId, toStopId: link.toStopId });
          if (dhReasons.length < 5) dhReasons.push('Unknown transfer from ' + link.fromStopId + ' to ' + link.toStopId);
        } else if (link.type !== 'ok') {
          dhStatus = 'infeasible';
          if (dhReasons.length < 5) dhReasons.push('Infeasible transfer (' + link.type + ') between ' + chain[i - 1].id + ' and ' + chain[i].id);
        } else {
          layoverSec += Math.max(0, link.gap - (link.deadhead || 0));
          if (link.deadhead > 0) {
            deadheadSec += link.deadhead;
            const pairKey = matrixKey(link.fromStopId, link.toStopId);
            const explicitKm = bCfg.deadheadDistances && Number.isFinite(bCfg.deadheadDistances[pairKey]) ? bCfg.deadheadDistances[pairKey] : null;
            const isMatrix = Boolean(deadheadMatrix && deadheadMatrix.entries && deadheadMatrix.entries[pairKey]);
            if (explicitKm !== null) {
              deadheadKmTotal += explicitKm;
              if (isMatrix) {
                routedMatrixLinks++;
                if (dhSource === 'same_stop' || dhSource === 'configured_distance') dhSource = 'routed_matrix';
                if (dhStatus === 'exact') dhStatus = 'matrix';
              } else {
                configuredLinks++;
                if (dhSource === 'same_stop') dhSource = 'configured_distance';
              }
            } else {
              deadheadKmTotal += (link.deadhead / 3600) * cc.deadheadSpeedKmh;
              estimateLinks++;
              dhSource = 'speed_estimate';
              if (dhStatus === 'exact') dhStatus = 'estimate';
            }
          }
        }
      }
    }

    const dhNotes = [];
    if (dhStatus === 'estimate') {
      dhNotes.push('Estimated from configured deadhead time × ' + cc.deadheadSpeedKmh + ' km/h.');
    } else if (dhStatus === 'matrix') {
      dhNotes.push('Imported directed matrix (' + ((deadheadMatrix && deadheadMatrix.source) || 'routed_matrix') + '; not GPS actual).');
    }
    const deadheadKm = (dhStatus === 'exact' || dhStatus === 'matrix' || dhStatus === 'estimate')
      ? {
        value: round2(deadheadKmTotal),
        rawKm: deadheadKmTotal,
        seconds: deadheadSec,
        status: dhStatus,
        source: dhSource,
        matrixLinks: routedMatrixLinks,
        configuredLinks,
        estimateLinks,
        reasons: dhNotes,
      }
      : { value: null, rawKm: null, seconds: null, status: dhStatus, source: 'unavailable', matrixLinks: 0, configuredLinks: 0, estimateLinks: 0, reasons: dhReasons };

    const timeBreakdown = feasible
      ? {
        status: 'exact',
        revenueHours: round2(driveSec / 3600),
        deadheadHours: round2(deadheadSec / 3600),
        layoverHours: round2(layoverSec / 3600),
        paidVehicleHours: round2(vehicleSpanSec / 3600),
        revenueSec: driveSec,
        deadheadSec,
        layoverSec,
        paidSec: vehicleSpanSec,
      }
      : {
        status: vehStatus,
        revenueHours: null,
        deadheadHours: null,
        layoverHours: null,
        paidVehicleHours: null,
        revenueSec: null,
        deadheadSec: null,
        layoverSec: null,
        paidSec: null,
      };

    const vehicleHours = feasible
      ? { value: round2(vehicleSpanSec / 3600), status: 'exact', reasons: [] }
      : { value: null, status: vehStatus, reasons: vehReasons };

    const vehicles = {
      value: feasible ? lineVehicles.size : null,
      assignedCount: lineVehicles.size,
      unassignedCount,
      conflictCount,
      unknownTransferCount,
      staleAssignments,
      status: vehStatus,
      reasons: vehReasons,
      utilization: feasible && vehicleSpanSec > 0 ? Math.round((100 * driveSec) / vehicleSpanSec) : null,
    };

    // 5. Operating cost — NEVER sum partial/missing/infeasible inputs as an exact total!
    const costReasons = [];
    if (serviceKm.value === null) costReasons.push('Service km incomplete');
    if (deadheadKm.value === null) costReasons.push('Deadhead km unavailable (' + deadheadKm.status + ')');
    if (vehicleHours.value === null) costReasons.push('Paid vehicle hours unavailable (' + vehicleHours.status + ')');
    if (vehicles.value === null) costReasons.push('Vehicle count unavailable (' + vehicles.status + ')');

    let operatingCost;
    if (costReasons.length > 0) {
      operatingCost = {
        value: null,
        status: vehStatus !== 'exact' ? vehStatus : 'incomplete',
        currency: cc.currency,
        breakdown: null,
        reasons: costReasons,
      };
    } else {
      // Compute every monetary component from RAW unrounded km and RAW seconds before half-up cent rounding.
      const svcKmRaw = serviceKm.rawKm !== null && serviceKm.rawKm !== undefined ? serviceKm.rawKm : serviceKm.value;
      const dhKmRaw = deadheadKm.rawKm !== null && deadheadKm.rawKm !== undefined ? deadheadKm.rawKm : deadheadKm.value;
      const svcCost = roundCents(svcKmRaw * cc.costPerServiceKm);
      const dhCost = roundCents(dhKmRaw * cc.costPerDeadheadKm);
      const vhCost = roundCents((vehicleSpanSec / 3600) * cc.costPerVehicleHour);
      const vfCost = roundCents(vehicles.value * cc.costPerVehicleDay);
      const totalCost = roundCents(svcCost + dhCost + vhCost + vfCost);
      const anyEst = serviceKm.status === 'estimate' || deadheadKm.status === 'estimate';
      const costNotes = ['Modeled cost from configured rates (not accounting actuals).'];
      if (anyEst) costNotes.push('Includes estimated distance inputs.');
      if (layoverSec > driveSec && layoverSec > 0) {
        costNotes.push('Includes ' + round2(layoverSec / 3600) + ' h layover; all gaps inside a vehicle block count as paid (no driver duties).');
      }
      operatingCost = {
        value: totalCost,
        status: anyEst ? 'estimate' : 'modeled',
        currency: cc.currency,
        breakdown: {
          serviceCost: svcCost,
          deadheadCost: dhCost,
          paidVehicleHoursCost: vhCost,
          vehicleHoursCost: vhCost, // alias for backward compat
          vehicleFixedCost: vfCost,
        },
        reasons: costNotes,
      };
    }

    return {
      day,
      scheduledTrips: {
        value: hasInvalidTimes ? null : totalTrips,
        rawCount: totalTrips,
        overnightCount: overnightTrips,
        status: hasInvalidTimes ? 'infeasible' : 'exact',
        reasons: hasInvalidTimes ? ['Invalid trip times present'] : [],
      },
      directions,
      vehicles,
      serviceKm,
      deadheadKm,
      vehicleHours,
      timeBreakdown,
      operatingCost,
      feasible,
      costConfig: cc,
      hasFrequency,
      hasInvalidTimes,
      unknownPairs: [...unknownPairsMap.values()],
      deadheadMatrix: deadheadMatrix ? {
        filename: deadheadMatrix.filename || '',
        source: deadheadMatrix.source || '',
        rowCount: deadheadMatrix.rowCount || 0,
      } : null,
    };
  }

  const COMPARABLE_STATUSES = new Set(['exact', 'gtfs_dist', 'geometry', 'matrix', 'modeled', 'estimate']);
  function deltaMetric(a, b) {
    const okA = a && a.value !== null && COMPARABLE_STATUSES.has(a.status);
    const okB = b && b.value !== null && COMPARABLE_STATUSES.has(b.status);
    if (!okA || !okB) {
      return {
        delta: null,
        pct: null,
        status: 'unavailable',
        reason: !okA ? (a?.reasons?.[0] || a?.status || 'Baseline unavailable') : (b?.reasons?.[0] || b?.status || 'Variant unavailable'),
      };
    }
    const delta = roundCents(b.value - a.value);
    const pct = a.value !== 0 ? round1(((b.value - a.value) / a.value) * 100) : null;
    const status = (a.status === 'estimate' || b.status === 'estimate') ? 'estimate'
      : (a.status === 'modeled' || b.status === 'modeled') ? 'modeled'
        : (a.status === 'matrix' || b.status === 'matrix') ? 'matrix'
          : (a.status === 'geometry' || b.status === 'geometry') ? 'geometry'
            : (a.status === 'gtfs_dist' || b.status === 'gtfs_dist') ? 'gtfs_dist'
              : 'exact';
    return { delta, pct, status, reason: '' };
  }

  function compareSubMetric(aVal, bVal, okA, okB, statusA, statusB, reasonA, reasonB) {
    if (!okA || !okB || aVal === null || bVal === null) {
      return { delta: null, pct: null, status: 'unavailable', reason: !okA ? reasonA : reasonB };
    }
    const delta = roundCents(bVal - aVal);
    const pct = aVal !== 0 ? round1(((bVal - aVal) / aVal) * 100) : null;
    return { delta, pct, status: (statusA === 'estimate' || statusB === 'estimate') ? 'estimate' : 'exact', reason: '' };
  }

  function compareMetrics(a, b) {
    const dirMap = new Map();
    for (const d of a.directions || []) dirMap.set(d.key, { a: d, b: null });
    for (const d of b.directions || []) {
      if (dirMap.has(d.key)) dirMap.get(d.key).b = d;
      else dirMap.set(d.key, { a: null, b: d });
    }
    const directions = [...dirMap.entries()].map(([key, pair]) => ({
      key,
      label: (pair.a || pair.b).label,
      a: pair.a,
      b: pair.b,
      tripDelta: pair.a && pair.b ? pair.b.tripCount - pair.a.tripCount : null,
      headwayAvgDeltaSec: (pair.a && pair.b && pair.a.headwayAvgSec !== null && pair.b.headwayAvgSec !== null)
        ? Math.round(pair.b.headwayAvgSec - pair.a.headwayAvgSec)
        : null,
    }));
    const tbA = a.timeBreakdown || {}, tbB = b.timeBreakdown || {};
    const okTbA = tbA.status === 'exact', okTbB = tbB.status === 'exact';
    const cbA = a.operatingCost && a.operatingCost.breakdown, cbB = b.operatingCost && b.operatingCost.breakdown;
    const okCbA = Boolean(cbA), okCbB = Boolean(cbB);
    return {
      a,
      b,
      deltas: {
        scheduledTrips: deltaMetric(a.scheduledTrips, b.scheduledTrips),
        vehicles: deltaMetric(a.vehicles, b.vehicles),
        serviceKm: deltaMetric(a.serviceKm, b.serviceKm),
        deadheadKm: deltaMetric(a.deadheadKm, b.deadheadKm),
        vehicleHours: deltaMetric(a.vehicleHours, b.vehicleHours),
        operatingCost: deltaMetric(a.operatingCost, b.operatingCost),
        timeBreakdown: {
          revenueHours: compareSubMetric(tbA.revenueHours, tbB.revenueHours, okTbA, okTbB, 'exact', 'exact', tbA.status || 'unavailable', tbB.status || 'unavailable'),
          deadheadHours: compareSubMetric(tbA.deadheadHours, tbB.deadheadHours, okTbA, okTbB, 'exact', 'exact', tbA.status || 'unavailable', tbB.status || 'unavailable'),
          layoverHours: compareSubMetric(tbA.layoverHours, tbB.layoverHours, okTbA, okTbB, 'exact', 'exact', tbA.status || 'unavailable', tbB.status || 'unavailable'),
          paidVehicleHours: compareSubMetric(tbA.paidVehicleHours, tbB.paidVehicleHours, okTbA, okTbB, 'exact', 'exact', tbA.status || 'unavailable', tbB.status || 'unavailable'),
        },
        costBreakdown: {
          serviceCost: compareSubMetric(cbA?.serviceCost, cbB?.serviceCost, okCbA, okCbB, a.serviceKm.status, b.serviceKm.status, a.operatingCost.status, b.operatingCost.status),
          deadheadCost: compareSubMetric(cbA?.deadheadCost, cbB?.deadheadCost, okCbA, okCbB, a.deadheadKm.status, b.deadheadKm.status, a.operatingCost.status, b.operatingCost.status),
          paidVehicleHoursCost: compareSubMetric(cbA?.paidVehicleHoursCost, cbB?.paidVehicleHoursCost, okCbA, okCbB, 'exact', 'exact', a.operatingCost.status, b.operatingCost.status),
          vehicleFixedCost: compareSubMetric(cbA?.vehicleFixedCost, cbB?.vehicleFixedCost, okCbA, okCbB, 'exact', 'exact', a.operatingCost.status, b.operatingCost.status),
        },
      },
      directions,
    };
  }

  /* ---------- Versioned project save / reopen ---------- */
  function serializeProject(project) {
    return JSON.stringify({
      schema: PROJECT_SCHEMA,
      version: PROJECT_VERSION,
      exportedAt: new Date().toISOString(),
      feed: project.feed,
      lineId: project.lineId,
      day: project.day,
      costConfig: project.costConfig,
      ...(project.deadheadMatrix ? {
        deadheadMatrix: {
          filename: project.deadheadMatrix.filename || '',
          source: project.deadheadMatrix.source || '',
          importedAt: project.deadheadMatrix.importedAt || '',
          rows: Object.values(project.deadheadMatrix.entries || {}).map((r) => ({
            from_stop_id: r.fromStopId,
            to_stop_id: r.toStopId,
            distance_km: r.distanceKm,
            duration_sec: r.durationSec,
            source: r.source,
            notes: r.notes,
          })),
        },
      } : {}),
      activeId: project.activeId,
      compareIds: project.compareIds,
      scenarios: project.scenarios.map((s) => ({
        id: s.id,
        name: s.name,
        immutable: Boolean(s.immutable),
        sourceId: s.sourceId || null,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        notes: s.notes || '',
        edit: cloneEdit(s.edit),
      })),
    }, null, 2);
  }

  function hasForbiddenKey(obj, depth) {
    if (depth > 20) return true;
    if (!obj || typeof obj !== 'object') return false;
    for (const k of Object.keys(obj)) {
      if (FORBIDDEN_KEYS.has(k)) return true;
      if (hasForbiddenKey(obj[k], depth + 1)) return true;
    }
    return false;
  }

  function parseAndValidateProject(text, currentFeed) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Project file is empty.' };
    if (text.length > MAX_PROJECT_BYTES) return { ok: false, error: 'Project file exceeds 16 MiB limit.' };
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, error: 'Project file is not valid JSON.' }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'Project file root must be a JSON object.' };
    if (hasForbiddenKey(data, 0)) return { ok: false, error: 'Project file contains forbidden object keys.' };
    if (data.schema !== PROJECT_SCHEMA) return { ok: false, error: 'Unsupported project schema. Expected "' + PROJECT_SCHEMA + '".' };
    if (data.version !== PROJECT_VERSION) return { ok: false, error: 'Unsupported project version ' + String(data.version) + '. Expected ' + PROJECT_VERSION + '.' };
    if (!Array.isArray(data.scenarios) || !data.scenarios.length) return { ok: false, error: 'Project file contains no scenarios.' };
    if (data.scenarios.length > MAX_SCENARIOS) return { ok: false, error: 'Project file exceeds maximum of ' + MAX_SCENARIOS + ' scenarios.' };

    const costCheck = validateCostConfig(data.costConfig || DEFAULT_COST_CONFIG);
    if (!costCheck.ok) return { ok: false, error: 'Invalid costConfig: ' + costCheck.error };

    let deadheadMatrix = null;
    if (data.deadheadMatrix !== undefined && data.deadheadMatrix !== null) {
      const mCheck = validateDeadheadMatrix(data.deadheadMatrix);
      if (!mCheck.ok) return { ok: false, error: 'Invalid deadheadMatrix: ' + mCheck.error };
      deadheadMatrix = mCheck.matrix;
    }

    const seenIds = new Set();
    const seenNames = new Set();
    const scenarios = [];
    for (const raw of data.scenarios) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: 'Invalid scenario entry.' };
      if (typeof raw.id !== 'string' || !raw.id.trim() || raw.id.length > 64) return { ok: false, error: 'Invalid scenario ID.' };
      if (seenIds.has(raw.id)) return { ok: false, error: 'Duplicate scenario ID: ' + raw.id };
      seenIds.add(raw.id);
      const nameCheck = validateScenarioName(raw.name, []);
      if (!nameCheck.ok) return nameCheck;
      if (seenNames.has(nameCheck.name.toLowerCase())) return { ok: false, error: 'Duplicate scenario name: ' + nameCheck.name };
      seenNames.add(nameCheck.name.toLowerCase());
      if (!raw.edit || typeof raw.edit !== 'object' || Array.isArray(raw.edit)) {
        return { ok: false, error: 'Scenario "' + nameCheck.name + '" is missing a valid edit snapshot.' };
      }
      if (raw.edit.trips !== undefined && (typeof raw.edit.trips !== 'object' || raw.edit.trips === null || Array.isArray(raw.edit.trips))) {
        return { ok: false, error: 'Scenario "' + nameCheck.name + '" has malformed trips edits.' };
      }
      if (raw.edit.blocks !== undefined && (typeof raw.edit.blocks !== 'object' || raw.edit.blocks === null || Array.isArray(raw.edit.blocks))) {
        return { ok: false, error: 'Scenario "' + nameCheck.name + '" has malformed block edits.' };
      }
      if (raw.edit.made !== undefined && !Array.isArray(raw.edit.made)) {
        return { ok: false, error: 'Scenario "' + nameCheck.name + '" has malformed made trips.' };
      }
      scenarios.push(makeScenario({
        id: raw.id,
        name: nameCheck.name,
        immutable: Boolean(raw.immutable),
        sourceId: typeof raw.sourceId === 'string' ? raw.sourceId : null,
        createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date().toISOString(),
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date().toISOString(),
        notes: typeof raw.notes === 'string' ? raw.notes : '',
        edit: raw.edit,
      }));
    }

    if (!scenarios.some((s) => s.immutable)) {
      return { ok: false, error: 'Project file must contain at least one frozen immutable baseline scenario.' };
    }

    const warnings = [];
    if (currentFeed && data.feed && data.feed.fingerprint && currentFeed.fingerprint && data.feed.fingerprint !== currentFeed.fingerprint) {
      warnings.push('Loaded GTFS feed fingerprint differs from the project file. Verify line, dates and trip IDs before editing or exporting.');
    }

    const activeId = seenIds.has(data.activeId) ? data.activeId : scenarios[0].id;
    const compA = data.compareIds && seenIds.has(data.compareIds.a) ? data.compareIds.a : scenarios[0].id;
    const compB = data.compareIds && seenIds.has(data.compareIds.b) ? data.compareIds.b : (scenarios.find((s) => s.id !== compA)?.id || null);

    return {
      ok: true,
      warnings,
      project: {
        schema: PROJECT_SCHEMA,
        version: PROJECT_VERSION,
        createdAt: typeof data.createdAt === 'string' ? data.createdAt : new Date().toISOString(),
        updatedAt: typeof data.updatedAt === 'string' ? data.updatedAt : new Date().toISOString(),
        feed: data.feed && typeof data.feed === 'object' ? {
          name: String(data.feed.name || ''),
          fingerprint: String(data.feed.fingerprint || ''),
          range: Array.isArray(data.feed.range) && data.feed.range.length === 2 ? data.feed.range : null,
          routeCount: Number.isInteger(data.feed.routeCount) ? data.feed.routeCount : 0,
        } : { name: '', fingerprint: '', range: null, routeCount: 0 },
        lineId: typeof data.lineId === 'string' ? data.lineId : '',
        day: Number.isInteger(data.day) ? data.day : null,
        costConfig: costCheck.config,
        ...(deadheadMatrix ? { deadheadMatrix } : {}),
        activeId,
        compareIds: { a: compA, b: compB },
        scenarios,
      },
    };
  }

  /* ---------- Formula-safe XLSX builder ---------- */
  function safeXlsxText(value) {
    const cleaned = String(value === null || value === undefined ? '' : value)
      .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
    if (!cleaned) return '';
    const trimmed = cleaned.trimStart();
    if (/^[=+\-@\t\r]/.test(cleaned) || /^[=+\-@\t\r]/.test(trimmed)) {
      return "'" + cleaned;
    }
    return cleaned;
  }

  function escapeXml(str) {
    return String(str)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&apos;');
  }

  function colLetter(n) {
    let s = '';
    for (let x = n + 1; x > 0; ) {
      const m = (x - 1) % 26;
      s = String.fromCharCode(65 + m) + s;
      x = Math.floor((x - 1) / 26);
    }
    return s;
  }

  function cellXml(val, r, c) {
    const ref = colLetter(c) + (r + 1);
    if (typeof val === 'number' && Number.isFinite(val)) {
      return '<c r="' + ref + '" t="n"><v>' + String(val) + '</v></c>';
    }
    const text = safeXlsxText(val);
    return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + escapeXml(text) + '</t></is></c>';
  }

  function buildScenarioWorkbookFiles(comparison, project, meta) {
    const { a, b, deltas, directions } = comparison;
    const cc = a.costConfig || DEFAULT_COST_CONFIG;
    const nameA = meta?.nameA || 'Scenario A';
    const nameB = meta?.nameB || 'Scenario B';
    const dateLabel = meta?.dateLabel || (a.day !== null ? String(a.day) : '');
    const fmtVal = (m) => (m && m.value !== null && Number.isFinite(m.value) ? m.value : 'N/A');
    const fmtDelta = (d) => (d && d.delta !== null && Number.isFinite(d.delta) ? d.delta : 'N/A');
    const fmtPct = (d) => (d && d.pct !== null && Number.isFinite(d.pct) ? d.pct : 'N/A');

    const summaryRows = [
      ['TransitLens Builder - Scenario Comparison'],
      ['Feed', meta?.feedName || project?.feed?.name || ''],
      ['Line', meta?.lineLabel || project?.lineId || ''],
      ['Service date', dateLabel],
      ['Currency', cc.currency],
      ['Distance unit', cc.distanceUnit],
      ['Exported at', meta?.exportedAt || new Date().toISOString()],
      [],
      ['Metric', 'Unit', nameA, nameA + ' Status', nameB, nameB + ' Status', 'Delta (' + nameB + ' - ' + nameA + ')', 'Delta %', 'Delta Status / Reason'],
      ['Scheduled trips', 'trips', fmtVal(a.scheduledTrips), a.scheduledTrips.status, fmtVal(b.scheduledTrips), b.scheduledTrips.status, fmtDelta(deltas.scheduledTrips), fmtPct(deltas.scheduledTrips), deltas.scheduledTrips.reason || deltas.scheduledTrips.status],
      ['Vehicles', 'vehicles', fmtVal(a.vehicles), a.vehicles.status, fmtVal(b.vehicles), b.vehicles.status, fmtDelta(deltas.vehicles), fmtPct(deltas.vehicles), deltas.vehicles.reason || deltas.vehicles.status],
      ['Service distance', cc.distanceUnit, fmtVal(a.serviceKm), a.serviceKm.status, fmtVal(b.serviceKm), b.serviceKm.status, fmtDelta(deltas.serviceKm), fmtPct(deltas.serviceKm), deltas.serviceKm.reason || deltas.serviceKm.status],
      ['Deadhead distance', cc.distanceUnit, fmtVal(a.deadheadKm), a.deadheadKm.status, fmtVal(b.deadheadKm), b.deadheadKm.status, fmtDelta(deltas.deadheadKm), fmtPct(deltas.deadheadKm), deltas.deadheadKm.reason || deltas.deadheadKm.status],
      ['Vehicle hours', 'hours', fmtVal(a.vehicleHours), a.vehicleHours.status, fmtVal(b.vehicleHours), b.vehicleHours.status, fmtDelta(deltas.vehicleHours), fmtPct(deltas.vehicleHours), deltas.vehicleHours.reason || deltas.vehicleHours.status],
      ['Operating cost', cc.currency, fmtVal(a.operatingCost), a.operatingCost.status, fmtVal(b.operatingCost), b.operatingCost.status, fmtDelta(deltas.operatingCost), fmtPct(deltas.operatingCost), deltas.operatingCost.reason || deltas.operatingCost.status],
      [],
      ['Time & Cost Breakdown (no double counting)', 'Unit', nameA, nameA + ' Status', nameB, nameB + ' Status', 'Delta (' + nameB + ' - ' + nameA + ')', 'Delta %', 'Notes'],
      ['Revenue trip hours', 'hours', a.timeBreakdown?.revenueHours ?? 'N/A', a.timeBreakdown?.status || 'unavailable', b.timeBreakdown?.revenueHours ?? 'N/A', b.timeBreakdown?.status || 'unavailable', fmtDelta(deltas.timeBreakdown?.revenueHours), fmtPct(deltas.timeBreakdown?.revenueHours), 'Scheduled trip durations'],
      ['Deadhead hours', 'hours', a.timeBreakdown?.deadheadHours ?? 'N/A', a.timeBreakdown?.status || 'unavailable', b.timeBreakdown?.deadheadHours ?? 'N/A', b.timeBreakdown?.status || 'unavailable', fmtDelta(deltas.timeBreakdown?.deadheadHours), fmtPct(deltas.timeBreakdown?.deadheadHours), 'Non-revenue repositioning'],
      ['Layover hours', 'hours', a.timeBreakdown?.layoverHours ?? 'N/A', a.timeBreakdown?.status || 'unavailable', b.timeBreakdown?.layoverHours ?? 'N/A', b.timeBreakdown?.status || 'unavailable', fmtDelta(deltas.timeBreakdown?.layoverHours), fmtPct(deltas.timeBreakdown?.layoverHours), 'Idle wait between trips'],
      ['Paid vehicle hours (total)', 'hours', a.timeBreakdown?.paidVehicleHours ?? 'N/A', a.timeBreakdown?.status || 'unavailable', b.timeBreakdown?.paidVehicleHours ?? 'N/A', b.timeBreakdown?.status || 'unavailable', fmtDelta(deltas.timeBreakdown?.paidVehicleHours), fmtPct(deltas.timeBreakdown?.paidVehicleHours), 'Block span = revenue + deadhead + layover'],
      ['Service km cost', cc.currency, a.operatingCost?.breakdown?.serviceCost ?? 'N/A', a.operatingCost.status, b.operatingCost?.breakdown?.serviceCost ?? 'N/A', b.operatingCost.status, fmtDelta(deltas.costBreakdown?.serviceCost), fmtPct(deltas.costBreakdown?.serviceCost), 'serviceKm * costPerServiceKm'],
      ['Deadhead km cost', cc.currency, a.operatingCost?.breakdown?.deadheadCost ?? 'N/A', a.operatingCost.status, b.operatingCost?.breakdown?.deadheadCost ?? 'N/A', b.operatingCost.status, fmtDelta(deltas.costBreakdown?.deadheadCost), fmtPct(deltas.costBreakdown?.deadheadCost), 'deadheadKm * costPerDeadheadKm'],
      ['Paid vehicle time cost', cc.currency, a.operatingCost?.breakdown?.paidVehicleHoursCost ?? 'N/A', a.operatingCost.status, b.operatingCost?.breakdown?.paidVehicleHoursCost ?? 'N/A', b.operatingCost.status, fmtDelta(deltas.costBreakdown?.paidVehicleHoursCost), fmtPct(deltas.costBreakdown?.paidVehicleHoursCost), 'paidVehicleHours * costPerVehicleHour'],
      ['Fixed vehicle/day cost', cc.currency, a.operatingCost?.breakdown?.vehicleFixedCost ?? 'N/A', a.operatingCost.status, b.operatingCost?.breakdown?.vehicleFixedCost ?? 'N/A', b.operatingCost.status, fmtDelta(deltas.costBreakdown?.vehicleFixedCost), fmtPct(deltas.costBreakdown?.vehicleFixedCost), 'vehicles * costPerVehicleDay'],
    ];

    const dirRows = [
      ['Direction', nameA + ' Trips', nameA + ' Headway', nameA + ' Avg (min)', nameB + ' Trips', nameB + ' Headway', nameB + ' Avg (min)', 'Trip Delta', 'Avg Headway Delta (sec)'],
      ...directions.map((d) => [
        d.label,
        d.a ? d.a.tripCount : 0,
        d.a ? d.a.headwayLabel : 'No service',
        d.a && d.a.headwayAvgSec !== null ? round1(d.a.headwayAvgSec / 60) : 'N/A',
        d.b ? d.b.tripCount : 0,
        d.b ? d.b.headwayLabel : 'No service',
        d.b && d.b.headwayAvgSec !== null ? round1(d.b.headwayAvgSec / 60) : 'N/A',
        d.tripDelta !== null ? d.tripDelta : 'N/A',
        d.headwayAvgDeltaSec !== null ? d.headwayAvgDeltaSec : 'N/A',
      ]),
    ];

    const assumptionRows = [
      ['Parameter', 'Value', 'Unit / Notes'],
      ['Currency', cc.currency, 'ISO code'],
      ['Cost per service km', cc.costPerServiceKm, cc.currency + ' / ' + cc.distanceUnit],
      ['Cost per deadhead km', cc.costPerDeadheadKm, cc.currency + ' / ' + cc.distanceUnit],
      ['Cost per vehicle hour', cc.costPerVehicleHour, cc.currency + ' / hour'],
      ['Cost per vehicle day', cc.costPerVehicleDay, cc.currency + ' / vehicle'],
      ['Deadhead speed', cc.deadheadSpeedKmh, 'km/h (used only when deadhead distance is not explicitly provided)'],
      ['Formula', 'serviceKm * costPerServiceKm + deadheadKm * costPerDeadheadKm + vehicleHours * costPerVehicleHour + vehicles * costPerVehicleDay', 'Incomplete/unknown/infeasible/stale inputs yield N/A rather than partial totals'],
      ['Baseline distance source', a.serviceKm.source, a.serviceKm.status],
      ['Variant distance source', b.serviceKm.source, b.serviceKm.status],
      ['shape_dist_traveled unit', cc.shapeDistUnit || 'unknown', 'Explicit unit required before using shape_dist_traveled'],
      ['Baseline coverage', a.serviceKm.coverage ? (a.serviceKm.coverage.shapeDistTrips + ' shape_dist, ' + a.serviceKm.coverage.shapeGeometryTrips + ' shape_geom, ' + a.serviceKm.coverage.estimateTrips + ' estimate, ' + a.serviceKm.coverage.missingTrips + ' missing') : 'N/A', (a.serviceKm.coverage?.pctExact ?? 0) + '% non-estimate'],
      ['Deadhead matrix', a.deadheadMatrix ? (a.deadheadMatrix.filename + ' (' + a.deadheadMatrix.rowCount + ' directed rows)') : 'None loaded', a.deadheadMatrix ? a.deadheadMatrix.source : ''],
      ['Notes', cc.assumptionsNote, ''],
    ];

    const scenarioRows = [
      ['ID', 'Name', 'Immutable', 'Source ID', 'Trips Edited', 'Blocks Edited', 'New Trips', 'Updated At', 'Notes'],
      ...(project?.scenarios || []).map((s) => [
        s.id,
        s.name,
        s.immutable ? 'Yes' : 'No',
        s.sourceId || '',
        Object.keys(s.edit?.trips || {}).length,
        Object.keys(s.edit?.blocks || {}).length,
        (s.edit?.made || []).length,
        s.updatedAt || '',
        s.notes || '',
      ]),
    ];

    const sheets = [
      ['Summary', summaryRows],
      ['Directions', dirRows],
      ['Assumptions', assumptionRows],
      ['Scenarios', scenarioRows],
    ];

    const ns = 'http://schemas.openxmlformats.org/';
    const sheetNS = ns + 'spreadsheetml/2006/main';
    const rel = ns + 'officeDocument/2006/relationships';
    const prs = ns + 'package/2006/relationships';
    const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.';
    const files = {};
    let ct = '', sh = '', links = '';
    sheets.forEach(([name, rows], idx) => {
      const i = idx + 1;
      const path = 'worksheets/sheet' + i + '.xml';
      sh += '<sheet name="' + escapeXml(name) + '" sheetId="' + i + '" r:id="rId' + i + '"/>';
      links += '<Relationship Id="rId' + i + '" Type="' + rel + '/worksheet" Target="' + path + '"/>';
      ct += '<Override PartName="/xl/' + path + '" ContentType="' + mime + 'worksheet+xml"/>';
      files['xl/' + path] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        + '<worksheet xmlns="' + sheetNS + '"><sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" state="frozen"/></sheetView></sheetViews>'
        + '<sheetFormatPr defaultColWidth="20" defaultRowHeight="16"/><sheetData>'
        + rows.map((row, r) => '<row r="' + (r + 1) + '">' + row.map((v, c) => cellXml(v, r, c)).join('') + '</row>').join('')
        + '</sheetData></worksheet>';
    });
    files['[Content_Types].xml'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Types xmlns="' + ns + 'package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/xl/workbook.xml" ContentType="' + mime + 'sheet.main+xml"/>' + ct + '</Types>';
    files['_rels/.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="' + prs + '"><Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="xl/workbook.xml"/></Relationships>';
    files['xl/workbook.xml'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<workbook xmlns="' + sheetNS + '" xmlns:r="' + rel + '"><sheets>' + sh + '</sheets></workbook>';
    files['xl/_rels/workbook.xml.rels'] = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
      + '<Relationships xmlns="' + prs + '">' + links + '</Relationships>';
    return { files, sheets };
  }

  /* ---------- Printable PDF report HTML ---------- */
  function escapeHtml(s) {
    return String(s === null || s === undefined ? '' : s)
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;')
      .replaceAll('"', '&quot;')
      .replaceAll("'", '&#39;');
  }

  function buildPrintableReportHtml(comparison, project, meta) {
    const { a, b, deltas, directions } = comparison;
    const cc = a.costConfig || DEFAULT_COST_CONFIG;
    const nameA = meta?.nameA || 'Scenario A';
    const nameB = meta?.nameB || 'Scenario B';
    const lineLabel = meta?.lineLabel || project?.lineId || '';
    const dateLabel = meta?.dateLabel || String(a.day ?? '');
    const fmt = (m, suffix) => (m && m.value !== null ? escapeHtml(m.value + (suffix ? ' ' + suffix : '')) : '—');
    const fmtD = (d, suffix) => (d && d.delta !== null ? escapeHtml((d.delta > 0 ? '+' : '') + d.delta + (suffix ? ' ' + suffix : '') + (d.pct !== null ? ' (' + (d.pct > 0 ? '+' : '') + d.pct + '%)' : '')) : '—');
    const badge = (st) => '<span class="badge badge-' + escapeHtml(st) + '">' + escapeHtml(st) + '</span>';

    const metricRows = [
      ['Scheduled trips', '', a.scheduledTrips, b.scheduledTrips, deltas.scheduledTrips],
      ['Vehicles', '', a.vehicles, b.vehicles, deltas.vehicles],
      ['Service distance', cc.distanceUnit, a.serviceKm, b.serviceKm, deltas.serviceKm],
      ['Deadhead distance', cc.distanceUnit, a.deadheadKm, b.deadheadKm, deltas.deadheadKm],
      ['Vehicle hours', 'h', a.vehicleHours, b.vehicleHours, deltas.vehicleHours],
      ['Operating cost', cc.currency, a.operatingCost, b.operatingCost, deltas.operatingCost],
    ].map(([label, unit, ma, mb, dl]) =>
      '<tr><th>' + escapeHtml(label) + '</th>'
      + '<td>' + fmt(ma, unit) + ' ' + badge(ma.status) + '</td>'
      + '<td>' + fmt(mb, unit) + ' ' + badge(mb.status) + '</td>'
      + '<td>' + fmtD(dl, unit) + (dl.reason ? '<div class="note">' + escapeHtml(dl.reason) + '</div>' : '') + '</td></tr>'
    ).join('');

    const dirRows = directions.map((d) =>
      '<tr><th>' + escapeHtml(d.label) + '</th>'
      + '<td>' + (d.a ? d.a.tripCount : 0) + ' · ' + escapeHtml(d.a ? d.a.headwayLabel : 'No service') + '</td>'
      + '<td>' + (d.b ? d.b.tripCount : 0) + ' · ' + escapeHtml(d.b ? d.b.headwayLabel : 'No service') + '</td>'
      + '<td>' + (d.tripDelta !== null ? (d.tripDelta > 0 ? '+' : '') + d.tripDelta + ' trips' : '—') + '</td></tr>'
    ).join('');

    return '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Scenario Report - ' + escapeHtml(lineLabel) + '</title>'
      + '<style>body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#111827;margin:24px;line-height:1.45}'
      + 'h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:20px 0 8px;border-bottom:1px solid #d1d5db;padding-bottom:4px}'
      + '.meta{color:#4b5563;font-size:13px;margin-bottom:16px}table{width:100%;border-collapse:collapse;font-size:13px;margin:8px 0}'
      + 'th,td{border:1px solid #d1d5db;padding:6px 8px;text-align:left;vertical-align:top}thead th{background:#f3f4f6}'
      + '.badge{display:inline-block;padding:1px 6px;border-radius:999px;font-size:11px;border:1px solid #9ca3af;margin-left:4px}'
      + '.badge-exact{background:#dcfce7;border-color:#16a34a}.badge-estimate{background:#fef9c3;border-color:#ca8a04}'
      + '.badge-incomplete,.badge-unknown,.badge-infeasible,.badge-stale{background:#fee2e2;border-color:#dc2626}'
      + '.note{font-size:11px;color:#6b7280;margin-top:2px}@media print{body{margin:12mm}}</style></head><body>'
      + '<h1>TransitLens Builder · Scenario Comparison Report</h1>'
      + '<p class="meta">Line: <strong>' + escapeHtml(lineLabel) + '</strong> · Date: <strong>' + escapeHtml(dateLabel) + '</strong> · '
      + escapeHtml(nameA) + ' vs ' + escapeHtml(nameB) + ' · Feed: ' + escapeHtml(meta?.feedName || project?.feed?.name || '') + '</p>'
      + '<h2>Summary &amp; Deltas</h2><table><thead><tr><th>Metric</th><th>' + escapeHtml(nameA) + '</th><th>' + escapeHtml(nameB) + '</th><th>Delta (' + escapeHtml(nameB) + ' − ' + escapeHtml(nameA) + ')</th></tr></thead><tbody>'
      + metricRows + '</tbody></table>'
      + '<h2>Directional Headways &amp; Trips</h2><table><thead><tr><th>Direction</th><th>' + escapeHtml(nameA) + '</th><th>' + escapeHtml(nameB) + '</th><th>Trip Delta</th></tr></thead><tbody>'
      + dirRows + '</tbody></table>'
      + '<h2>Operating Cost Assumptions</h2><table><tbody>'
      + '<tr><th>Currency &amp; Unit</th><td>' + escapeHtml(cc.currency + ' / ' + cc.distanceUnit) + '</td></tr>'
      + '<tr><th>Service km rate</th><td>' + escapeHtml(cc.costPerServiceKm + ' ' + cc.currency + '/' + cc.distanceUnit) + '</td></tr>'
      + '<tr><th>Deadhead km rate</th><td>' + escapeHtml(cc.costPerDeadheadKm + ' ' + cc.currency + '/' + cc.distanceUnit) + '</td></tr>'
      + '<tr><th>Vehicle hour rate</th><td>' + escapeHtml(cc.costPerVehicleHour + ' ' + cc.currency + '/h') + '</td></tr>'
      + '<tr><th>Vehicle day rate</th><td>' + escapeHtml(cc.costPerVehicleDay + ' ' + cc.currency + '/vehicle') + '</td></tr>'
      + '<tr><th>Deadhead speed</th><td>' + escapeHtml(cc.deadheadSpeedKmh + ' km/h') + '</td></tr>'
      + '<tr><th>Distance source</th><td>' + escapeHtml(nameA + ': ' + a.serviceKm.source + ' · ' + nameB + ': ' + b.serviceKm.source) + '</td></tr>'
      + '<tr><th>shape_dist_traveled unit</th><td>' + escapeHtml(cc.shapeDistUnit || 'unknown') + '</td></tr>'
      + '<tr><th>Deadhead matrix</th><td>' + escapeHtml(a.deadheadMatrix ? (a.deadheadMatrix.filename + ' · ' + a.deadheadMatrix.rowCount + ' directed rows · ' + a.deadheadMatrix.source) : 'None loaded') + '</td></tr>'
      + '<tr><th>Formula</th><td>serviceKm × costPerServiceKm + deadheadKm × costPerDeadheadKm + paidVehicleHours × costPerVehicleHour + vehicles × costPerVehicleDay (paidVehicleHours = revenue + deadhead + layover, no double counting)</td></tr>'
      + '</tbody></table>'
      + '<p class="note">' + escapeHtml(cc.assumptionsNote) + ' Incomplete distances, unknown transfers, infeasible plans and stale assignments are never reported as exact totals.</p>'
      + '</body></html>';
  }

  return {
    PROJECT_SCHEMA,
    PROJECT_VERSION,
    DEFAULT_COST_CONFIG,
    ALLOWED_CURRENCIES,
    ALLOWED_SHAPE_DIST_UNITS,
    roundCents,
    cloneEdit,
    validateScenarioName,
    validateCostConfig,
    createProject,
    getScenario,
    cloneScenario,
    freezeNewBaseline,
    renameScenario,
    deleteScenario,
    updateScenarioEdit,
    switchScenario,
    convertDistanceToKm,
    matrixKey,
    validateDeadheadMatrix,
    parseDeadheadMatrixCsv,
    parseDeadheadMatrixJson,
    mergeMatrixIntoBlkCfg,
    haversineKm,
    polylineKm,
    shapeDistSpanKm,
    tripDistanceKm,
    computeScenarioMetrics,
    compareMetrics,
    serializeProject,
    parseAndValidateProject,
    safeXlsxText,
    buildScenarioWorkbookFiles,
    buildPrintableReportHtml,
    formatDuration,
  };
}));
