/* ScenariosRouting: explicit opt-in directed road routing for missing deadhead pairs (MIC-477 / P14.2).
   Offline by default. Sends ONLY public stop coordinates (lon, lat) to the single allowlisted OSRM origin
   after an explicit user action. Max 1 req/sec, hard batch cap, in-memory cache, cancellation and stale-state safe. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./scenarios-core.js'));
  } else {
    root.ScenariosRouting = factory(root.ScenariosCore);
  }
}(typeof self !== 'undefined' ? self : this, function (SC) {
  'use strict';

  const OSRM_ORIGIN = 'https://router.project-osrm.org';
  const OSRM_PATH = '/route/v1/driving/';
  const MAX_BATCH = 20;
  const MIN_INTERVAL_MS = 1100; // max 1 req/sec per FOSSGIS/OSRM public usage guidance
  const TIMEOUT_MS = 15000;
  const FIX_MAP_URL = 'https://www.openstreetmap.org/fixthemap';
  const ATTRIBUTION = 'Map data © OpenStreetMap contributors · OSRM public demo (driving profile, routed estimate — not GPS actual)';

  const sessionCache = new Map();

  function toCoord(v) {
    if (v === null || v === undefined || v === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function coordKey(fromLat, fromLon, toLat, toLon) {
    return [fromLon, fromLat, toLon, toLat].map((n) => n.toFixed(6)).join(',');
  }

  function buildUrl(fromLon, fromLat, toLon, toLat) {
    return OSRM_ORIGIN + OSRM_PATH + fromLon.toFixed(6) + ',' + fromLat.toFixed(6) + ';' + toLon.toFixed(6) + ',' + toLat.toFixed(6) + '?overview=false';
  }

  function collectMissingDirectedPairs({ metricsList, stops, deadheadMatrix, blkCfg }) {
    const byId = new Map();
    for (const s of stops || []) if (s && s.id) byId.set(s.id, s);
    const existingMatrix = (deadheadMatrix && deadheadMatrix.entries) || {};
    const existingManual = (blkCfg && blkCfg.deadheads) || {};
    const seen = new Set();
    const routable = [];
    const skippedMissingCoords = [];

    for (const m of metricsList || []) {
      const pairs = (m && Array.isArray(m.unknownPairs)) ? m.unknownPairs : [];
      for (const pair of pairs) {
        const fromStopId = String(pair.fromStopId || '').trim();
        const toStopId = String(pair.toStopId || '').trim();
        if (!fromStopId || !toStopId || fromStopId === toStopId) continue;
        const key = SC.matrixKey(fromStopId, toStopId);
        if (seen.has(key)) continue;
        seen.add(key);
        // Never overwrite manual or already-imported matrix entries!
        if (Object.prototype.hasOwnProperty.call(existingMatrix, key)) continue;
        if (Object.prototype.hasOwnProperty.call(existingManual, key)) continue;
        const sFrom = byId.get(fromStopId);
        const sTo = byId.get(toStopId);
        const fromLat = sFrom ? toCoord(sFrom.lat) : NaN;
        const fromLon = sFrom ? toCoord(sFrom.lon) : NaN;
        const toLat = sTo ? toCoord(sTo.lat) : NaN;
        const toLon = sTo ? toCoord(sTo.lon) : NaN;
        if (!Number.isFinite(fromLat) || !Number.isFinite(fromLon) || !Number.isFinite(toLat) || !Number.isFinite(toLon)
          || fromLat < -90 || fromLat > 90 || toLat < -90 || toLat > 90
          || fromLon < -180 || fromLon > 180 || toLon < -180 || toLon > 180) {
          skippedMissingCoords.push({ fromStopId, toStopId, reason: 'Missing or out-of-range stop coordinates' });
          continue;
        }
        routable.push({
          fromStopId,
          toStopId,
          fromName: sFrom ? sFrom.name : fromStopId,
          toName: sTo ? sTo.name : toStopId,
          fromLat,
          fromLon,
          toLat,
          toLon,
        });
      }
    }
    return {
      routable,
      capped: routable.slice(0, MAX_BATCH),
      overflowCount: Math.max(0, routable.length - MAX_BATCH),
      skippedMissingCoords,
    };
  }

  function sleep(ms, signal) {
    if (ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      const id = setTimeout(() => { cleanup(); resolve(); }, ms);
      const onAbort = () => { clearTimeout(id); cleanup(); resolve(); };
      const cleanup = () => { if (signal) signal.removeEventListener('abort', onAbort); };
      if (signal) {
        if (signal.aborted) { clearTimeout(id); cleanup(); resolve(); return; }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });
  }

  async function routeMissingPairs({ pairs, fetchImpl, signal, onProgress, cache, minIntervalMs, nowDate }) {
    const doFetch = fetchImpl || (typeof globalThis !== 'undefined' && globalThis.fetch ? globalThis.fetch.bind(globalThis) : null);
    if (!doFetch) throw new Error('Browser fetch API is unavailable.');
    const targetCache = cache || sessionCache;
    const spacing = Number.isFinite(minIntervalMs) ? minIntervalMs : MIN_INTERVAL_MS;
    const dateTag = nowDate || new Date().toISOString().slice(0, 10);
    const sourceTag = 'osrm_public_driving_' + dateTag;
    const batch = (pairs || []).slice(0, MAX_BATCH);
    const succeeded = [];
    const failed = [];
    let cancelled = false;
    let lastNetAt = 0;

    for (let i = 0; i < batch.length; i++) {
      if (signal && signal.aborted) { cancelled = true; break; }
      const p = batch[i];
      const ck = coordKey(p.fromLat, p.fromLon, p.toLat, p.toLon);
      if (onProgress) onProgress({ index: i + 1, total: batch.length, pair: p, cached: targetCache.has(ck) });

      let distKm = null;
      let durSec = null;
      let cached = false;

      if (targetCache.has(ck)) {
        const hit = targetCache.get(ck);
        distKm = hit.distanceKm;
        durSec = hit.durationSec;
        cached = true;
      } else {
        const wait = lastNetAt ? Math.max(0, spacing - (Date.now() - lastNetAt)) : 0;
        if (wait > 0) await sleep(wait, signal);
        if (signal && signal.aborted) { cancelled = true; break; }

        const url = buildUrl(p.fromLon, p.fromLat, p.toLon, p.toLat);
        const timerCtrl = new AbortController();
        const timeoutId = setTimeout(() => timerCtrl.abort(), TIMEOUT_MS);
        const onOuterAbort = () => timerCtrl.abort();
        if (signal) signal.addEventListener('abort', onOuterAbort, { once: true });
        try {
          lastNetAt = Date.now();
          const resp = await doFetch(url, { method: 'GET', signal: timerCtrl.signal, mode: 'cors', credentials: 'omit' });
          if (!resp.ok) throw new Error('HTTP ' + resp.status);
          const data = await resp.json();
          if (!data || data.code !== 'Ok' || !Array.isArray(data.routes) || !data.routes.length) {
            throw new Error((data && data.message) || 'No road route returned');
          }
          const r0 = data.routes[0];
          const dMeters = r0 && r0.distance;
          const dSeconds = r0 && r0.duration;
          if (typeof dMeters !== 'number' || !Number.isFinite(dMeters) || dMeters < 0
            || typeof dSeconds !== 'number' || !Number.isFinite(dSeconds) || dSeconds < 0) {
            throw new Error('Invalid distance or duration returned');
          }
          // Preserve full raw km precision (no premature round2!)
          distKm = dMeters / 1000;
          durSec = Math.round(dSeconds);
          targetCache.set(ck, { distanceKm: distKm, durationSec: durSec });
        } catch (err) {
          if (signal && signal.aborted) { cancelled = true; break; }
          failed.push({
            fromStopId: p.fromStopId,
            toStopId: p.toStopId,
            error: err && err.message ? err.message : String(err),
          });
          continue;
        } finally {
          clearTimeout(timeoutId);
          if (signal) signal.removeEventListener('abort', onOuterAbort);
        }
      }

      succeeded.push({
        from_stop_id: p.fromStopId,
        to_stop_id: p.toStopId,
        distance_km: distKm,
        duration_sec: durSec,
        source: sourceTag,
        notes: 'Auto-routed via ' + OSRM_ORIGIN + ' (driving profile; routed estimate, not GPS actual). ' + (cached ? '[session cache]' : '[live]'),
        cached,
      });
    }

    return { succeeded, failed, cancelled, total: batch.length, source: sourceTag };
  }

  function mergeRoutedRowsIntoMatrix(existingMatrix, routedRows, sourceTag) {
    const rows = [];
    const seen = new Set();
    if (existingMatrix && existingMatrix.entries) {
      for (const [k, rec] of Object.entries(existingMatrix.entries)) {
        seen.add(k);
        rows.push({
          from_stop_id: rec.fromStopId,
          to_stop_id: rec.toStopId,
          distance_km: rec.distanceKm,
          duration_sec: rec.durationSec,
          source: rec.source,
          notes: rec.notes || '',
        });
      }
    }
    for (const r of routedRows || []) {
      const k = SC.matrixKey(r.from_stop_id, r.to_stop_id);
      if (seen.has(k)) continue; // never overwrite manual/imported override!
      seen.add(k);
      rows.push(r);
    }
    if (!rows.length) return { ok: false, error: 'No deadhead rows to merge.' };
    return SC.validateDeadheadMatrix({
      filename: (existingMatrix && existingMatrix.filename) || 'auto-routed-osrm.matrix',
      source: sourceTag || 'osrm_public_driving',
      rows,
    });
  }

  return {
    OSRM_ORIGIN,
    OSRM_PATH,
    MAX_BATCH,
    MIN_INTERVAL_MS,
    FIX_MAP_URL,
    ATTRIBUTION,
    collectMissingDirectedPairs,
    buildUrl,
    routeMissingPairs,
    mergeRoutedRowsIntoMatrix,
    clearCache: () => sessionCache.clear(),
  };
}));
