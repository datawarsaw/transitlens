/* TransfersCore: P15.3.0 stop clustering, P15.3.1 movement classification & semantics,
   and P15.3.2 Transfer Review Center state, scoped rules, impact simulation and matrix round-trip.
   No DOM, no network, no browser storage. Preserves exact GTFS IDs (including leading zeros).

   Invariants:
   - Never hardcodes stop IDs or names.
   - Never infers zero duration for different stops.
   - Never auto-approves any cluster or transfer duration.
   - Keeps directed pairs distinct (A -> B !== B -> A).
   - Keeps vehicle vs driver semantics distinct (actor: 'vehicle' | 'driver').
   - Protects manual overrides from bulk rules, matrix imports and auto-routing.
   - Isolates state by feedFingerprint so switching feeds never leaks overrides or rules. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(
      require('../blocks/blocks-core.js'),
      require('../duties/duties-core.js')
    );
  } else {
    root.TransfersCore = factory(root.BlocksCore, root.DutiesCore);
  }
}(typeof self !== 'undefined' ? self : this, function (BC, DC) {
  'use strict';

  const RULES_SCHEMA = 'transitlens-transfer-rules';
  const RULES_VERSION = 1;
  const MAX_RULES = 5000;
  const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  const MAX_DURATION_SEC = 12 * 3600;
  const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

  const MOVEMENT_TYPES = Object.freeze({
    terminal_turnaround: Object.freeze({
      id: 'terminal_turnaround',
      label: 'Terminal turnaround',
      defaultActor: 'vehicle',
      roadRoutingAllowed: false,
      description: 'Short vehicle turnaround between opposing platforms or tracks at the same terminal cluster.',
    }),
    platform_movement: Object.freeze({
      id: 'platform_movement',
      label: 'Platform movement',
      defaultActor: 'vehicle',
      roadRoutingAllowed: false,
      description: 'Short movement between distinct platforms sharing a station, parent_station or base stop name.',
    }),
    road_deadhead: Object.freeze({
      id: 'road_deadhead',
      label: 'Road deadhead',
      defaultActor: 'vehicle',
      roadRoutingAllowed: true,
      description: 'Empty road vehicle run between separate stops/clusters. Eligible for opt-in P14.2 OSRM road routing.',
    }),
    driver_walk: Object.freeze({
      id: 'driver_walk',
      label: 'Driver walk / relief',
      defaultActor: 'driver',
      roadRoutingAllowed: false,
      description: 'Driver movement between different vehicles/blocks. Kept strictly separate from vehicle deadhead.',
    }),
    depot_rule: Object.freeze({
      id: 'depot_rule',
      label: 'Depot rule',
      defaultActor: 'vehicle',
      roadRoutingAllowed: false,
      description: 'Operator-scoped pull-out, pull-in or depot layover rule. Requires explicit operator duration.',
    }),
    unknown_movement: Object.freeze({
      id: 'unknown_movement',
      label: 'Unknown movement',
      defaultActor: 'vehicle',
      roadRoutingAllowed: false,
      description: 'Insufficient metadata or missing coordinates to classify safely. Requires operator input.',
    }),
  });

  /* ---------- small pure utilities ---------- */
  const compareId = (a, b) => String(a).localeCompare(String(b), 'fi', { numeric: true }) || (a < b ? -1 : a > b ? 1 : 0);
  const pairKey = (fromStopId, toStopId) => String(fromStopId) + '\n' + String(toStopId);
  const scopedPairKey = (fromStopId, toStopId, actor = 'vehicle') => String(actor || 'vehicle') + '\n' + String(fromStopId) + '\n' + String(toStopId);
  const parsePairKey = (key) => {
    const i = key.indexOf('\n');
    return i >= 0 ? [key.slice(0, i), key.slice(i + 1)] : [key, ''];
  };
  const validStopId = (id) => typeof id === 'string' && id.trim().length > 0 && !/[\x00-\x1f\x7f]/.test(id) && !FORBIDDEN_KEYS.has(id);

  function toNum(v) {
    if (v === null || v === undefined || String(v).trim() === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  }

  function haversineM(a, b) {
    if (!a || !b) return null;
    const lat1 = toNum(a.lat), lon1 = toNum(a.lon), lat2 = toNum(b.lat), lon2 = toNum(b.lon);
    if (!Number.isFinite(lat1) || !Number.isFinite(lon1) || !Number.isFinite(lat2) || !Number.isFinite(lon2)) return null;
    if (Math.abs(lat1) > 90 || Math.abs(lat2) > 90 || Math.abs(lon1) > 180 || Math.abs(lon2) > 180) return null;
    const R = 6371008.8;
    const r = Math.PI / 180;
    const dLat = (lat2 - lat1) * r;
    const dLon = (lon2 - lon1) * r;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1 * r) * Math.cos(lat2 * r) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function hasForbiddenKey(val, depth = 0) {
    if (depth > 20 || !val || typeof val !== 'object') return false;
    if (Array.isArray(val)) return val.some((x) => hasForbiddenKey(x, depth + 1));
    for (const k of Object.keys(val)) {
      if (FORBIDDEN_KEYS.has(k)) return true;
      if (hasForbiddenKey(val[k], depth + 1)) return true;
    }
    return false;
  }

  /* ---------- GTFS mode helpers ---------- */
  function modeOfRouteType(rt) {
    const s = String(rt ?? '').trim();
    if (!s) return 'unknown';
    if (s === '0' || /^9\d\d$/.test(s)) return 'tram';
    if (s === '1' || /^40[0-5]$/.test(s)) return 'metro';
    if (s === '2' || /^1\d\d$/.test(s)) return 'rail';
    if (s === '3' || /^7\d\d$/.test(s)) return 'bus';
    if (s === '4' || s === '1000' || s === '1200') return 'ferry';
    if (s === '5' || s === '6' || s === '7') return 'cable_funicular';
    if (s === '11' || s === '800') return 'trolleybus';
    if (/^2\d\d$/.test(s)) return 'coach';
    return 'other';
  }

  function isRoadVehicleMode(mode) {
    return mode === 'bus' || mode === 'coach' || mode === 'trolleybus';
  }

  function isRailOrFixedMode(mode) {
    return mode === 'tram' || mode === 'metro' || mode === 'rail' || mode === 'ferry' || mode === 'cable_funicular';
  }

  /* ---------- stop name & platform parsing ---------- */
  // Unicode NFC, lowercase, strips footnote marks while keeping Finnish letters (ä, ö, å).
  function normalizeName(raw) {
    return String(raw || '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/[*¹²³†‡#+]+(?=\s|$)/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  const PLAT_SUFFIX_RE = /(?:,?\s+(?:laituri|lait\.|platform|plat\.|pysäkki|stand|st\.|bay))?\s+([a-zåäö]|\d{1,3}[a-zåäö]?)$/iu;
  function parseStopLabel(stop) {
    const full = normalizeName(stop && stop.name);
    const explicitPlat = normalizeName(stop && stop.platform).toUpperCase();
    let base = full;
    let suffixPlat = '';
    const m = PLAT_SUFFIX_RE.exec(full);
    if (m && m.index >= 2) {
      const candidateBase = full.slice(0, m.index).replace(/,+$/, '').trim();
      const candidatePlat = m[1].toUpperCase();
      // Only treat trailing single token as platform if it isn't a common non-platform word.
      if (candidateBase.length >= 2) {
        base = candidateBase;
        suffixPlat = candidatePlat;
      }
    }
    const platformLabel = explicitPlat || suffixPlat || '';
    const commaBase = base.includes(',') ? base.split(',').pop().trim() : '';
    return { full, base, commaBase, platformLabel };
  }

  /* ---------- enrich stops with mode & direction usage from loaded trips ---------- */
  function buildStopUsage(stops, trips, routes) {
    const usage = new Map();
    const ensure = (sid) => {
      if (!usage.has(sid)) usage.set(sid, { modes: new Set(), dirs: new Set(), routes: new Set(), asStart: 0, asEnd: 0 });
      return usage.get(sid);
    };
    for (const t of trips || []) {
      if (!t || !Array.isArray(t.stops) || !t.stops.length) continue;
      const route = routes && routes[t.route];
      const mode = modeOfRouteType(route && route.type);
      const rId = route && route.id ? String(route.id) : '';
      const dir = String(t.direction ?? '').trim();
      const firstIdx = t.stops[0];
      const lastIdx = t.stops[t.stops.length - 1];
      const sFirst = stops && stops[firstIdx];
      const sLast = stops && stops[lastIdx];
      if (sFirst && sFirst.id) {
        const u = ensure(sFirst.id);
        if (mode !== 'unknown') u.modes.add(mode);
        if (dir !== '') u.dirs.add(dir);
        if (rId) u.routes.add(rId);
        u.asStart++;
      }
      if (sLast && sLast.id) {
        const u = ensure(sLast.id);
        if (mode !== 'unknown') u.modes.add(mode);
        if (dir !== '') u.dirs.add(dir);
        if (rId) u.routes.add(rId);
        u.asEnd++;
      }
    }
    return usage;
  }

  function modesText(setOrArr) {
    const arr = [...(setOrArr || [])].sort();
    return arr.length ? arr.join(', ') : 'unknown';
  }

  function modeOverlap(setA, setB) {
    if (!setA || !setB || !setA.size || !setB.size) return 'unknown';
    const shared = [...setA].filter((m) => setB.has(m));
    if (shared.length === setA.size && shared.length === setB.size) return 'same';
    if (shared.length > 0) return 'partial';
    return 'mixed';
  }

  /* ---------- P15.3.0: Stop clustering suggestions ---------- */
  function scoreStopPair(a, b, la, lb, ua, ub, maxDistanceM) {
    const dist = haversineM(a, b);
    const sameParent = Boolean(a.parent && b.parent && a.parent === b.parent);
    if (!sameParent) {
      if (dist === null || dist > maxDistanceM) return null;
    }

    let score = 0;
    const reasons = [];
    const ambiguities = [];

    if (sameParent) {
      score += 0.55;
      reasons.push('same parent_station "' + a.parent + '"');
    } else if (a.parent || b.parent) {
      ambiguities.push('different/missing parent_station (' + (a.parent || 'none') + ' vs ' + (b.parent || 'none') + ')');
    } else {
      ambiguities.push('no parent_station in GTFS');
    }

    if (dist !== null) {
      const dm = Math.round(dist * 10) / 10;
      if (dist <= 30) { score += 0.35; reasons.push(dm + ' m apart (very close)'); }
      else if (dist <= 80) { score += 0.25; reasons.push(dm + ' m apart (close)'); }
      else if (dist <= 150) { score += 0.15; reasons.push(dm + ' m apart (nearby)'); }
      else if (dist <= 250) { score += 0.05; reasons.push(dm + ' m apart (walkable range)'); ambiguityPush(ambiguities, 'larger spacing (' + dm + ' m)'); }
      else { ambiguities.push('far apart (' + dm + ' m, linked via parent_station)'); }
    } else {
      ambiguities.push('missing stop coordinates');
    }

    const sameFullName = Boolean(la.full && lb.full && la.full === lb.full);
    const sameBase = Boolean(la.base && lb.base && la.base === lb.base);
    const sameComma = Boolean(!sameBase && la.commaBase && lb.commaBase && la.commaBase === lb.commaBase);
    if (sameFullName) {
      score += 0.30;
      reasons.push('exact same stop name "' + a.name + '"');
    } else if (sameBase) {
      score += 0.25;
      reasons.push('same base name "' + la.base + '"');
    } else if (sameComma) {
      score += 0.12;
      reasons.push('shared name part "' + la.commaBase + '"');
      ambiguities.push('stop names differ outside shared part');
    } else {
      ambiguities.push('different stop names ("' + a.name + '" vs "' + b.name + '")');
    }

    if (la.platformLabel && lb.platformLabel) {
      if (la.platformLabel !== lb.platformLabel && (sameBase || sameParent || (dist !== null && dist <= 80))) {
        score += 0.15;
        reasons.push('distinct platform labels (' + la.platformLabel + ' vs ' + lb.platformLabel + ')');
      } else if (la.platformLabel === lb.platformLabel) {
        ambiguities.push('identical platform label "' + la.platformLabel + '"');
      }
    } else if (sameFullName && dist !== null && dist <= 80) {
      ambiguities.push('no platform labels to distinguish stops');
    }

    // Direction usage signal
    const dA = ua ? ua.dirs : new Set();
    const dB = ub ? ub.dirs : new Set();
    if (dA.size && dB.size) {
      const onlyA = [...dA].filter((d) => !dB.has(d));
      const onlyB = [...dB].filter((d) => !dA.has(d));
      if (onlyA.length && onlyB.length) {
        score += 0.08;
        reasons.push('opposite/complementary directions (' + [...dA].sort().join('/') + ' vs ' + [...dB].sort().join('/') + ')');
      } else if ([...dA].every((d) => dB.has(d)) && dA.size === 1 && dist !== null && dist > 30) {
        ambiguities.push('same single direction (' + [...dA][0] + ') served at both stops');
      }
    }

    // Mode compatibility signal
    const mA = ua ? ua.modes : new Set();
    const mB = ub ? ub.modes : new Set();
    const mStat = modeOverlap(mA, mB);
    if (mStat === 'same') {
      score += 0.10;
      reasons.push('same mode (' + modesText(mA) + ')');
    } else if (mStat === 'partial') {
      score += 0.04;
      reasons.push('overlapping modes (' + modesText(mA) + ' / ' + modesText(mB) + ')');
      ambiguities.push('partially mixed modes (' + modesText(mA) + ' vs ' + modesText(mB) + ')');
    } else if (mStat === 'mixed') {
      score -= 0.12;
      ambiguities.push('mixed modes (' + modesText(mA) + ' vs ' + modesText(mB) + ')');
    }

    // Filter out weak distance-only unrelated pairs if score is tiny and no structural link.
    if (!sameParent && !sameFullName && !sameBase && !sameComma && (dist === null || dist > 80)) {
      return null;
    }

    const bounded = Math.max(0, Math.min(1, Math.round(score * 100) / 100));
    const hasHardConflict = mStat === 'mixed';
    const strongLocal = dist !== null && dist <= 80 && (sameBase || sameFullName) && !hasHardConflict;
    let confidence = 'low';
    if (!hasHardConflict && ((sameParent && bounded >= 0.65) || (strongLocal && bounded >= 0.72))) {
      confidence = 'high';
    } else if (bounded >= 0.45) {
      confidence = 'medium';
    } else if (bounded >= 0.25) {
      confidence = 'low';
    } else {
      return null;
    }

    return {
      aId: a.id,
      bId: b.id,
      distanceM: dist === null ? null : Math.round(dist * 10) / 10,
      sameParent,
      sameBase,
      sameFullName,
      score: bounded,
      confidence,
      reasons,
      ambiguities,
    };
  }

  function ambiguityPush(list, msg) {
    if (!list.includes(msg)) list.push(msg);
  }

  // Deterministic Union-Find stop clustering using distance, parent_station, names, platform labels, direction & mode.
  function suggestClusters({ stops, trips = [], routes = [], options = {} }) {
    const maxDistanceM = Number.isFinite(options.maxDistanceM) ? Math.max(10, Math.min(1000, options.maxDistanceM)) : 250;
    const onlySet = options.onlyStopIds ? new Set(options.onlyStopIds) : null;
    const minRank = options.minConfidence === 'high' ? 3 : options.minConfidence === 'medium' ? 2 : 1;
    const confRank = { low: 1, medium: 2, high: 3 };

    const eligible = (stops || [])
      .filter((s) => s && s.id && s.type !== 'duplicate' && s.type !== '1' && (!onlySet || onlySet.has(s.id)))
      .sort((a, b) => compareId(a.id, b.id));

    const usage = buildStopUsage(stops, trips, routes);
    const labels = new Map();
    for (const s of eligible) labels.set(s.id, parseStopLabel(s));

    // Spatial bucketing (~0.0025 deg lat ~ 278m) + parent_station grouping keeps large feeds (HSL) instant.
    const byCell = new Map();
    const byParent = new Map();
    const cellSize = Math.max(0.0025, (maxDistanceM / 111000) * 1.15);
    const stopById = new Map();

    for (const s of eligible) {
      stopById.set(s.id, s);
      if (s.parent) {
        if (!byParent.has(s.parent)) byParent.set(s.parent, []);
        byParent.get(s.parent).push(s.id);
      }
      const lat = toNum(s.lat), lon = toNum(s.lon);
      if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
      const r = Math.floor(lat / cellSize);
      const cos = Math.max(0.15, Math.cos((lat * Math.PI) / 180));
      const c = Math.floor((lon * cos) / cellSize);
      const ck = r + ':' + c;
      if (!byCell.has(ck)) byCell.set(ck, []);
      byCell.get(ck).push(s.id);
    }

    const candidatePairs = new Set();
    const addCand = (id1, id2) => {
      if (id1 === id2) return;
      const k = compareId(id1, id2) < 0 ? pairKey(id1, id2) : pairKey(id2, id1);
      candidatePairs.add(k);
    };

    for (const list of byParent.values()) {
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) addCand(list[i], list[j]);
      }
    }
    for (const [ck, list] of byCell.entries()) {
      const [r, c] = ck.split(':').map(Number);
      for (let dr = -1; dr <= 1; dr++) {
        for (let dc = -1; dc <= 1; dc++) {
          const nb = byCell.get((r + dr) + ':' + (c + dc));
          if (!nb) continue;
          for (const a of list) {
            for (const b of nb) {
              if (compareId(a, b) < 0) addCand(a, b);
            }
          }
        }
      }
    }

    const links = [];
    const parent = new Map(eligible.map((s) => [s.id, s.id]));
    const find = (x) => {
      while (parent.get(x) !== x) {
        parent.set(x, parent.get(parent.get(x)));
        x = parent.get(x);
      }
      return x;
    };
    const unite = (a, b) => {
      const ra = find(a), rb = find(b);
      if (ra === rb) return;
      if (compareId(ra, rb) < 0) parent.set(rb, ra);
      else parent.set(ra, rb);
    };

    for (const k of [...candidatePairs].sort()) {
      const [idA, idB] = parsePairKey(k);
      const a = stopById.get(idA), b = stopById.get(idB);
      if (!a || !b) continue;
      const ev = scoreStopPair(a, b, labels.get(idA), labels.get(idB), usage.get(idA), usage.get(idB), maxDistanceM);
      if (!ev || confRank[ev.confidence] < minRank) continue;
      links.push(ev);
      unite(idA, idB);
    }

    const groups = new Map();
    for (const s of eligible) {
      const root = find(s.id);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(s);
    }

    const clusters = [];
    const stopToCluster = new Map();
    for (const members of groups.values()) {
      if (members.length < 2) continue;
      members.sort((a, b) => compareId(a.id, b.id));
      const memberIds = new Set(members.map((m) => m.id));
      const myLinks = links.filter((l) => memberIds.has(l.aId) && memberIds.has(l.bId));
      const avgScore = myLinks.length ? Math.round((myLinks.reduce((s, l) => s + l.score, 0) / myLinks.length) * 100) / 100 : 0;
      const minConf = myLinks.reduce((acc, l) => (confRank[l.confidence] < confRank[acc] ? l.confidence : acc), 'high');
      const maxPairDist = myLinks.reduce((m, l) => (l.distanceM !== null && l.distanceM > m ? l.distanceM : m), 0);
      const reasons = [...new Set(myLinks.flatMap((l) => l.reasons))];
      const ambiguities = [...new Set(myLinks.flatMap((l) => l.ambiguities))];
      if (members.length > 2) {
        ambiguities.push(members.length + ' stops share this cluster — verify each directed pair');
      }
      const modeSet = new Set();
      const dirSet = new Set();
      for (const m of members) {
        const u = usage.get(m.id);
        if (u) { for (const x of u.modes) modeSet.add(x); for (const x of u.dirs) dirSet.add(x); }
      }
      const baseNames = [...new Set(members.map((m) => labels.get(m.id).base).filter(Boolean))];
      const displayName = baseNames.length === 1
        ? members[0].name.replace(PLAT_SUFFIX_RE, '').replace(/,+$/, '').trim() || members[0].name
        : members[0].name + ' / ' + members[1].name + (members.length > 2 ? ' (+' + (members.length - 2) + ')' : '');
      const clusterId = 'CL:' + members.map((m) => m.id).slice(0, 4).join('-') + (members.length > 4 ? '+' + (members.length - 4) : '');

      const cluster = {
        id: clusterId,
        label: displayName,
        stopIds: members.map((m) => m.id), // Preserves exact GTFS IDs including leading zeros
        stops: members.map((m) => ({
          id: m.id,
          name: m.name,
          platformLabel: labels.get(m.id).platformLabel,
          parent: m.parent || '',
          lat: m.lat,
          lon: m.lon,
          modes: usage.get(m.id) ? [...usage.get(m.id).modes].sort() : [],
          dirs: usage.get(m.id) ? [...usage.get(m.id).dirs].sort() : [],
        })),
        modes: [...modeSet].sort(),
        directions: [...dirSet].sort(),
        maxDistanceM: Math.round(maxPairDist * 10) / 10,
        score: avgScore,
        confidence: minConf,
        reasons,
        ambiguities,
        requiresReview: true, // Always requires operator review — never auto-approved!
      };
      clusters.push(cluster);
      for (const m of members) stopToCluster.set(m.id, cluster);
    }

    clusters.sort((a, b) => confRank[b.confidence] - confRank[a.confidence] || b.score - a.score || compareId(a.id, b.id));
    return { clusters, stopToCluster, pairCount: links.length, stopCount: eligible.length };
  }

  /* ---------- P15.3.1: Movement classification & road-routing suitability ---------- */
  function classifyTransition({ fromStop, toStop, fromMode, toMode, actor = 'vehicle', clusterInfo = null, isDepot = false, fromDirection = '', toDirection = '' }) {
    const modeSet = new Set([fromMode, toMode].filter((m) => m && m !== 'unknown'));
    const primaryMode = modeSet.size === 1 ? [...modeSet][0] : (modeSet.size > 1 ? 'mixed' : 'unknown');
    const dist = (fromStop && toStop) ? haversineM(fromStop, toStop) : null;
    const distanceM = dist === null ? null : Math.round(dist * 10) / 10;

    if (isDepot) {
      return {
        movementType: 'depot_rule',
        label: MOVEMENT_TYPES.depot_rule.label,
        actor,
        mode: primaryMode,
        distanceM,
        roadRoutingEligible: false,
        roadRoutingReason: 'Depot pull-in/out or layover rule requires operator-confirmed duration.',
        reason: 'Explicit depot rule context.',
      };
    }

    if (actor === 'driver') {
      return {
        movementType: 'driver_walk',
        label: MOVEMENT_TYPES.driver_walk.label,
        actor: 'driver',
        mode: primaryMode,
        distanceM,
        roadRoutingEligible: false,
        roadRoutingReason: 'Driver walk/relief is separate from vehicle driving; never auto-routed via car OSRM.',
        reason: 'Different vehicle block (driver repositioning / relief).',
      };
    }

    if (!fromStop || !toStop || distanceM === null) {
      return {
        movementType: 'unknown_movement',
        label: MOVEMENT_TYPES.unknown_movement.label,
        actor: 'vehicle',
        mode: primaryMode,
        distanceM: null,
        roadRoutingEligible: false,
        roadRoutingReason: 'Missing stop coordinates or metadata; requires operator input.',
        reason: 'Cannot determine movement geometry without stop coordinates.',
      };
    }

    const la = parseStopLabel(fromStop);
    const lb = parseStopLabel(toStop);
    const sameParent = Boolean(fromStop.parent && toStop.parent && fromStop.parent === toStop.parent);
    const sameBase = Boolean(la.base && lb.base && la.base === lb.base);
    const sameCluster = Boolean(clusterInfo && clusterInfo.stopIds && clusterInfo.stopIds.includes(fromStop.id) && clusterInfo.stopIds.includes(toStop.id));
    const oppositeDir = fromDirection !== '' && toDirection !== '' && fromDirection !== toDirection;
    const distinctPlat = Boolean(la.platformLabel && lb.platformLabel && la.platformLabel !== lb.platformLabel);

    // Same cluster / terminal turnaround vs platform movement
    if ((sameParent || sameBase || sameCluster) && distanceM <= 250) {
      const isTurnaround = distanceM <= 120 && (oppositeDir || isRailOrFixedMode(primaryMode) || (sameBase && distinctPlat));
      if (isTurnaround) {
        return {
          movementType: 'terminal_turnaround',
          label: MOVEMENT_TYPES.terminal_turnaround.label,
          actor: 'vehicle',
          mode: primaryMode,
          distanceM,
          roadRoutingEligible: false,
          roadRoutingReason: isRailOrFixedMode(primaryMode)
            ? 'Rail/tram/fixed-guideway terminal turnaround cannot use car road routing (OSRM). Enter operator duration.'
            : 'Short same-cluster terminal turnaround (' + distanceM + ' m) is not suitable for car road routing. Enter operator duration.',
          reason: (sameParent ? 'Same parent_station' : sameBase ? 'Same base stop "' + la.base + '"' : 'Same cluster')
            + ', ' + distanceM + ' m apart' + (oppositeDir ? ', opposite direction (' + fromDirection + '→' + toDirection + ')' : '')
            + (distinctPlat ? ', platforms ' + la.platformLabel + '→' + lb.platformLabel : '') + '.',
        };
      }
      return {
        movementType: 'platform_movement',
        label: MOVEMENT_TYPES.platform_movement.label,
        actor: 'vehicle',
        mode: primaryMode,
        distanceM,
        roadRoutingEligible: false,
        roadRoutingReason: 'Intra-station/platform movement (' + distanceM + ' m) requires operator-confirmed duration.',
        reason: (sameParent ? 'Same parent_station' : sameBase ? 'Same base stop "' + la.base + '"' : 'Same cluster')
          + ', ' + distanceM + ' m apart' + (distinctPlat ? ', platforms ' + la.platformLabel + '→' + lb.platformLabel : '') + '.',
      };
    }

    // Separate stops/clusters: road deadhead only for road-compatible vehicle modes!
    if (isRoadVehicleMode(primaryMode)) {
      return {
        movementType: 'road_deadhead',
        label: MOVEMENT_TYPES.road_deadhead.label,
        actor: 'vehicle',
        mode: primaryMode,
        distanceM,
        roadRoutingEligible: true,
        roadRoutingReason: 'Road vehicle (' + primaryMode + ') between separate stops (' + Math.round(distanceM) + ' m) — eligible for opt-in P14.2 OSRM road routing.',
        reason: 'Different stops (' + Math.round(distanceM) + ' m apart), road vehicle mode (' + primaryMode + ').',
      };
    }

    return {
      movementType: 'unknown_movement',
      label: MOVEMENT_TYPES.unknown_movement.label,
      actor: 'vehicle',
      mode: primaryMode,
      distanceM,
      roadRoutingEligible: false,
      roadRoutingReason: isRailOrFixedMode(primaryMode)
        ? 'Fixed-guideway mode (' + primaryMode + ') is not suitable for car road routing (OSRM). Operator input required.'
        : 'Unknown or mixed vehicle mode (' + primaryMode + '); operator input required.',
      reason: 'Different stops (' + Math.round(distanceM) + ' m apart), mode=' + primaryMode + ' (unsupported for car routing).',
    };
  }

  /* ---------- P15.3.2: State, scoped rules & precedence resolution ---------- */
  function emptyState(feedFingerprint = '') {
    return {
      feedFingerprint: String(feedFingerprint || ''),
      // manualOverrides[scopedPairKey] = { fromStopId, toStopId, actor, durationSec, scopeDates, dateTag, scopeLine, scopeDir, source: 'manual_override', notes, operatorConfirmed, updatedAt }
      manualOverrides: {},
      // approved[scopedPairKey] = { fromStopId, toStopId, actor, durationSec, movementType, source, operatorConfirmed, simulation, notes, scopeDates, dateTag, updatedAt }
      approved: {},
      // rejected[scopedPairKey] = { fromStopId, toStopId, actor, reason, rejectedAt }
      rejected: {},
      // rules: [{ id, enabled, fromStopId, toStopId, actor, movementType, durationSec, scopeFeed, scopeLine, scopeDirection, scopeDates, dateList, source, notes, operatorConfirmed }]
      rules: [],
      // drafts[scopedPairKey] = { durationText, notes, simulation, movementType }
      drafts: {},
      nextRuleSeq: 1,
    };
  }

  function cloneState(state) {
    const s = state || emptyState();
    return {
      feedFingerprint: s.feedFingerprint || '',
      manualOverrides: Object.fromEntries(Object.entries(s.manualOverrides || {}).map(([k, v]) => [k, { ...v }])),
      approved: Object.fromEntries(Object.entries(s.approved || {}).map(([k, v]) => [k, { ...v }])),
      rejected: Object.fromEntries(Object.entries(s.rejected || {}).map(([k, v]) => [k, { ...v }])),
      rules: (s.rules || []).map((r) => ({ ...r, dateList: Array.isArray(r.dateList) ? r.dateList.slice() : [] })),
      drafts: Object.fromEntries(Object.entries(s.drafts || {}).map(([k, v]) => [k, { ...v }])),
      nextRuleSeq: s.nextRuleSeq || 1,
    };
  }

  function ruleMatches(rule, ctx) {
    if (!rule || !rule.enabled) return false;
    if (rule.fromStopId !== ctx.fromStopId || rule.toStopId !== ctx.toStopId) return false;
    if ((rule.actor || 'vehicle') !== (ctx.actor || 'vehicle')) return false;
    if (rule.scopeFeed && rule.scopeFeed !== '*' && ctx.feedFingerprint && rule.scopeFeed !== ctx.feedFingerprint) return false;
    if (rule.scopeLine && rule.scopeLine !== '*' && ctx.lineId && rule.scopeLine !== ctx.lineId) return false;
    if (rule.scopeDirection && rule.scopeDirection !== '*' && ctx.direction !== undefined && ctx.direction !== null && String(ctx.direction) !== String(rule.scopeDirection)) return false;
    if (rule.scopeDates === 'date_local') {
      if (!ctx.dateIso || !Array.isArray(rule.dateList) || !rule.dateList.includes(ctx.dateIso)) return false;
    }
    return true;
  }

  function ruleSpecificity(rule) {
    let sp = 0;
    if (rule.scopeFeed && rule.scopeFeed !== '*') sp += 1;
    if (rule.scopeLine && rule.scopeLine !== '*') sp += 2;
    if (rule.scopeDirection && rule.scopeDirection !== '*') sp += 4;
    if (rule.scopeDates === 'date_local') sp += 8;
    if (rule.movementType === 'depot_rule') sp += 1;
    return sp;
  }

  function overrideMatches(ov, ctx) {
    if (!ov) return false;
    if (ov.scopeDates === 'date_local' && ov.dateTag && ctx.dateIso && ov.dateTag !== ctx.dateIso) return false;
    if (ov.scopeLine && ov.scopeLine !== '*' && ctx.lineId && ov.scopeLine !== ctx.lineId) return false;
    return true;
  }

  // Strictly enforces precedence:
  // 1. Manual override (never auto-overwritten)
  // 2. Approved Transfer Review entry
  // 3. Most-specific matching enabled scoped rule
  // 4. Imported / P14.2 directed matrix (vehicle deadhead only)
  // 5. Legacy BlocksUI manual deadheads (vehicle deadhead only)
  // 6. Unknown (NEVER zero for different stops!)
  function resolveDuration({ state, fromStopId, toStopId, actor = 'vehicle', feedFingerprint = '', lineId = '', direction = '', dateIso = '', deadheadMatrix = null, legacyDeadheads = null }) {
    if (!fromStopId || !toStopId) return { known: false, seconds: null, source: 'unknown', status: 'unknown', protected: false, operatorConfirmed: false };
    if (fromStopId === toStopId) return { known: true, seconds: 0, source: 'same_stop', status: 'same_stop', protected: false, operatorConfirmed: true };

    const sk = scopedPairKey(fromStopId, toStopId, actor);
    const pk = pairKey(fromStopId, toStopId);
    const st = state || emptyState(feedFingerprint);
    const ctx = { fromStopId, toStopId, actor, feedFingerprint: feedFingerprint || st.feedFingerprint, lineId, direction, dateIso };

    // Feed isolation guard: ignore state belonging to a different feed.
    const sameFeed = !feedFingerprint || !st.feedFingerprint || st.feedFingerprint === feedFingerprint;
    if (sameFeed) {
      const ov = st.manualOverrides && st.manualOverrides[sk];
      if (ov && overrideMatches(ov, ctx) && typeof ov.durationSec === 'number' && Number.isFinite(ov.durationSec) && ov.durationSec >= 0) {
        return {
          known: true,
          seconds: Math.round(ov.durationSec),
          source: 'manual_override',
          status: 'manual',
          protected: true,
          operatorConfirmed: Boolean(ov.operatorConfirmed),
          simulation: Boolean(ov.simulation),
          notes: ov.notes || '',
        };
      }

      const ap = st.approved && st.approved[sk];
      if (ap && overrideMatches(ap, ctx) && typeof ap.durationSec === 'number' && Number.isFinite(ap.durationSec) && ap.durationSec >= 0) {
        return {
          known: true,
          seconds: Math.round(ap.durationSec),
          source: ap.source || 'approved_review',
          status: 'approved',
          protected: false,
          operatorConfirmed: Boolean(ap.operatorConfirmed),
          simulation: Boolean(ap.simulation),
          notes: ap.notes || '',
        };
      }

      const matched = (st.rules || [])
        .filter((r) => ruleMatches(r, ctx))
        .sort((a, b) => ruleSpecificity(b) - ruleSpecificity(a) || compareId(a.id, b.id));
      if (matched.length) {
        const best = matched[0];
        return {
          known: true,
          seconds: Math.round(best.durationSec),
          source: best.movementType === 'depot_rule' ? 'depot_rule' : (best.source || 'scoped_rule'),
          status: 'rule',
          ruleId: best.id,
          protected: false,
          operatorConfirmed: Boolean(best.operatorConfirmed),
          notes: best.notes || '',
        };
      }

      if (st.rejected && st.rejected[sk]) {
        return {
          known: false,
          seconds: null,
          source: 'rejected',
          status: 'rejected',
          protected: false,
          operatorConfirmed: false,
          notes: st.rejected[sk].reason || '',
        };
      }
    }

    // Matrix & legacy deadheads apply to vehicle deadhead actor (driver travel uses explicit proxy elsewhere).
    if (actor === 'vehicle') {
      if (deadheadMatrix && deadheadMatrix.entries && Object.prototype.hasOwnProperty.call(deadheadMatrix.entries, pk)) {
        const rec = deadheadMatrix.entries[pk];
        if (rec && typeof rec.durationSec === 'number' && Number.isFinite(rec.durationSec) && rec.durationSec >= 0) {
          const isOsrm = String(rec.source || '').includes('osrm');
          return {
            known: true,
            seconds: Math.round(rec.durationSec),
            source: isOsrm ? 'osrm_routed' : (rec.source || 'matrix_import'),
            status: isOsrm ? 'routed' : 'matrix',
            distanceKm: Number.isFinite(rec.distanceKm) ? rec.distanceKm : null,
            protected: false,
            operatorConfirmed: false,
            notes: rec.notes || '',
          };
        }
      }
      if (legacyDeadheads && Object.prototype.hasOwnProperty.call(legacyDeadheads, pk)) {
        const v = legacyDeadheads[pk];
        if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
          return {
            known: true,
            seconds: Math.round(v),
            source: 'manual_deadhead',
            status: 'manual',
            protected: true,
            operatorConfirmed: true,
            notes: 'From Vehicle Blocks manual deadheads',
          };
        }
      }
    }

    return { known: false, seconds: null, source: 'unknown', status: 'unknown', protected: false, operatorConfirmed: false };
  }

  // Produces flat maps suitable for BlocksCore ({ deadheads }) and DutiesCore ({ driverTravel, deadheadSources }).
  function effectiveMaps({ state, feedFingerprint = '', lineId = '', dateIso = '', allPairCandidates = [], deadheadMatrix = null, legacyDeadheads = null }) {
    const vehicleDeadheads = { ...(legacyDeadheads || {}) };
    const vehicleSources = {};
    const driverTravel = {};
    const driverSources = {};
    const protectedKeys = new Set();

    // Seed from deadheadMatrix first
    if (deadheadMatrix && deadheadMatrix.entries) {
      for (const [pk, rec] of Object.entries(deadheadMatrix.entries)) {
        if (!rec || typeof rec.durationSec !== 'number' || !Number.isFinite(rec.durationSec) || rec.durationSec < 0) continue;
        if (!Object.prototype.hasOwnProperty.call(vehicleDeadheads, pk)) {
          vehicleDeadheads[pk] = Math.round(rec.durationSec);
          vehicleSources[pk] = rec.source || 'matrix_import';
        } else {
          vehicleSources[pk] = 'manual_deadhead';
        }
      }
    }

    const st = state || emptyState(feedFingerprint);
    const sameFeed = !feedFingerprint || !st.feedFingerprint || st.feedFingerprint === feedFingerprint;
    if (!sameFeed) {
      return { vehicleDeadheads, vehicleSources, driverTravel, driverSources, protectedKeys };
    }

    // Gather all keys referenced by rules, approvals, overrides, or active transition candidates.
    const checkSet = new Set();
    for (const c of allPairCandidates || []) {
      if (c && c.fromStopId && c.toStopId) checkSet.add(scopedPairKey(c.fromStopId, c.toStopId, c.actor || 'vehicle'));
    }
    for (const k of Object.keys(st.manualOverrides || {})) checkSet.add(k);
    for (const k of Object.keys(st.approved || {})) checkSet.add(k);
    for (const k of Object.keys(st.rejected || {})) checkSet.add(k);
    for (const r of st.rules || []) {
      if (r && r.enabled && r.fromStopId && r.toStopId) checkSet.add(scopedPairKey(r.fromStopId, r.toStopId, r.actor || 'vehicle'));
    }

    for (const sk of checkSet) {
      const i1 = sk.indexOf('\n');
      const actor = sk.slice(0, i1);
      const [fromStopId, toStopId] = parsePairKey(sk.slice(i1 + 1));
      if (!fromStopId || !toStopId || fromStopId === toStopId) continue;
      const pk = pairKey(fromStopId, toStopId);
      const res = resolveDuration({ state: st, fromStopId, toStopId, actor, feedFingerprint, lineId, dateIso, deadheadMatrix, legacyDeadheads });
      if (res.protected) protectedKeys.add(sk);
      if (actor === 'driver') {
        if (res.known) { driverTravel[pk] = res.seconds; driverSources[pk] = res.source; }
        else if (res.status === 'rejected') { delete driverTravel[pk]; delete driverSources[pk]; }
      } else {
        if (res.known) { vehicleDeadheads[pk] = res.seconds; vehicleSources[pk] = res.source; }
        else if (res.status === 'rejected') { delete vehicleDeadheads[pk]; delete vehicleSources[pk]; }
      }
    }

    return { vehicleDeadheads, vehicleSources, driverTravel, driverSources, protectedKeys };
  }

  /* ---------- Build review items grouped by directed pair ---------- */
  function buildReviewItems({
    dayInfo = null,
    dutyEval = null,
    survey = null,
    sourceView = 'duties', // 'duties' | 'blocks' | 'all_dates'
    stops = [],
    routes = [],
    trips = [],
    clusterResult = null,
    state = null,
    feedFingerprint = '',
    lineId = '',
    dateIso = '',
    minLayover = 300,
    deadheadMatrix = null,
    legacyDeadheads = null,
  }) {
    const stopById = new Map((stops || []).map((s) => [s.id, s]));
    const usage = buildStopUsage(stops, trips, routes);
    const cr = clusterResult || suggestClusters({ stops, trips, routes });

    // Extract raw transition events from the chosen source view without dropping or hiding any.
    const rawEvents = [];
    if (sourceView === 'duties' && dutyEval) {
      // Every consecutive pair inside each driver duty
      for (const drv of dutyEval.duties || []) {
        const list = drv.trips || [];
        for (let i = 0; i < list.length - 1; i++) {
          const a = list[i], b = list[i + 1];
          if (a.lastStopId === b.firstStopId) continue;
          const isVC = Boolean(a.block && b.block && a.block !== b.block);
          rawEvents.push({
            fromStopId: a.lastStopId,
            toStopId: b.firstStopId,
            actor: isVC ? 'driver' : 'vehicle',
            gap: b.start - a.end,
            fromTripId: a.id,
            toTripId: b.id,
            block: a.block || '',
            fromDirection: a.direction || '',
            toDirection: b.direction || '',
            fromRoute: a.routeId || lineId,
            toRoute: b.routeId || lineId,
            driverId: drv.id,
            dateIso,
          });
        }
      }
    } else if (sourceView === 'all_dates' && survey) {
      for (const c of survey.conflicts || []) {
        if (!c.fromStopId || !c.toStopId || c.fromStopId === c.toStopId) continue;
        rawEvents.push({
          fromStopId: c.fromStopId,
          toStopId: c.toStopId,
          actor: 'vehicle',
          gap: c.gap,
          fromTripId: c.ids ? c.ids[0] : '',
          toTripId: c.ids ? c.ids[1] : '',
          block: c.block || '',
          fromDirection: c.from ? (c.from.direction || '') : '',
          toDirection: c.to ? (c.to.direction || '') : '',
          fromRoute: c.from ? (c.from.routeId || '') : '',
          toRoute: c.to ? (c.to.routeId || '') : '',
          dateIso,
          daysCount: c.days ? c.days.length : 1,
        });
      }
    } else if (dayInfo) {
      for (const v of dayInfo.vehicles || []) {
        for (const l of v.links || []) {
          if (l.fromStopId === l.toStopId) continue;
          rawEvents.push({
            fromStopId: l.fromStopId,
            toStopId: l.toStopId,
            actor: 'vehicle',
            gap: l.gap,
            fromTripId: l.from ? l.from.id : '',
            toTripId: l.to ? l.to.id : '',
            block: v.block || '',
            fromDirection: l.from ? (l.from.direction || '') : '',
            toDirection: l.to ? (l.to.direction || '') : '',
            fromRoute: l.from ? (l.from.routeId || '') : '',
            toRoute: l.to ? (l.to.routeId || '') : '',
            isMate: Boolean((l.from && l.from.mate) || (l.to && l.to.mate)),
            dateIso,
          });
        }
      }
    }

    // Group strictly by directed pair + actor
    const grouped = new Map();
    for (const ev of rawEvents) {
      const sk = scopedPairKey(ev.fromStopId, ev.toStopId, ev.actor);
      if (!grouped.has(sk)) {
        grouped.set(sk, {
          key: sk,
          pairKey: pairKey(ev.fromStopId, ev.toStopId),
          fromStopId: ev.fromStopId,
          toStopId: ev.toStopId,
          actor: ev.actor,
          count: 0,
          gaps: [],
          blocks: new Set(),
          routes: new Set(),
          dirs: new Set(),
          sampleTrips: [],
          hasMate: false,
        });
      }
      const g = grouped.get(sk);
      g.count++;
      if (Number.isFinite(ev.gap)) g.gaps.push(ev.gap);
      if (ev.block) g.blocks.add(ev.block);
      if (ev.fromRoute) g.routes.add(ev.fromRoute);
      if (ev.toRoute) g.routes.add(ev.toRoute);
      if (ev.fromDirection !== '') g.dirs.add(ev.fromDirection);
      if (ev.toDirection !== '') g.dirs.add(ev.toDirection);
      if (ev.isMate) g.hasMate = true;
      if (g.sampleTrips.length < 4 && ev.fromTripId && ev.toTripId) g.sampleTrips.push(ev.fromTripId + ' → ' + ev.toTripId);
    }

    const items = [];
    for (const g of grouped.values()) {
      const sFrom = stopById.get(g.fromStopId) || null;
      const sTo = stopById.get(g.toStopId) || null;
      const uFrom = usage.get(g.fromStopId);
      const uTo = usage.get(g.toStopId);
      const fromMode = uFrom && uFrom.modes.size === 1 ? [...uFrom.modes][0] : (uFrom && uFrom.modes.size > 1 ? 'mixed' : 'unknown');
      const toMode = uTo && uTo.modes.size === 1 ? [...uTo.modes][0] : (uTo && uTo.modes.size > 1 ? 'mixed' : 'unknown');
      const clFrom = cr.stopToCluster.get(g.fromStopId) || null;
      const clTo = cr.stopToCluster.get(g.toStopId) || null;
      const sharedCluster = clFrom && clTo && clFrom.id === clTo.id ? clFrom : null;

      const cls = classifyTransition({
        fromStop: sFrom,
        toStop: sTo,
        fromMode,
        toMode,
        actor: g.actor,
        clusterInfo: sharedCluster,
        fromDirection: uFrom && uFrom.dirs.size === 1 ? [...uFrom.dirs][0] : '',
        toDirection: uTo && uTo.dirs.size === 1 ? [...uTo.dirs][0] : '',
      });

      const resolved = resolveDuration({
        state,
        fromStopId: g.fromStopId,
        toStopId: g.toStopId,
        actor: g.actor,
        feedFingerprint,
        lineId,
        dateIso,
        deadheadMatrix,
        legacyDeadheads,
      });

      const sortedGaps = [...g.gaps].sort((a, b) => a - b);
      const minGapSec = sortedGaps.length ? sortedGaps[0] : null;
      const maxGapSec = sortedGaps.length ? sortedGaps[sortedGaps.length - 1] : null;
      const medianGapSec = sortedGaps.length ? sortedGaps[Math.floor(sortedGaps.length / 2)] : null;
      const overWindowCount = resolved.known
        ? sortedGaps.filter((gap) => gap < resolved.seconds).length
        : 0;
      const shortLayoverCount = resolved.known
        ? sortedGaps.filter((gap) => gap >= resolved.seconds && gap - resolved.seconds < minLayover).length
        : 0;

      const revKey = scopedPairKey(g.toStopId, g.fromStopId, g.actor);
      const revResolved = resolveDuration({
        state,
        fromStopId: g.toStopId,
        toStopId: g.fromStopId,
        actor: g.actor,
        feedFingerprint,
        lineId,
        dateIso,
        deadheadMatrix,
        legacyDeadheads,
      });

      items.push({
        key: g.key,
        pairKey: g.pairKey,
        fromStopId: g.fromStopId,
        toStopId: g.toStopId,
        fromName: sFrom ? sFrom.name : g.fromStopId,
        toName: sTo ? sTo.name : g.toStopId,
        fromLat: sFrom ? sFrom.lat : '',
        fromLon: sFrom ? sFrom.lon : '',
        toLat: sTo ? sTo.lat : '',
        toLon: sTo ? sTo.lon : '',
        actor: g.actor,
        count: g.count,
        blocks: [...g.blocks].sort(compareId),
        routes: [...g.routes].sort(compareId),
        sampleTrips: g.sampleTrips,
        hasMate: g.hasMate,
        minGapSec,
        medianGapSec,
        maxGapSec,
        overWindowCount,
        shortLayoverCount,
        cluster: sharedCluster,
        clusterConfidence: sharedCluster ? sharedCluster.confidence : null,
        movementType: cls.movementType,
        movementLabel: cls.label,
        mode: cls.mode,
        distanceM: cls.distanceM,
        classificationReason: cls.reason,
        roadRoutingEligible: cls.roadRoutingEligible,
        roadRoutingReason: cls.roadRoutingReason,
        resolved,
        hasConflict: overWindowCount > 0,
        reverseKey: revKey,
        hasReversePair: grouped.has(revKey),
        reverseResolved: revResolved,
      });
    }

    items.sort((a, b) => b.count - a.count || compareId(a.fromStopId, b.fromStopId) || compareId(a.toStopId, b.toStopId) || compareId(a.actor, b.actor));
    return items;
  }

  /* ---------- Impact simulation (before vs after, zero hidden conflicts / lost trips) ---------- */
  function simulateImpact({
    dayInfo,
    dutyEval = null,
    trips = [],
    mates = [],
    edit = null,
    days = null,
    scope = null,
    stops = [],
    routes = [],
    minLayover = 300,
    beforeMaps = null,
    afterMaps = null,
    day = null,
    sourceView = 'duties',
  }) {
    if (sourceView === 'duties' && dutyEval && DC && DC.evaluate) {
      const baseTrips = dutyEval.stats.eligibleTrips;
      const beforeUnk = dutyEval.stats.unknownTransferCount;
      const beforeConf = dutyEval.stats.conflictCount;

      const curState = {
        day: dutyEval.day,
        drivers: (dutyEval.duties || []).map((d) => ({ id: d.id, label: d.label })),
        assignments: Object.fromEntries((dutyEval.duties || []).flatMap((d) => d.trips.map((t) => [t.id, d.id]))),
        breaks: (dutyEval.duties || []).flatMap((d) => d.breaks || []),
        unassignedReasons: Object.fromEntries((dutyEval.unassigned || []).map((u) => [u.trip.id, u.reason])),
      };
      const evalAfter = DC.evaluate(curState, dayInfo, {
        ...(dutyEval.config || {}),
        deadheads: afterMaps ? afterMaps.vehicleDeadheads : {},
        deadheadSources: afterMaps ? afterMaps.vehicleSources : {},
        driverTravel: afterMaps ? afterMaps.driverTravel : {},
      });
      const tooLong = evalAfter.hardConflicts
        .filter((c) => c.type === 'infeasible_transfer')
        .map((c) => ({ fromStopId: c.fromStopId, toStopId: c.toStopId, gap: c.gap, required: c.deadhead, message: c.message }));
      return {
        view: 'duties',
        tripsBefore: baseTrips,
        tripsAfter: evalAfter.stats.eligibleTrips,
        lostTrips: baseTrips - evalAfter.stats.eligibleTrips,
        coveredBefore: dutyEval.stats.coveredTrips,
        coveredAfter: evalAfter.stats.coveredTrips,
        unknownBefore: beforeUnk,
        unknownAfter: evalAfter.stats.unknownTransferCount,
        conflictsBefore: beforeConf,
        conflictsAfter: evalAfter.stats.conflictCount,
        tooLongCount: tooLong.length,
        tooLongSample: tooLong.slice(0, 10),
        evalAfter,
      };
    }

    if (BC && BC.buildDay && Number.isInteger(day) && days) {
      const safeEdit = edit || { trips: {}, blocks: {}, made: [] };
      const bBefore = BC.buildDay(day, trips, mates, safeEdit, days, scope, stops, routes, { minLayover, deadheads: beforeMaps ? beforeMaps.vehicleDeadheads : {} }, false);
      const bAfter = BC.buildDay(day, trips, mates, safeEdit, days, scope, stops, routes, { minLayover, deadheads: afterMaps ? afterMaps.vehicleDeadheads : {} }, false);
      const tooLong = bAfter.conflicts
        .filter((c) => c.type === 'deadhead_conflict')
        .map((c) => ({ fromStopId: c.fromStopId, toStopId: c.toStopId, gap: c.gap, required: c.deadhead, block: c.block }));
      return {
        view: 'blocks',
        tripsBefore: bBefore.stats.assignedTrips + bBefore.stats.unassignedTrips,
        tripsAfter: bAfter.stats.assignedTrips + bAfter.stats.unassignedTrips,
        lostTrips: (bBefore.stats.assignedTrips + bBefore.stats.unassignedTrips) - (bAfter.stats.assignedTrips + bAfter.stats.unassignedTrips),
        unknownBefore: bBefore.stats.unknownTransferCount,
        unknownAfter: bAfter.stats.unknownTransferCount,
        conflictsBefore: bBefore.stats.conflictCount,
        conflictsAfter: bAfter.stats.conflictCount,
        vehiclesBefore: bBefore.stats.vehicleCount,
        vehiclesAfter: bAfter.stats.vehicleCount,
        tooLongCount: tooLong.length,
        tooLongSample: tooLong.slice(0, 10),
        dayAfter: bAfter,
      };
    }

    return null;
  }

  /* ---------- validated mutations (pure, immutable, undo-friendly) ---------- */
  function parseDurationSec(raw) {
    if (typeof raw === 'number') {
      if (!Number.isFinite(raw) || raw < 0 || raw > MAX_DURATION_SEC) return null;
      return Math.round(raw);
    }
    const text = String(raw ?? '').trim();
    if (!text) return null;
    if (/^\d+$/.test(text)) {
      const n = Number(text);
      return Number.isFinite(n) && n >= 0 && n <= MAX_DURATION_SEC ? Math.round(n) : null;
    }
    const m = /^(\d{1,3}):([0-5]\d)$/.exec(text);
    if (m) {
      const n = Number(m[1]) * 60 + Number(m[2]);
      return n <= MAX_DURATION_SEC ? n : null;
    }
    return null;
  }

  function approvePair(state, { fromStopId, toStopId, actor = 'vehicle', durationSec, movementType = 'unknown_movement', simulation = false, operatorConfirmed = false, notes = '', manualOverride = false, scopeDates = 'all', dateTag = '', scopeLine = '*' }) {
    if (!validStopId(fromStopId) || !validStopId(toStopId)) return { ok: false, error: 'Invalid stop ID.' };
    if (fromStopId === toStopId) return { ok: false, error: 'Same-stop transitions are always 0 s; no approval needed.' };
    const secs = parseDurationSec(durationSec);
    if (secs === null) return { ok: false, error: 'Enter a valid duration in seconds (0 to ' + MAX_DURATION_SEC + ') or MM:SS.' };

    const next = cloneState(state);
    const sk = scopedPairKey(fromStopId, toStopId, actor);
    const now = new Date().toISOString();
    const rec = {
      fromStopId,
      toStopId,
      actor,
      durationSec: secs,
      movementType,
      source: manualOverride ? 'manual_override' : (simulation ? 'test_simulation' : 'approved_review'),
      operatorConfirmed: Boolean(operatorConfirmed && !simulation),
      simulation: Boolean(simulation),
      notes: String(notes || '').trim().slice(0, 240),
      scopeDates: scopeDates === 'date_local' ? 'date_local' : 'all',
      dateTag: scopeDates === 'date_local' ? String(dateTag || '') : '',
      scopeLine: String(scopeLine || '*'),
      updatedAt: now,
    };
    delete next.rejected[sk];
    if (manualOverride) next.manualOverrides[sk] = rec;
    else next.approved[sk] = rec;
    return { ok: true, state: next, record: rec };
  }

  function bulkApprovePairs(state, entries, opts = {}) {
    let cur = cloneState(state);
    let applied = 0;
    let skippedProtected = 0;
    const errors = [];
    for (const e of entries || []) {
      const sk = scopedPairKey(e.fromStopId, e.toStopId, e.actor || 'vehicle');
      if (cur.manualOverrides[sk] && !opts.allowOverwriteManual) {
        skippedProtected++;
        continue;
      }
      const res = approvePair(cur, {
        ...e,
        simulation: Boolean(opts.simulation ?? e.simulation),
        operatorConfirmed: Boolean(opts.operatorConfirmed ?? e.operatorConfirmed),
        notes: e.notes || opts.notes || '',
        scopeDates: opts.scopeDates || e.scopeDates || 'all',
        dateTag: opts.dateTag || e.dateTag || '',
        scopeLine: opts.scopeLine || e.scopeLine || '*',
      });
      if (!res.ok) { errors.push(e.fromStopId + ' → ' + e.toStopId + ': ' + res.error); continue; }
      cur = res.state;
      applied++;
    }
    return { ok: errors.length === 0, state: cur, applied, skippedProtected, errors };
  }

  function rejectPair(state, { fromStopId, toStopId, actor = 'vehicle', reason = '' }) {
    if (!validStopId(fromStopId) || !validStopId(toStopId)) return { ok: false, error: 'Invalid stop ID.' };
    const next = cloneState(state);
    const sk = scopedPairKey(fromStopId, toStopId, actor);
    delete next.approved[sk];
    delete next.manualOverrides[sk];
    next.rejected[sk] = {
      fromStopId,
      toStopId,
      actor,
      reason: String(reason || 'Rejected by operator').trim().slice(0, 240),
      rejectedAt: new Date().toISOString(),
    };
    return { ok: true, state: next };
  }

  function clearDecision(state, { fromStopId, toStopId, actor = 'vehicle' }) {
    const next = cloneState(state);
    const sk = scopedPairKey(fromStopId, toStopId, actor);
    delete next.approved[sk];
    delete next.manualOverrides[sk];
    delete next.rejected[sk];
    return { ok: true, state: next };
  }

  function addOrUpdateRule(state, raw) {
    if (!raw || !validStopId(raw.fromStopId) || !validStopId(raw.toStopId)) return { ok: false, error: 'Select valid from and to stop IDs.' };
    if (raw.fromStopId === raw.toStopId) return { ok: false, error: 'Rules apply only to different stops.' };
    const secs = parseDurationSec(raw.durationSec);
    if (secs === null) return { ok: false, error: 'Enter a valid rule duration in seconds (0 to ' + MAX_DURATION_SEC + ').' };
    const actor = raw.actor === 'driver' ? 'driver' : 'vehicle';
    const movementType = Object.prototype.hasOwnProperty.call(MOVEMENT_TYPES, raw.movementType) ? raw.movementType : (actor === 'driver' ? 'driver_walk' : 'road_deadhead');
    const next = cloneState(state);
    if (next.rules.length >= MAX_RULES && !raw.id) return { ok: false, error: 'Maximum rule limit (' + MAX_RULES + ') reached.' };
    const rule = {
      id: raw.id && typeof raw.id === 'string' ? raw.id : ('R' + (next.nextRuleSeq++)),
      enabled: raw.enabled !== false,
      fromStopId: raw.fromStopId,
      toStopId: raw.toStopId,
      actor,
      movementType,
      durationSec: secs,
      scopeFeed: String(raw.scopeFeed || next.feedFingerprint || '*').slice(0, 200),
      scopeLine: String(raw.scopeLine || '*').slice(0, 128),
      scopeDirection: raw.scopeDirection === '' || raw.scopeDirection === undefined ? '*' : String(raw.scopeDirection),
      scopeDates: raw.scopeDates === 'date_local' ? 'date_local' : 'all',
      dateList: Array.isArray(raw.dateList) ? [...new Set(raw.dateList.map((d) => String(d).trim()).filter((d) => /^\d{8}$/.test(d)))].sort() : [],
      source: String(raw.source || (movementType === 'depot_rule' ? 'depot_rule' : 'scoped_rule')).slice(0, 120),
      operatorConfirmed: Boolean(raw.operatorConfirmed),
      notes: String(raw.notes || '').trim().slice(0, 240),
    };
    const idx = next.rules.findIndex((r) => r.id === rule.id);
    if (idx >= 0) next.rules[idx] = rule;
    else next.rules.push(rule);
    return { ok: true, state: next, rule };
  }

  function deleteRule(state, ruleId) {
    const next = cloneState(state);
    const before = next.rules.length;
    next.rules = next.rules.filter((r) => r.id !== ruleId);
    if (next.rules.length === before) return { ok: false, error: 'Rule not found.' };
    return { ok: true, state: next };
  }

  /* ---------- Matrix CSV / JSON import & export (P14.1 compatible + P15.3 metadata) ---------- */
  function safeCsvCell(val) {
    const s = String(val ?? '');
    // Formula-injection neutralization for spreadsheets while preserving negative numbers if numeric.
    const needsPrefix = /^[=+\-@\t\r]/.test(s) && !/^-\d+(\.\d+)?$/.test(s);
    const out = needsPrefix ? ("'" + s) : s;
    return /[",\r\n]/.test(out) ? ('"' + out.replaceAll('"', '""') + '"') : out;
  }

  function parseCsvLine(line) {
    const out = [];
    let cur = '';
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"') {
          if (line[i + 1] === '"') { cur += '"'; i++; }
          else inQ = false;
        } else cur += ch;
      } else if (ch === '"') inQ = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  }

  function buildMatrixRows(state, stops = [], deadheadMatrix = null) {
    const byId = new Map((stops || []).map((s) => [s.id, s]));
    const rows = [];
    const seen = new Set();
    const pushRow = (r) => {
      const sk = scopedPairKey(r.from_stop_id, r.to_stop_id, r.actor || 'vehicle');
      if (seen.has(sk)) return;
      seen.add(sk);
      const a = byId.get(r.from_stop_id), b = byId.get(r.to_stop_id);
      const dM = (a && b) ? haversineM(a, b) : null;
      const distKm = Number.isFinite(r.distance_km) ? r.distance_km : (dM !== null ? Math.round(dM) / 1000 : 0);
      rows.push({
        from_stop_id: r.from_stop_id,
        to_stop_id: r.to_stop_id,
        distance_km: distKm,
        duration_sec: Math.round(r.duration_sec),
        source: r.source || 'transfer_review',
        notes: r.notes || '',
        actor: r.actor || 'vehicle',
        movement_type: r.movement_type || '',
        scope_line: r.scope_line || '*',
        scope_dates: r.scope_dates || 'all',
        date_tag: r.date_tag || '',
        operator_confirmed: r.operator_confirmed ? 'true' : 'false',
      });
    };

    const st = state || emptyState();
    for (const ov of Object.values(st.manualOverrides || {})) {
      pushRow({ from_stop_id: ov.fromStopId, to_stop_id: ov.toStopId, duration_sec: ov.durationSec, source: ov.source || 'manual_override', notes: ov.notes, actor: ov.actor, movement_type: ov.movementType, scope_line: ov.scopeLine, scope_dates: ov.scopeDates, date_tag: ov.dateTag, operator_confirmed: ov.operatorConfirmed });
    }
    for (const ap of Object.values(st.approved || {})) {
      pushRow({ from_stop_id: ap.fromStopId, to_stop_id: ap.toStopId, duration_sec: ap.durationSec, source: ap.source || 'approved_review', notes: ap.notes, actor: ap.actor, movement_type: ap.movementType, scope_line: ap.scopeLine, scope_dates: ap.scopeDates, date_tag: ap.dateTag, operator_confirmed: ap.operatorConfirmed });
    }
    for (const rl of st.rules || []) {
      if (!rl.enabled) continue;
      pushRow({ from_stop_id: rl.fromStopId, to_stop_id: rl.toStopId, duration_sec: rl.durationSec, source: rl.source || 'scoped_rule', notes: rl.notes, actor: rl.actor, movement_type: rl.movementType, scope_line: rl.scopeLine, scope_dates: rl.scopeDates, date_tag: (rl.dateList || []).join(';'), operator_confirmed: rl.operatorConfirmed });
    }
    if (deadheadMatrix && deadheadMatrix.entries) {
      for (const rec of Object.values(deadheadMatrix.entries)) {
        pushRow({ from_stop_id: rec.fromStopId, to_stop_id: rec.toStopId, distance_km: rec.distanceKm, duration_sec: rec.durationSec, source: rec.source || 'matrix_import', notes: rec.notes, actor: 'vehicle' });
      }
    }
    rows.sort((a, b) => compareId(a.from_stop_id, b.from_stop_id) || compareId(a.to_stop_id, b.to_stop_id) || compareId(a.actor, b.actor));
    return rows;
  }

  function exportMatrixCsv(state, stops = [], deadheadMatrix = null) {
    const header = ['from_stop_id', 'to_stop_id', 'distance_km', 'duration_sec', 'source', 'notes', 'actor', 'movement_type', 'scope_line', 'scope_dates', 'date_tag', 'operator_confirmed'];
    const rows = buildMatrixRows(state, stops, deadheadMatrix);
    return [header.join(','), ...rows.map((r) => header.map((k) => safeCsvCell(r[k])).join(','))].join('\n') + '\n';
  }

  function exportMatrixJson(state, stops = [], deadheadMatrix = null) {
    return JSON.stringify({
      schema: 'transitlens-deadhead-matrix',
      version: 1,
      feedFingerprint: (state && state.feedFingerprint) || '',
      rows: buildMatrixRows(state, stops, deadheadMatrix),
    }, null, 2);
  }

  function importMatrixIntoState(state, { text, filename = '', protectManual = true }) {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Matrix file is empty.' };
    if (text.length > MAX_IMPORT_BYTES) return { ok: false, error: 'Matrix file exceeds 5 MiB limit.' };
    const clean = text.replace(/^\uFEFF/, '');
    const isJson = /\.json$/i.test(filename) || clean.trim().startsWith('{') || clean.trim().startsWith('[');
    let rawRows = [];
    if (isJson) {
      let data;
      try { data = JSON.parse(clean); } catch { return { ok: false, error: 'Matrix JSON is invalid.' }; }
      if (hasForbiddenKey(data)) return { ok: false, error: 'Matrix JSON contains forbidden keys.' };
      rawRows = Array.isArray(data) ? data : (data && Array.isArray(data.rows) ? data.rows : null);
      if (!rawRows) return { ok: false, error: 'Matrix JSON must be an array or have a rows array.' };
    } else {
      const lines = clean.split(/\r?\n/).filter((l) => l.trim() !== '');
      if (lines.length < 2) return { ok: false, error: 'Matrix CSV needs a header and at least one data row.' };
      const head = parseCsvLine(lines[0]).map((x) => x.trim().toLowerCase());
      const col = (name) => head.indexOf(name);
      const iFrom = col('from_stop_id'), iTo = col('to_stop_id'), iSec = col('duration_sec'), iMin = col('duration_min');
      if (iFrom < 0 || iTo < 0 || (iSec < 0 && iMin < 0)) {
        return { ok: false, error: 'CSV requires from_stop_id, to_stop_id, and duration_sec (or duration_min).' };
      }
      for (let i = 1; i < lines.length; i++) {
        const c = parseCsvLine(lines[i]);
        rawRows.push({
          from_stop_id: c[iFrom],
          to_stop_id: c[iTo],
          distance_km: col('distance_km') >= 0 ? c[col('distance_km')] : 0,
          duration_sec: iSec >= 0 ? c[iSec] : undefined,
          duration_min: iMin >= 0 ? c[iMin] : undefined,
          source: col('source') >= 0 ? c[col('source')] : 'matrix_import',
          notes: col('notes') >= 0 ? c[col('notes')] : '',
          actor: col('actor') >= 0 ? c[col('actor')] : 'vehicle',
          movement_type: col('movement_type') >= 0 ? c[col('movement_type')] : '',
          scope_line: col('scope_line') >= 0 ? c[col('scope_line')] : '*',
          scope_dates: col('scope_dates') >= 0 ? c[col('scope_dates')] : 'all',
          date_tag: col('date_tag') >= 0 ? c[col('date_tag')] : '',
          operator_confirmed: col('operator_confirmed') >= 0 ? c[col('operator_confirmed')] : 'false',
        });
      }
    }

    const next = cloneState(state);
    const seen = new Map();
    const matrixEntries = {};
    let imported = 0, skippedManual = 0;

    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      if (!r || typeof r !== 'object') return { ok: false, error: 'Invalid row at index ' + i + '.' };
      const fromId = String(r.from_stop_id ?? '').trim();
      const toId = String(r.to_stop_id ?? '').trim();
      if (!validStopId(fromId) || !validStopId(toId)) return { ok: false, error: 'Row ' + (i + 1) + ' has invalid stop ID.' };
      const actor = String(r.actor || 'vehicle').trim() === 'driver' ? 'driver' : 'vehicle';
      let durSec;
      if (r.duration_sec !== undefined && r.duration_sec !== null && String(r.duration_sec).trim() !== '') durSec = Number(r.duration_sec);
      else if (r.duration_min !== undefined && r.duration_min !== null && String(r.duration_min).trim() !== '') durSec = Number(r.duration_min) * 60;
      else return { ok: false, error: 'Row ' + (i + 1) + ' is missing duration_sec or duration_min.' };
      if (!Number.isFinite(durSec) || durSec < 0 || durSec > MAX_DURATION_SEC) return { ok: false, error: 'Row ' + (i + 1) + ' has invalid duration.' };
      durSec = Math.round(durSec);
      const distKm = r.distance_km === undefined || r.distance_km === '' ? 0 : Number(r.distance_km);
      if (!Number.isFinite(distKm) || distKm < 0) return { ok: false, error: 'Row ' + (i + 1) + ' has invalid distance_km.' };
      const sk = scopedPairKey(fromId, toId, actor);
      if (seen.has(sk)) {
        if (seen.get(sk) !== durSec) return { ok: false, error: 'Conflicting duplicate directed pair: ' + fromId + ' → ' + toId + ' (' + actor + ').' };
        continue;
      }
      seen.set(sk, durSec);
      if (protectManual && next.manualOverrides[sk]) {
        skippedManual++;
        continue;
      }
      const source = String(r.source || 'matrix_import').trim().slice(0, 120) || 'matrix_import';
      const notes = String(r.notes || '').trim().slice(0, 240);
      next.approved[sk] = {
        fromStopId: fromId,
        toStopId: toId,
        actor,
        durationSec: durSec,
        movementType: Object.prototype.hasOwnProperty.call(MOVEMENT_TYPES, r.movement_type) ? r.movement_type : (actor === 'driver' ? 'driver_walk' : 'road_deadhead'),
        source,
        operatorConfirmed: String(r.operator_confirmed).toLowerCase() === 'true',
        simulation: source === 'test_simulation',
        notes,
        scopeDates: r.scope_dates === 'date_local' ? 'date_local' : 'all',
        dateTag: r.scope_dates === 'date_local' ? String(r.date_tag || '') : '',
        scopeLine: String(r.scope_line || '*'),
        updatedAt: new Date().toISOString(),
      };
      delete next.rejected[sk];
      if (actor === 'vehicle') {
        matrixEntries[pairKey(fromId, toId)] = { fromStopId: fromId, toStopId: toId, distanceKm: distKm, durationSec: durSec, source, notes };
      }
      imported++;
    }

    return { ok: true, state: next, imported, skippedManual, matrixEntries };
  }

  /* ---------- Rules JSON round-trip export/import ---------- */
  function exportRulesJson(state, feedFingerprint = '') {
    const s = state || emptyState(feedFingerprint);
    return JSON.stringify({
      schema: RULES_SCHEMA,
      version: RULES_VERSION,
      exportedAt: new Date().toISOString(),
      feedFingerprint: feedFingerprint || s.feedFingerprint || '',
      manualOverrides: s.manualOverrides || {},
      approved: s.approved || {},
      rejected: s.rejected || {},
      rules: s.rules || [],
    }, null, 2);
  }

  function importRulesJson(text, currentFeedFingerprint = '') {
    if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'Rules file is empty.' };
    if (text.length > MAX_IMPORT_BYTES) return { ok: false, error: 'Rules file exceeds 5 MiB limit.' };
    let data;
    try { data = JSON.parse(text); } catch { return { ok: false, error: 'Rules file is not valid JSON.' }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, error: 'Rules JSON must be an object.' };
    if (hasForbiddenKey(data)) return { ok: false, error: 'Rules JSON contains forbidden object keys.' };
    if (data.schema !== RULES_SCHEMA) return { ok: false, error: 'Unsupported rules schema. Expected "' + RULES_SCHEMA + '".' };
    if (data.version !== RULES_VERSION) return { ok: false, error: 'Unsupported rules version: ' + data.version + '.' };

    const warnings = [];
    if (currentFeedFingerprint && data.feedFingerprint && data.feedFingerprint !== currentFeedFingerprint) {
      warnings.push('Feed fingerprint mismatch: rules were exported from a different GTFS feed snapshot. Review every duration before approving.');
    }

    let next = emptyState(currentFeedFingerprint || data.feedFingerprint || '');
    const validateMap = (src, into, label) => {
      if (!src || typeof src !== 'object') return;
      for (const [k, v] of Object.entries(src)) {
        if (!v || typeof v !== 'object') return { err: 'Invalid entry in ' + label + ' at ' + k };
        if (!validStopId(v.fromStopId) || !validStopId(v.toStopId)) return { err: 'Invalid stop ID in ' + label + ' at ' + k };
        const secs = parseDurationSec(v.durationSec);
        if (secs === null) return { err: 'Invalid duration in ' + label + ' at ' + k };
        const actor = v.actor === 'driver' ? 'driver' : 'vehicle';
        into[scopedPairKey(v.fromStopId, v.toStopId, actor)] = {
          fromStopId: v.fromStopId,
          toStopId: v.toStopId,
          actor,
          durationSec: secs,
          movementType: Object.prototype.hasOwnProperty.call(MOVEMENT_TYPES, v.movementType) ? v.movementType : 'unknown_movement',
          source: String(v.source || label).slice(0, 120),
          operatorConfirmed: Boolean(v.operatorConfirmed),
          simulation: Boolean(v.simulation),
          notes: String(v.notes || '').slice(0, 240),
          scopeDates: v.scopeDates === 'date_local' ? 'date_local' : 'all',
          dateTag: v.scopeDates === 'date_local' ? String(v.dateTag || '') : '',
          scopeLine: String(v.scopeLine || '*'),
          updatedAt: String(v.updatedAt || ''),
        };
      }
      return null;
    };

    const e1 = validateMap(data.manualOverrides, next.manualOverrides, 'manualOverrides');
    if (e1) return { ok: false, error: e1.err };
    const e2 = validateMap(data.approved, next.approved, 'approved');
    if (e2) return { ok: false, error: e2.err };
    if (data.rejected && typeof data.rejected === 'object') {
      for (const [k, v] of Object.entries(data.rejected)) {
        if (!v || typeof v !== 'object' || !validStopId(v.fromStopId) || !validStopId(v.toStopId)) continue;
        const actor = v.actor === 'driver' ? 'driver' : 'vehicle';
        next.rejected[scopedPairKey(v.fromStopId, v.toStopId, actor)] = {
          fromStopId: v.fromStopId,
          toStopId: v.toStopId,
          actor,
          reason: String(v.reason || '').slice(0, 240),
          rejectedAt: String(v.rejectedAt || ''),
        };
      }
    }
    if (Array.isArray(data.rules)) {
      for (const r of data.rules) {
        const res = addOrUpdateRule(next, r);
        if (!res.ok) return { ok: false, error: 'Invalid rule: ' + res.error };
        next = res.state;
      }
    }
    return { ok: true, state: next, warnings };
  }

  return Object.freeze({
    RULES_SCHEMA,
    RULES_VERSION,
    MOVEMENT_TYPES,
    compareId,
    pairKey,
    scopedPairKey,
    parsePairKey,
    haversineM,
    modeOfRouteType,
    isRoadVehicleMode,
    isRailOrFixedMode,
    normalizeName,
    parseStopLabel,
    parseDurationSec,
    suggestClusters,
    classifyTransition,
    emptyState,
    cloneState,
    resolveDuration,
    effectiveMaps,
    buildReviewItems,
    simulateImpact,
    approvePair,
    bulkApprovePairs,
    rejectPair,
    clearDecision,
    addOrUpdateRule,
    deleteRule,
    exportMatrixCsv,
    exportMatrixJson,
    importMatrixIntoState,
    exportRulesJson,
    importRulesJson,
  });
}));
