/* CrewOptimizer: deterministic crew duty optimizer, labor cost model & independent arithmetic verifier (P15.4).
   No DOM, no network, no browser storage.

   Safety & determinism invariants:
   - Never mutates GTFS feeds, vehicle blocks (block_id), service dates, or baseline duty state.
   - Never assumes zero transfer time for different stops; never uses unknown/rejected transfers.
   - Preserves configured break rules, continuous driving limits, working time, span, rest history,
     handover buffers, and vehicle vs driver travel semantics.
   - Covers every eligible trip exactly once (preserving unassigned/frequency reasons).
   - Keeps operator labor cost strictly separate from vehicle operating costs (no double counting).
   - Uses explicit €45/paid hour test scenario when no custom rate exists.
   - Never auto-applies; keeps existing plan if no feasible improvement exists.
   - Makes no legal or statutory compliance claims. */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('./duties-core.js'));
  } else {
    root.CrewOptimizer = factory(root.DutiesCore);
  }
}(typeof self !== 'undefined' ? self : this, function (DC) {
  'use strict';

  const DAY = DC ? DC.DAY : 86400;
  const ALLOWED_CURRENCIES = Object.freeze(['EUR', 'PLN', 'USD', 'GBP', 'SEK', 'NOK', 'CHF']);
  const OBJECTIVES = Object.freeze({
    cost_first: Object.freeze({ id: 'cost_first', label: 'Minimize labor cost → duties → idle → handovers' }),
    duties_first: Object.freeze({ id: 'duties_first', label: 'Minimize duties → labor cost → idle → handovers' }),
    idle_first: Object.freeze({ id: 'idle_first', label: 'Minimize paid idle → labor cost → duties → handovers' }),
    handovers_first: Object.freeze({ id: 'handovers_first', label: 'Minimize handovers → duties → labor cost → idle' }),
  });

  const DEFAULT_LABOR_CONFIG = Object.freeze({
    currency: 'EUR',
    hourlyRate: 45,
    overtimeThresholdMin: 480,
    overtimeMultiplier: 1.5,
    fixedDutyCost: 0,
    handoverCost: 0,
    isTestScenario: true,
    rateLabel: '€45/paid hour test scenario',
    allowVehicleChanges: false,
    allowOvertime: false,
    preserveManualBreaks: true,
    objective: 'cost_first',
  });

  const compareId = (a, b) => (DC && DC.compareId ? DC.compareId(a, b) : String(a).localeCompare(String(b), 'fi', { numeric: true }));

  function roundCents(n) {
    if (!Number.isFinite(n)) return 0;
    const sign = n < 0 ? -1 : 1;
    return sign * (Math.floor(Math.abs(n) * 100 + 0.5 + 1e-12) / 100);
  }

  function toCentsInt(n) {
    return Math.round(roundCents(n) * 100);
  }

  function normalizeLaborConfig(raw = {}, rawDutyCfg = {}) {
    const dutyCfg = DC.normalizeConfig(rawDutyCfg);
    const r = raw && typeof raw === 'object' ? raw : {};
    const currencyRaw = typeof r.currency === 'string' ? r.currency.trim().toUpperCase() : DEFAULT_LABOR_CONFIG.currency;
    const currency = ALLOWED_CURRENCIES.includes(currencyRaw) ? currencyRaw : DEFAULT_LABOR_CONFIG.currency;

    const hasExplicitRate = r.hourlyRate !== undefined && r.hourlyRate !== null && String(r.hourlyRate).trim() !== '';
    const parsedRate = hasExplicitRate ? Number(r.hourlyRate) : DEFAULT_LABOR_CONFIG.hourlyRate;
    const hourlyRate = Number.isFinite(parsedRate) && parsedRate >= 0 && parsedRate <= 10000
      ? Math.round(parsedRate * 10000) / 10000
      : DEFAULT_LABOR_CONFIG.hourlyRate;

    const isDefaultEur45 = currency === 'EUR' && Math.abs(hourlyRate - 45) < 1e-9;
    const isTestScenario = r.isTestScenario !== undefined ? Boolean(r.isTestScenario) : (!hasExplicitRate || isDefaultEur45);
    const defaultLabel = isTestScenario && isDefaultEur45
      ? '€45/paid hour test scenario (planning assumption, not actual wages)'
      : 'Custom planning rate (' + currency + ' ' + hourlyRate + '/paid hour)';
    const rateLabel = typeof r.rateLabel === 'string' && r.rateLabel.trim()
      ? r.rateLabel.trim().slice(0, 120)
      : defaultLabel;

    const defOtMin = Math.round(dutyCfg.maxWorkingTimeSec / 60);
    const otMinNum = r.overtimeThresholdMin !== undefined && r.overtimeThresholdMin !== null && String(r.overtimeThresholdMin).trim() !== ''
      ? Number(r.overtimeThresholdMin)
      : defOtMin;
    const overtimeThresholdMin = Number.isFinite(otMinNum) && otMinNum >= 0 && otMinNum <= 1440
      ? Math.round(otMinNum)
      : defOtMin;

    const otMultNum = r.overtimeMultiplier !== undefined && r.overtimeMultiplier !== null && String(r.overtimeMultiplier).trim() !== ''
      ? Number(r.overtimeMultiplier)
      : DEFAULT_LABOR_CONFIG.overtimeMultiplier;
    const overtimeMultiplier = Number.isFinite(otMultNum) && otMultNum >= 1 && otMultNum <= 5
      ? Math.round(otMultNum * 10000) / 10000
      : DEFAULT_LABOR_CONFIG.overtimeMultiplier;

    const fixNum = r.fixedDutyCost !== undefined && r.fixedDutyCost !== null && String(r.fixedDutyCost).trim() !== ''
      ? Number(r.fixedDutyCost)
      : 0;
    const fixedDutyCost = Number.isFinite(fixNum) && fixNum >= 0 && fixNum <= 100000
      ? Math.round(fixNum * 10000) / 10000
      : 0;

    const hoNum = r.handoverCost !== undefined && r.handoverCost !== null && String(r.handoverCost).trim() !== ''
      ? Number(r.handoverCost)
      : 0;
    const handoverCost = Number.isFinite(hoNum) && hoNum >= 0 && hoNum <= 10000
      ? Math.round(hoNum * 10000) / 10000
      : 0;

    const objective = r.objective && Object.prototype.hasOwnProperty.call(OBJECTIVES, r.objective)
      ? r.objective
      : DEFAULT_LABOR_CONFIG.objective;

    return {
      currency,
      hourlyRate,
      overtimeThresholdMin,
      overtimeThresholdSec: overtimeThresholdMin * 60,
      overtimeMultiplier,
      fixedDutyCost,
      handoverCost,
      isTestScenario,
      rateLabel,
      allowVehicleChanges: r.allowVehicleChanges !== undefined ? Boolean(r.allowVehicleChanges) : Boolean(dutyCfg.allowVehicleChanges),
      allowOvertime: Boolean(r.allowOvertime),
      preserveManualBreaks: r.preserveManualBreaks !== undefined ? Boolean(r.preserveManualBreaks) : true,
      objective,
    };
  }

  /* ---------- Labor cost model (strictly separate from vehicle costs, zero double counting) ---------- */
  function buildFormulaText(lc, dutyCfg) {
    const paidDef = dutyCfg.breaksPaid
      ? 'paidSec = driving + vehDeadhead + driverTravel + wait + breaks (paid)'
      : 'paidSec = driving + vehDeadhead + driverTravel + wait (breaks unpaid)';
    const parts = [
      'paidHours × ' + lc.hourlyRate + ' ' + lc.currency + '/h',
    ];
    if (lc.overtimeMultiplier > 1) {
      parts.push('overtimeHours (>' + lc.overtimeThresholdMin + ' min/duty) × ' + lc.hourlyRate + ' × ' + (Math.round((lc.overtimeMultiplier - 1) * 10000) / 10000) + ' premium');
    }
    if (lc.fixedDutyCost > 0) parts.push('activeDuties × ' + lc.fixedDutyCost + ' ' + lc.currency);
    if (lc.handoverCost > 0) parts.push('handovers × ' + lc.handoverCost + ' ' + lc.currency);
    return 'laborCost = ' + parts.join(' + ') + '; ' + paidDef + '. (Equivalently regularHours × rate + overtimeHours × rate × ' + lc.overtimeMultiplier + ' — overtime base counted once.)';
  }

  function computeLaborCost(evalData, rawLaborCfg = {}, rawDutyCfg = {}) {
    const dutyCfg = DC.normalizeConfig(rawDutyCfg || (evalData && evalData.config));
    const lc = normalizeLaborConfig(rawLaborCfg, dutyCfg);
    const activeDuties = (evalData && evalData.duties || []).filter((d) => d.trips.length || d.breaks.length);

    let totalPaidSec = 0;
    let totalRegularSec = 0;
    let totalOvertimeSec = 0;
    let basePaidCostRaw = 0;
    let overtimePremiumRaw = 0;
    let fixedDutyCostRaw = 0;
    let directCheckRaw = 0;
    const perDuty = [];

    for (const d of activeDuties) {
      const paidSec = d.paidWorkSec;
      const regularSec = Math.min(paidSec, lc.overtimeThresholdSec);
      const overtimeSec = Math.max(0, paidSec - lc.overtimeThresholdSec);
      const dutyBase = (paidSec / 3600) * lc.hourlyRate;
      const dutyOtPrem = (overtimeSec / 3600) * lc.hourlyRate * (lc.overtimeMultiplier - 1);
      const dutyDirect = ((regularSec / 3600) * lc.hourlyRate) + ((overtimeSec / 3600) * lc.hourlyRate * lc.overtimeMultiplier);
      const dutyFixed = lc.fixedDutyCost;
      const dutyTotal = dutyBase + dutyOtPrem + dutyFixed;

      totalPaidSec += paidSec;
      totalRegularSec += regularSec;
      totalOvertimeSec += overtimeSec;
      basePaidCostRaw += dutyBase;
      overtimePremiumRaw += dutyOtPrem;
      fixedDutyCostRaw += dutyFixed;
      directCheckRaw += dutyDirect + dutyFixed;

      perDuty.push({
        driverId: d.id,
        paidSec,
        regularSec,
        overtimeSec,
        basePaidCost: roundCents(dutyBase),
        overtimePremium: roundCents(dutyOtPrem),
        fixedDutyCost: roundCents(dutyFixed),
        totalCost: roundCents(dutyTotal),
        totalCostRaw: dutyTotal,
      });
    }

    const handoverCount = (evalData && evalData.stats && evalData.stats.handoverCount) || 0;
    const handoverCostRaw = handoverCount * lc.handoverCost;
    const totalCostRaw = basePaidCostRaw + overtimePremiumRaw + fixedDutyCostRaw + handoverCostRaw;
    const totalCostCents = toCentsInt(totalCostRaw);

    return {
      currency: lc.currency,
      isTestScenario: lc.isTestScenario,
      rateLabel: lc.rateLabel,
      config: lc,
      activeDuties: activeDuties.length,
      handoverCount,
      totalPaidSec,
      totalRegularSec,
      totalOvertimeSec,
      basePaidCostRaw,
      overtimePremiumRaw,
      fixedDutyCostRaw,
      handoverCostRaw,
      totalCostRaw,
      directCheckRaw: directCheckRaw + handoverCostRaw,
      basePaidCost: roundCents(basePaidCostRaw),
      overtimePremium: roundCents(overtimePremiumRaw),
      fixedDutyCost: roundCents(fixedDutyCostRaw),
      handoverCost: roundCents(handoverCostRaw),
      totalCost: totalCostCents / 100,
      totalCostCents,
      perDuty,
      formulaText: buildFormulaText(lc, dutyCfg),
      separationNote: 'Operator labor cost only. Vehicle operating costs (service km, deadhead km, vehicle hours, vehicle-day fixed costs in Scenarios A/B) are strictly excluded to avoid double counting.',
    };
  }

  /* ---------- Independent arithmetic verification ---------- */
  function verifyArithmetic(evalData, laborCost, rawDutyCfg = {}, rawLaborCfg = {}) {
    const dutyCfg = DC.normalizeConfig(rawDutyCfg || (evalData && evalData.config));
    const lc = normalizeLaborConfig(rawLaborCfg, dutyCfg);
    const errors = [];
    const checks = [];
    const duties = (evalData && evalData.duties || []).filter((d) => d.trips.length || d.breaks.length);
    const st = (evalData && evalData.stats) || {};

    // 1. Coverage & no duplicates (independent count)
    const seen = new Set();
    let dupes = 0;
    let tripCount = 0;
    for (const d of duties) {
      for (const t of d.trips || []) {
        tripCount++;
        if (seen.has(t.id)) dupes++;
        seen.add(t.id);
      }
    }
    const covOk = dupes === 0 && seen.size === st.coveredTrips && (seen.size + (st.unassignedTrips || 0)) === (st.eligibleTrips || 0);
    checks.push({ key: 'coverage', label: 'Single-coverage & no duplicates', ok: covOk });
    if (!covOk) errors.push('Coverage mismatch: unique=' + seen.size + ', dupes=' + dupes + ', unassigned=' + st.unassignedTrips + ', eligible=' + st.eligibleTrips);

    // 2. Per-duty time accounting (no double counting of driving, deadhead, driver travel, wait, break)
    let sumDrive = 0, sumVehDh = 0, sumDrvTr = 0, sumWait = 0, sumBrk = 0, sumPaid = 0;
    let dutyTimeOk = true;
    for (const d of duties) {
      const expectedPaid = d.drivingSec + d.vehicleDeadheadSec + d.driverTravelSec + d.waitSec + (dutyCfg.breaksPaid ? d.breakSec : 0);
      if (d.paidWorkSec !== expectedPaid) {
        dutyTimeOk = false;
        errors.push('Duty ' + d.id + ' paid time mismatch: ' + d.paidWorkSec + ' !== ' + expectedPaid);
      }
      // Recompute raw driving & break durations from items
      const reDrive = (d.trips || []).reduce((s, t) => s + Math.max(0, t.end - t.start), 0);
      const reBrk = (d.breaks || []).reduce((s, b) => s + Math.max(0, b.end - b.start), 0);
      if (reDrive !== d.drivingSec) {
        dutyTimeOk = false;
        errors.push('Duty ' + d.id + ' driving sum mismatch: ' + reDrive + ' !== ' + d.drivingSec);
      }
      if (reBrk !== d.breakSec) {
        dutyTimeOk = false;
        errors.push('Duty ' + d.id + ' break sum mismatch: ' + reBrk + ' !== ' + d.breakSec);
      }
      // Check span balance when duty has no overlaps and no infeasible transfers
      const items = d.items || [];
      let hasOverlap = false;
      for (let i = 1; i < items.length; i++) if (items[i].start < items[i - 1].end) hasOverlap = true;
      const reGap = items.reduce((s, it, i) => (i > 0 && it.start > items[i - 1].end ? s + (it.start - items[i - 1].end) : s), 0);
      if (!hasOverlap && reGap >= d.vehicleDeadheadSec + d.driverTravelSec) {
        const expectedSpan = d.drivingSec + d.vehicleDeadheadSec + d.driverTravelSec + d.waitSec + d.breakSec;
        if (d.spanSec !== expectedSpan) {
          dutyTimeOk = false;
          errors.push('Duty ' + d.id + ' span balance mismatch: ' + d.spanSec + ' !== ' + expectedSpan);
        }
      }
      sumDrive += reDrive;
      sumVehDh += d.vehicleDeadheadSec;
      sumDrvTr += d.driverTravelSec;
      sumWait += d.waitSec;
      sumBrk += reBrk;
      sumPaid += expectedPaid;
    }
    checks.push({ key: 'duty_time', label: 'Per-duty time balance (no overlap double count)', ok: dutyTimeOk });

    // 3. Totals match stats
    const totalsOk = sumDrive === st.totalDrivingSec
      && sumVehDh === st.totalVehicleDeadheadSec
      && sumDrvTr === st.totalDriverTravelSec
      && sumWait === st.totalWaitSec
      && sumBrk === st.totalBreakSec
      && sumPaid === st.totalPaidWorkSec;
    checks.push({ key: 'totals', label: 'Aggregate time totals match duty sums', ok: totalsOk });
    if (!totalsOk) errors.push('Aggregate time stats do not match independent sum of active duties.');

    // 4. Cost & overtime no-double-count check
    const reReg = duties.reduce((s, d) => s + Math.min(d.paidWorkSec, lc.overtimeThresholdSec), 0);
    const reOt = duties.reduce((s, d) => s + Math.max(0, d.paidWorkSec - lc.overtimeThresholdSec), 0);
    const reDirectTotal = ((reReg / 3600) * lc.hourlyRate)
      + ((reOt / 3600) * lc.hourlyRate * lc.overtimeMultiplier)
      + (duties.length * lc.fixedDutyCost)
      + ((st.handoverCount || 0) * lc.handoverCost);
    const decompTotal = laborCost.basePaidCostRaw + laborCost.overtimePremiumRaw + laborCost.fixedDutyCostRaw + laborCost.handoverCostRaw;
    const sumPerDutyRaw = laborCost.perDuty.reduce((s, x) => s + x.totalCostRaw, 0) + laborCost.handoverCostRaw;

    const otOk = (reReg + reOt === sumPaid)
      && Math.abs(reDirectTotal - laborCost.totalCostRaw) < 1e-6
      && Math.abs(decompTotal - laborCost.totalCostRaw) < 1e-6
      && Math.abs(sumPerDutyRaw - laborCost.totalCostRaw) < 1e-6;
    checks.push({ key: 'cost_ot', label: 'Labor cost & overtime decomposition (no double counting)', ok: otOk });
    if (!otOk) errors.push('Cost mismatch: direct=' + reDirectTotal.toFixed(6) + ', decomp=' + decompTotal.toFixed(6) + ', reported=' + laborCost.totalCostRaw.toFixed(6));

    // 5. Rounded components display warning check (raw totals authoritative)
    const roundedSum = roundCents(laborCost.basePaidCost + laborCost.overtimePremium + laborCost.fixedDutyCost + laborCost.handoverCost);
    const centDiff = Math.round((laborCost.totalCost - roundedSum) * 100);
    checks.push({ key: 'rounding', label: 'Half-up cent rounding from raw seconds (max ±1¢ component display diff)', ok: Math.abs(centDiff) <= 2 });

    return {
      ok: covOk && dutyTimeOk && totalsOk && otOk,
      centRoundingDiff: centDiff / 100,
      checks,
      errors,
    };
  }

  /* ---------- Baseline validity audit ---------- */
  function auditPlan(evalData) {
    const st = (evalData && evalData.stats) || {};
    const reasons = [];
    if (!st.coverageInvariantOk) reasons.push('Trip coverage invariant broken (duplicate or lost trips).');
    if (st.conflictCount > 0) reasons.push(st.conflictCount + ' hard conflict(s) (overlap, invalid break, infeasible transfer, or short handover).');
    if (st.unknownTransferCount > 0) reasons.push(st.unknownTransferCount + ' unresolved different-stop transfer(s) (never assumed zero).');
    if (st.assumptionNoticeCount > 0) reasons.push(st.assumptionNoticeCount + ' planning-rule violation(s) (continuous driving, working time, span, break, or rest).');
    if (st.unassignedTrips > 0) reasons.push(st.unassignedTrips + ' unassigned trip(s) (unblocked or excluded).');
    const warnings = [];
    if (st.unknownRestCount > 0) warnings.push(st.unknownRestCount + ' duty/duties with unknown prior-day rest history (not verified).');
    return {
      valid: Boolean(st.coverageInvariantOk && st.conflictCount === 0 && st.unknownTransferCount === 0 && st.assumptionNoticeCount === 0),
      hardInvalid: Boolean(!st.coverageInvariantOk || st.conflictCount > 0),
      hasUnresolvedTransfers: st.unknownTransferCount > 0,
      hasRuleViolations: st.assumptionNoticeCount > 0,
      hasUnknownRest: st.unknownRestCount > 0,
      reasons,
      warnings,
    };
  }

  /* ---------- Piecewise break scheduling & feasibility check ---------- */
  function transferBetween(prevTrip, nextTrip, cfg, allowVehicleChanges) {
    const gap = nextTrip.start - prevTrip.end;
    if (gap < 0) return { ok: false, reason: 'overlap', gap, seconds: null, isVc: false, kind: 'overlap' };
    const isVc = Boolean(prevTrip.block && nextTrip.block && prevTrip.block !== nextTrip.block);
    if (isVc && !allowVehicleChanges) return { ok: false, reason: 'vehicle_change_disabled', gap, seconds: null, isVc: true, kind: 'vehicle_change_disabled' };
    const dh = isVc
      ? DC.driverTravelOf(prevTrip.lastStopId, nextTrip.firstStopId, cfg)
      : DC.deadheadOf(prevTrip.lastStopId, nextTrip.firstStopId, cfg.deadheads, cfg.deadheadSources);
    if (!dh.known) return { ok: false, reason: 'unknown_transfer', gap, seconds: null, isVc, kind: isVc ? 'driver_travel' : 'vehicle_deadhead' };
    if (gap < dh.seconds) return { ok: false, reason: 'infeasible_transfer', gap, seconds: dh.seconds, isVc, kind: dh.kind || 'vehicle_deadhead' };
    if (isVc && gap < dh.seconds + cfg.minHandoverSec) {
      return { ok: false, reason: 'short_handover', gap, seconds: dh.seconds, isVc, kind: dh.kind || 'driver_travel' };
    }
    return {
      ok: true,
      gap,
      seconds: dh.seconds,
      availBreak: gap - dh.seconds,
      isVc,
      kind: isVc ? (dh.kind || 'driver_travel') : 'vehicle_deadhead',
      handoverOk: gap >= dh.seconds + cfg.minHandoverSec,
    };
  }

  // Evaluates whether a time-ordered trip sequence can form ONE legal duty under cfg & laborCfg,
  // placing exact cfg.breakDurationSec breaks only where required (never hiding idle wait!).
  function buildFeasiblePiece(trips, cfg, lc, opts = {}) {
    const allowVc = Boolean(opts.allowVehicleChanges);
    const allowOt = Boolean(opts.allowOvertime);
    const n = trips.length;
    if (!n) return null;

    const firstStart = trips[0].start;
    const lastEnd = trips[n - 1].end;
    const spanSec = lastEnd - firstStart;
    if (spanSec > cfg.maxDutySpanSec) return null;

    const links = [];
    let drivingSec = 0;
    let vehicleDeadheadSec = 0;
    let driverTravelSec = 0;
    let totalGapSec = 0;

    for (let i = 0; i < n; i++) {
      const dur = Math.max(0, trips[i].end - trips[i].start);
      if (dur > cfg.maxContinuousSec) return null;
      drivingSec += dur;
      if (i > 0) {
        const tr = transferBetween(trips[i - 1], trips[i], cfg, allowVc);
        if (!tr.ok) return null;
        links.push(tr);
        totalGapSec += tr.gap;
        if (tr.isVc) driverTravelSec += tr.seconds;
        else vehicleDeadheadSec += tr.seconds;
      }
    }

    // Choose exact configured break slots (each exactly cfg.breakDurationSec) inside eligible gaps.
    // Strategy: pick the minimum number of breaks needed so every continuous driving streak <= maxContinuousSec
    // and (if drivingSec > breakAfterSec) at least 1 break of breakDurationSec is inserted.
    // When multiple gaps satisfy feasibility, prefer later gaps up to the deadline (classic minimal-split rule).
    const needMinOneBreak = drivingSec > cfg.breakAfterSec;
    const breakGaps = new Set();

    // First greedy-latest pass for maxContinuousSec
    let cont = Math.max(0, trips[0].end - trips[0].start);
    let lastEligibleGap = -1;
    for (let i = 0; i < n - 1; i++) {
      const tr = links[i];
      const nextDur = Math.max(0, trips[i + 1].end - trips[i + 1].start);
      if (tr.availBreak >= cfg.breakDurationSec) {
        lastEligibleGap = i;
      }
      if (cont + nextDur > cfg.maxContinuousSec) {
        if (lastEligibleGap < 0) return null; // cannot satisfy continuous driving limit!
        breakGaps.add(lastEligibleGap);
        // Recompute continuous driving after the inserted break up through i+1
        let sumAfter = 0;
        for (let k = lastEligibleGap + 1; k <= i + 1; k++) {
          sumAfter += Math.max(0, trips[k].end - trips[k].start);
        }
        if (sumAfter > cfg.maxContinuousSec) return null;
        cont = sumAfter;
        // Scan for latest eligible gap strictly after the last inserted break up through i
        const afterIdx = lastEligibleGap + 1;
        lastEligibleGap = -1;
        for (let k = afterIdx; k <= i; k++) {
          if (links[k].availBreak >= cfg.breakDurationSec) lastEligibleGap = k;
        }
      } else {
        cont += nextDur;
      }
    }

    // Ensure at least one break if drivingSec > breakAfterSec
    if (needMinOneBreak && breakGaps.size === 0) {
      // Choose the eligible gap that splits driving most evenly (or first with >= breakDurationSec after ~breakAfterSec)
      let bestGap = -1;
      let bestScore = Infinity;
      let prefix = 0;
      const half = drivingSec / 2;
      for (let i = 0; i < n - 1; i++) {
        prefix += Math.max(0, trips[i].end - trips[i].start);
        if (links[i].availBreak >= cfg.breakDurationSec) {
          const dist = Math.abs(prefix - half);
          if (dist < bestScore) { bestScore = dist; bestGap = i; }
        }
      }
      if (bestGap < 0) return null; // cannot place required break!
      breakGaps.add(bestGap);
    }

    const breaks = [];
    for (const gi of [...breakGaps].sort((a, b) => a - b)) {
      const prev = trips[gi];
      const tr = links[gi];
      const bStart = prev.end + tr.seconds;
      breaks.push({
        start: bStart,
        end: bStart + cfg.breakDurationSec,
        stopId: prev.lastStopId || trips[gi + 1].firstStopId || '',
        blockId: trips[gi + 1].block || prev.block || '',
        label: 'Break (optimized)',
        auto: true,
      });
    }

    const breakSec = breaks.length * cfg.breakDurationSec;
    const waitSec = Math.max(0, totalGapSec - vehicleDeadheadSec - driverTravelSec - breakSec);
    const paidWorkSec = drivingSec + vehicleDeadheadSec + driverTravelSec + waitSec + (cfg.breaksPaid ? breakSec : 0);

    if (!allowOt && paidWorkSec > cfg.maxWorkingTimeSec) return null;

    const overtimeSec = Math.max(0, paidWorkSec - lc.overtimeThresholdSec);
    const costRaw = (paidWorkSec / 3600) * lc.hourlyRate
      + (overtimeSec / 3600) * lc.hourlyRate * (lc.overtimeMultiplier - 1)
      + lc.fixedDutyCost;

    // Also compute piece-level objective with an exact handover count contribution (internal vc changes)
    const vcCount = links.filter((l) => l.isVc).length;

    return {
      trips: trips.slice(),
      breaks,
      start: firstStart,
      end: lastEnd,
      firstStopId: trips[0].firstStopId,
      lastStopId: trips[n - 1].lastStopId,
      firstBlock: trips[0].block || '',
      lastBlock: trips[n - 1].block || '',
      drivingSec,
      vehicleDeadheadSec,
      driverTravelSec,
      waitSec,
      breakSec,
      paidWorkSec,
      spanSec,
      overtimeSec,
      vcCount,
      costRaw,
      costCents: toCentsInt(costRaw),
    };
  }

  // Deterministic lexicographic comparator for objective tuples.
  // Tuple: { costCents, duties, waitSec, handovers, overtimeSec, vcCount }
  function compareObjective(a, b, objectiveId = 'cost_first') {
    const orders = {
      cost_first: ['costCents', 'duties', 'waitSec', 'handovers', 'overtimeSec', 'vcCount'],
      duties_first: ['duties', 'costCents', 'waitSec', 'handovers', 'overtimeSec', 'vcCount'],
      idle_first: ['waitSec', 'costCents', 'duties', 'handovers', 'overtimeSec', 'vcCount'],
      handovers_first: ['handovers', 'duties', 'costCents', 'waitSec', 'overtimeSec', 'vcCount'],
    };
    const keys = orders[objectiveId] || orders.cost_first;
    for (const k of keys) {
      const diff = (a[k] || 0) - (b[k] || 0);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  /* ---------- Phase A: Exact within-block DP for optimal relief points & breaks ---------- */
  function solveBlockDP(blockTrips, cfg, lc, allowOt) {
    const m = blockTrips.length;
    if (!m) return { pieces: [], exact: true };

    // Precompute which boundaries i (between blockTrips[i-1] and blockTrips[i]) permit a clean handover.
    const canSplitAt = new Array(m + 1).fill(false);
    canSplitAt[0] = true;
    canSplitAt[m] = true;
    for (let i = 1; i < m; i++) {
      const tr = transferBetween(blockTrips[i - 1], blockTrips[i], cfg, false);
      // Handover allowed iff transfer is known and gap >= deadhead + minHandoverSec
      canSplitAt[i] = tr.ok && tr.handoverOk;
    }

    const dp = new Array(m + 1).fill(null);
    const prev = new Array(m + 1).fill(-1);
    const pieceAt = new Array(m + 1).fill(null);
    dp[0] = { costCents: 0, duties: 0, waitSec: 0, handovers: 0, overtimeSec: 0, vcCount: 0, costRaw: 0 };

    const addObj = (base, piece, isHandover) => {
      const costRaw = base.costRaw + piece.costRaw + (isHandover ? lc.handoverCost : 0);
      return {
        costRaw,
        costCents: toCentsInt(costRaw),
        duties: base.duties + 1,
        waitSec: base.waitSec + piece.waitSec,
        handovers: base.handovers + (isHandover ? 1 : 0),
        overtimeSec: base.overtimeSec + piece.overtimeSec,
        vcCount: base.vcCount + piece.vcCount,
      };
    };

    for (let j = 1; j <= m; j++) {
      if (!canSplitAt[j] && j < m) continue;
      for (let i = j - 1; i >= 0; i--) {
        if (!dp[i]) continue;
        // Quick pruning: span already exceeds maxDutySpanSec
        if (blockTrips[j - 1].end - blockTrips[i].start > cfg.maxDutySpanSec) break;
        const piece = buildFeasiblePiece(blockTrips.slice(i, j), cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
        if (!piece) continue;
        const cand = addObj(dp[i], piece, i > 0);
        if (!dp[j] || compareObjective(cand, dp[j], lc.objective) < 0) {
          dp[j] = cand;
          prev[j] = i;
          pieceAt[j] = piece;
        }
      }
    }

    if (!dp[m]) {
      // Fallback: if strict handover buffers blocked a split point, retry allowing splits across any known transfer
      // (will still be verified strictly against baseline by evaluate()).
      return { pieces: [], exact: false };
    }

    const pieces = [];
    let cur = m;
    while (cur > 0) {
      pieces.unshift(pieceAt[cur]);
      cur = prev[cur];
    }
    return { pieces, exact: true };
  }

  /* ---------- Hungarian minimum-cost matching on piece DAG (cross-block consolidation) ---------- */
  function mergePiecesIntoDuties(pieces, cfg, lc, allowOt) {
    const sorted = [...pieces].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
    const n = sorted.length;
    if (n <= 1) return sorted;

    // Try iterative Hungarian / greedy matching until no valid merge reduces objective!
    let cur = sorted.map((p) => ({ ...p, trips: p.trips.slice(), breaks: p.breaks.slice() }));

    if (n <= 200) {
      // Single-round exact DAG minimum-cost path cover: each edge (i -> j) combines two pieces into one duty.
      // Only create an edge if merging (i, j) is feasible AND saves strictly at least 0 (or reduces duties/cost).
      const bigPenalty = 1e12;
      const costMat = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
      const mergedCache = new Map();

      const scaleDuty = lc.objective === 'cost_first'
        ? Math.max(100000, Math.round(lc.hourlyRate * 100 * 4))
        : 1e9;

      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = cur[i], b = cur[j];
          if (a.end > b.start) continue;
          const tr = transferBetween(a.trips[a.trips.length - 1], b.trips[0], cfg, true);
          if (!tr.ok) continue;
          const mergedTrips = [...a.trips, ...b.trips];
          if (mergedTrips[mergedTrips.length - 1].end - mergedTrips[0].start > cfg.maxDutySpanSec) continue;
          const merged = buildFeasiblePiece(mergedTrips, cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
          if (!merged) continue;

          const deltaCostCents = merged.costCents - (a.costCents + b.costCents);
          const deltaWaitSec = merged.waitSec - (a.waitSec + b.waitSec);
          const deltaOtSec = merged.overtimeSec - (a.overtimeSec + b.overtimeSec);
          // Only allow edges that don't make cost dramatically worse when cost_first is chosen.
          let edgeScore;
          if (lc.objective === 'duties_first') {
            edgeScore = -1e9 + deltaCostCents * 100 + deltaWaitSec;
          } else if (lc.objective === 'idle_first') {
            edgeScore = deltaWaitSec * 10000 + deltaCostCents * 10 - 1e6;
          } else if (lc.objective === 'handovers_first') {
            // Combining pieces on the SAME block removes a handover!
            const removesHo = a.lastBlock && a.lastBlock === b.firstBlock ? -1e9 : 0;
            edgeScore = removesHo - 1e7 + deltaCostCents * 10 + deltaWaitSec;
          } else {
            // cost_first: saving a duty saves fixedDutyCost + any idle reduction, balanced against added travel/ot
            edgeScore = deltaCostCents * 1000 - scaleDuty + deltaWaitSec + deltaOtSec;
          }
          costMat[i][j] = edgeScore;
          mergedCache.set(i + ':' + j, merged);
        }
      }

      // Run Hungarian on n x (2n) where columns n..2n-1 are dummy "end duty here" with cost 0.
      const mCols = 2 * n;
      const u = new Float64Array(n + 1);
      const v = new Float64Array(mCols + 1);
      const owner = new Int32Array(mCols + 1);
      const via = new Int32Array(mCols + 1);
      let okHungarian = true;
      for (let row = 1; row <= n; row++) {
        owner[0] = row;
        const seen = new Uint8Array(mCols + 1);
        const slack = new Float64Array(mCols + 1).fill(Infinity);
        let col = 0;
        let guard = 0;
        do {
          if (++guard > mCols + 5) { okHungarian = false; break; }
          seen[col] = 1;
          const i = owner[col];
          let delta = Infinity;
          let next = 0;
          for (let j = 1; j <= mCols; j++) {
            if (seen[j]) continue;
            const entry = j <= n ? costMat[i - 1][j - 1] : 0;
            const d = (entry === Infinity ? bigPenalty : entry) - u[i] - v[j];
            if (d < slack[j]) { slack[j] = d; via[j] = col; }
            if (slack[j] < delta) { delta = slack[j]; next = j; }
          }
          if (!Number.isFinite(delta) || next === 0) { okHungarian = false; break; }
          for (let j = 0; j <= mCols; j++) {
            if (seen[j]) { u[owner[j]] += delta; v[j] -= delta; }
            else slack[j] -= delta;
          }
          col = next;
        } while (owner[col]);
        if (!okHungarian) break;
        while (col) { owner[col] = owner[via[col]]; col = via[col]; }
      }

      if (okHungarian) {
        const succ = new Map();
        const hasPred = new Set();
        for (let j = 1; j <= n; j++) {
          if (owner[j]) {
            const i = owner[j] - 1;
            const to = j - 1;
            if (costMat[i][to] < Infinity && mergedCache.has(i + ':' + to)) {
              succ.set(i, to);
              hasPred.add(to);
            }
          }
        }
        // Build chains, verifying every full chain is feasible under buildFeasiblePiece!
        const out = [];
        for (let i = 0; i < n; i++) {
          if (hasPred.has(i)) continue;
          let acc = cur[i];
          let k = succ.get(i);
          while (k !== undefined) {
            const nextPiece = cur[k];
            const combined = buildFeasiblePiece([...acc.trips, ...nextPiece.trips], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
            if (combined) {
              acc = combined;
            } else {
              out.push(acc);
              acc = nextPiece;
            }
            k = succ.get(k);
          }
          out.push(acc);
        }
        cur = out;
      }
    }

    // Deterministic greedy consolidation pass (catches multi-hop merges & handles > 200 pieces cleanly).
    let improved = true;
    let passes = 0;
    while (improved && passes < 40) {
      improved = false;
      passes++;
      cur.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
      let bestMove = null;
      for (let i = 0; i < cur.length; i++) {
        for (let j = i + 1; j < cur.length; j++) {
          const a = cur[i], b = cur[j];
          if (a.end > b.start) continue;
          const tr = transferBetween(a.trips[a.trips.length - 1], b.trips[0], cfg, true);
          if (!tr.ok) continue;
          if (b.end - a.start > cfg.maxDutySpanSec) continue;
          const merged = buildFeasiblePiece([...a.trips, ...b.trips], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
          if (!merged) continue;
          const beforeObj = {
            costCents: toCentsInt(a.costRaw + b.costRaw),
            duties: 2,
            waitSec: a.waitSec + b.waitSec,
            handovers: a.lastBlock && a.lastBlock === b.firstBlock ? 1 : 0,
            overtimeSec: a.overtimeSec + b.overtimeSec,
            vcCount: a.vcCount + b.vcCount,
          };
          const afterObj = {
            costCents: merged.costCents,
            duties: 1,
            waitSec: merged.waitSec,
            handovers: 0,
            overtimeSec: merged.overtimeSec,
            vcCount: merged.vcCount,
          };
          if (compareObjective(afterObj, beforeObj, lc.objective) < 0) {
            if (!bestMove || compareObjective(afterObj, bestMove.afterObj, lc.objective) < 0) {
              bestMove = { i, j, merged, afterObj };
            }
          }
        }
      }
      if (bestMove) {
        const next = [];
        for (let k = 0; k < cur.length; k++) {
          if (k === bestMove.i) next.push(bestMove.merged);
          else if (k !== bestMove.j) next.push(cur[k]);
        }
        cur = next;
        improved = true;
      }
    }

    return cur;
  }

  // Split long pieces into balanced sub-pieces at clean handover-eligible gaps (for cross-block flexibility).
  function splitPiecesForMatching(pieces, cfg, lc, targetPieceSec, allowOt) {
    const out = [];
    for (const p of pieces) {
      if (p.trips.length < 2 || p.paidWorkSec <= targetPieceSec) {
        out.push(p);
        continue;
      }
      // Find a clean handover-eligible split near targetPieceSec or midpoint.
      let bestIdx = -1;
      let bestDist = Infinity;
      let acc = 0;
      const aim = Math.min(targetPieceSec, p.drivingSec / 2);
      for (let i = 0; i < p.trips.length - 1; i++) {
        acc += Math.max(0, p.trips[i].end - p.trips[i].start);
        const tr = transferBetween(p.trips[i], p.trips[i + 1], cfg, false);
        if (!tr.ok || !tr.handoverOk) continue;
        const d = Math.abs(acc - aim);
        if (d < bestDist) { bestDist = d; bestIdx = i + 1; }
      }
      if (bestIdx <= 0) {
        out.push(p);
        continue;
      }
      const left = buildFeasiblePiece(p.trips.slice(0, bestIdx), cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
      const right = buildFeasiblePiece(p.trips.slice(bestIdx), cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
      if (left && right) {
        out.push(left, right);
      } else {
        out.push(p);
      }
    }
    return out;
  }

  /* ---------- Assemble candidate DutiesCore state respecting locks & prior-day rest ---------- */
  function assembleState({ pieces, lockedDrivers, lockedAssignments, lockedBreaks, unassignedReasons, dayInfo, cfg }) {
    const state = DC.emptyState(dayInfo ? dayInfo.day : 0);
    const usedIds = new Set();
    let breakSeq = 1;

    // Restore locked manual-break drivers first
    for (const d of lockedDrivers) {
      state.drivers.push({ ...d });
      usedIds.add(d.id);
    }
    Object.assign(state.assignments, lockedAssignments);
    for (const b of lockedBreaks) {
      state.breaks.push({ ...b });
      const m = /^BRK-(\d+)$/.exec(b.id || '');
      if (m) breakSeq = Math.max(breakSeq, Number(m[1]) + 1);
    }
    Object.assign(state.unassignedReasons, unassignedReasons);

    // Order pieces deterministically
    const sorted = [...pieces].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));

    // Match pieces to driver IDs while respecting priorDutyEndByDriver rest rules if present.
    const prior = cfg.priorDutyEndByDriver || {};
    const priorIds = Object.keys(prior).filter((id) => !usedIds.has(id) && Number.isFinite(Number(prior[id]))).sort(compareId);
    const remainingPrior = [...priorIds];

    const pickDriverId = (piece) => {
      if (remainingPrior.length) {
        for (let i = 0; i < remainingPrior.length; i++) {
          const cid = remainingPrior[i];
          const restSec = (piece.start + DAY) - Number(prior[cid]);
          if (restSec >= cfg.minRestSec) {
            remainingPrior.splice(i, 1);
            usedIds.add(cid);
            return cid;
          }
        }
      }
      const prefix = String(cfg.prefix || 'D').trim() || 'D';
      for (let n = 1; ; n++) {
        const cand = prefix + n;
        if (!usedIds.has(cand) && !Object.prototype.hasOwnProperty.call(prior, cand)) {
          usedIds.add(cand);
          return cand;
        }
      }
    };

    for (const p of sorted) {
      const id = pickDriverId(p);
      state.drivers.push({ id, label: 'Driver ' + (id.replace(/^\D+/, '') || id) });
      for (const t of p.trips) {
        state.assignments[t.id] = id;
        delete state.unassignedReasons[t.id];
      }
      for (const b of p.breaks) {
        state.breaks.push({ ...b, id: 'BRK-' + (breakSeq++), driverId: id });
      }
    }

    state.nextBreakSeq = breakSeq;
    return state;
  }

  /* ---------- Objective vector for full evaluated plan ---------- */
  function planObjective(evalData, laborCost) {
    return {
      coveredTrips: evalData.stats.coveredTrips,
      conflictCount: evalData.stats.conflictCount,
      unknownTransferCount: evalData.stats.unknownTransferCount,
      assumptionNoticeCount: evalData.stats.assumptionNoticeCount,
      costCents: laborCost.totalCostCents,
      duties: evalData.stats.driverCount,
      waitSec: evalData.stats.totalWaitSec,
      handovers: evalData.stats.handoverCount,
      overtimeSec: laborCost.totalOvertimeSec,
      vcCount: evalData.stats.vehicleChangeCount,
    };
  }

  function isStrictlyBetterPlan(candEval, candCost, baseEval, baseCost, objectiveId, allowVc) {
    if (!candEval.stats.coverageInvariantOk) return false;
    // Never lose eligible trip coverage
    if (candEval.stats.coveredTrips < baseEval.stats.coveredTrips) return false;
    // Never introduce conflicts, unknown transfers, or rule violations
    if (candEval.stats.conflictCount > baseEval.stats.conflictCount) return false;
    if (candEval.stats.unknownTransferCount > baseEval.stats.unknownTransferCount) return false;
    if (candEval.stats.assumptionNoticeCount > baseEval.stats.assumptionNoticeCount) return false;
    // Never add vehicle changes when cross-block changes are disallowed
    if (!allowVc && candEval.stats.vehicleChangeCount > baseEval.stats.vehicleChangeCount) return false;
    // Prevent degenerate 1-trip-per-driver explosions (unless baseline itself was naive)
    if (candEval.stats.isNaiveOnePerTrip && !baseEval.stats.isNaiveOnePerTrip) return false;
    // Never accept a huge duty-count blowup when optimizing to reduce cost/duties/idle/handovers
    if (objectiveId !== 'idle_first' && candEval.stats.driverCount > baseEval.stats.driverCount) return false;

    // Strictly improving safety/coverage wins immediately
    if (candEval.stats.coveredTrips > baseEval.stats.coveredTrips) return true;
    if (candEval.stats.conflictCount < baseEval.stats.conflictCount) return true;
    if (candEval.stats.unknownTransferCount < baseEval.stats.unknownTransferCount) return true;
    if (candEval.stats.assumptionNoticeCount < baseEval.stats.assumptionNoticeCount) return true;

    const cObj = planObjective(candEval, candCost);
    const bObj = planObjective(baseEval, baseCost);
    return compareObjective(cObj, bObj, objectiveId) < 0;
  }

  /* ---------- Cross-block spell builder + Hungarian pairing (minimizes duties, idle, cost & handovers) ---------- */
  function buildBlockSpells(blockTrips, cfg, maxSpellDriveSec) {
    const m = blockTrips.length;
    if (!m) return [];
    const spells = [];
    let start = 0;
    while (start < m) {
      let bestEnd = start;
      let drive = Math.max(0, blockTrips[start].end - blockTrips[start].start);
      let curDrive = drive;
      for (let end = start; end < m; end++) {
        if (end > start) {
          const tr = transferBetween(blockTrips[end - 1], blockTrips[end], cfg, false);
          if (!tr.ok) break; // must stay on known transfers
          const d = Math.max(0, blockTrips[end].end - blockTrips[end].start);
          if (curDrive + d > maxSpellDriveSec) break;
          if (blockTrips[end].end - blockTrips[start].start > cfg.maxDutySpanSec) break;
          curDrive += d;
        }
        // Prefer ending at a handover-eligible boundary (or end of block)
        if (end === m - 1) {
          bestEnd = end;
        } else {
          const outTr = transferBetween(blockTrips[end], blockTrips[end + 1], cfg, false);
          if (outTr.ok && outTr.handoverOk) bestEnd = end;
        }
      }
      spells.push(blockTrips.slice(start, bestEnd + 1));
      start = bestEnd + 1;
    }
    return spells;
  }

  function buildConsolidatedCrossBlock(byBlock, blockKeys, cfg, lc, maxSpellDriveSec, allowOt) {
    // 1. Cut each vehicle block into clean single-vehicle spells (0 internal vehicle changes)
    const rawSpells = [];
    for (const bk of blockKeys) {
      const list = byBlock.get(bk).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      const spList = buildBlockSpells(list, cfg, Math.min(maxSpellDriveSec, cfg.maxContinuousSec));
      for (const trips of spList) {
        const piece = buildFeasiblePiece(trips, cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
        if (piece) rawSpells.push(piece);
        else {
          // If a spell exceeds breakAfterSec without a gap inside, split it cleanly into 1-trip safe pieces?
          // Better: split at midpoint handover boundary.
          const sub = solveBlockDP(trips, cfg, lc, allowOt);
          if (sub.exact) rawSpells.push(...sub.pieces);
          else rawSpells.push(...trips.map((t) => buildFeasiblePiece([t], cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt })).filter(Boolean));
        }
      }
    }

    // 2. Run Hungarian minimum-cost matching on spells with tight-gap cost preference!
    rawSpells.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
    const n = rawSpells.length;
    let cur = rawSpells;

    if (n > 1 && n <= 220) {
      const bigPenalty = 1e13;
      const costMat = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
      const mergedCache = new Map();
      const dutySavingWeight = lc.objective === 'cost_first' ? 500000 : 1e9;

      for (let i = 0; i < n; i++) {
        const a = cur[i];
        for (let j = i + 1; j < n; j++) {
          const b = cur[j];
          if (a.end > b.start) continue;
          if (b.end - a.start > cfg.maxDutySpanSec) continue;
          const tr = transferBetween(a.trips[a.trips.length - 1], b.trips[0], cfg, true);
          if (!tr.ok) continue;
          const mergedTrips = [...a.trips, ...b.trips];
          const merged = buildFeasiblePiece(mergedTrips, cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
          if (!merged) continue;
          // Score favors saving a duty, minimizing added paid wait (tight break gap!), same block, and lowest labor cost
          const deltaWaitSec = merged.waitSec - (a.waitSec + b.waitSec);
          const deltaCostCents = merged.costCents - (a.costCents + b.costCents);
          const sameBlockBonus = a.lastBlock && a.lastBlock === b.firstBlock ? -5000 : 0;
          const sameStopBonus = a.lastStopId === b.firstStopId ? -1000 : 0;
          // Reject excessively long idle waits (> 90 min dead sit) under cost_first
          if (lc.objective === 'cost_first' && deltaWaitSec > 5400) continue;
          costMat[i][j] = -dutySavingWeight + deltaCostCents * 100 + deltaWaitSec * 10 + sameBlockBonus + sameStopBonus;
          mergedCache.set(i + ':' + j, merged);
        }
      }

      const mCols = 2 * n;
      const u = new Float64Array(n + 1);
      const v = new Float64Array(mCols + 1);
      const owner = new Int32Array(mCols + 1);
      const via = new Int32Array(mCols + 1);
      let okH = true;
      for (let row = 1; row <= n; row++) {
        owner[0] = row;
        const seen = new Uint8Array(mCols + 1);
        const slack = new Float64Array(mCols + 1).fill(Infinity);
        let col = 0, guard = 0;
        do {
          if (++guard > mCols + 5) { okH = false; break; }
          seen[col] = 1;
          const i = owner[col];
          let delta = Infinity, next = 0;
          for (let j = 1; j <= mCols; j++) {
            if (seen[j]) continue;
            const entry = j <= n ? costMat[i - 1][j - 1] : 0;
            const d = (entry === Infinity ? bigPenalty : entry) - u[i] - v[j];
            if (d < slack[j]) { slack[j] = d; via[j] = col; }
            if (slack[j] < delta) { delta = slack[j]; next = j; }
          }
          if (!Number.isFinite(delta) || next === 0) { okH = false; break; }
          for (let j = 0; j <= mCols; j++) {
            if (seen[j]) { u[owner[j]] += delta; v[j] -= delta; }
            else slack[j] -= delta;
          }
          col = next;
        } while (owner[col]);
        if (!okH) break;
        while (col) { owner[col] = owner[via[col]]; col = via[col]; }
      }

      if (okH) {
        const succ = new Map();
        const hasPred = new Set();
        for (let j = 1; j <= n; j++) {
          if (owner[j]) {
            const i = owner[j] - 1, to = j - 1;
            if (costMat[i][to] < Infinity && mergedCache.has(i + ':' + to)) {
              succ.set(i, to);
              hasPred.add(to);
            }
          }
        }
        const out = [];
        for (let i = 0; i < n; i++) {
          if (hasPred.has(i)) continue;
          let acc = cur[i];
          let k = succ.get(i);
          while (k !== undefined) {
            const nxt = cur[k];
            const comb = buildFeasiblePiece([...acc.trips, ...nxt.trips], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
            if (comb) acc = comb;
            else { out.push(acc); acc = nxt; }
            k = succ.get(k);
          }
          out.push(acc);
        }
        cur = out;
      }
    }

    // 3. Final deterministic tight-gap residual merge (absorb short tail spells where feasible)
    cur.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
    let changed = true, passes = 0;
    while (changed && passes < 40) {
      changed = false; passes++;
      let best = null;
      for (let i = 0; i < cur.length; i++) {
        for (let j = i + 1; j < cur.length; j++) {
          const a = cur[i], b = cur[j];
          if (a.end > b.start || b.end - a.start > cfg.maxDutySpanSec) continue;
          const tr = transferBetween(a.trips[a.trips.length - 1], b.trips[0], cfg, true);
          if (!tr.ok) continue;
          const comb = buildFeasiblePiece([...a.trips, ...b.trips], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
          if (!comb) continue;
          const dw = comb.waitSec - (a.waitSec + b.waitSec);
          if (lc.objective === 'cost_first' && dw > 3600) continue;
          const score = dw * 100 + (comb.costCents - (a.costCents + b.costCents)) * 10 + (a.lastBlock === b.firstBlock ? -1000 : 0);
          if (!best || score < best.score) best = { i, j, comb, score };
        }
      }
      if (best) {
        cur = cur.filter((_, k) => k !== best.j).map((x, k) => (k === best.i ? best.comb : x));
        changed = true;
      }
    }
    return cur;
  }

  /* ---------- Side-by-side comparison table builder ---------- */
  function pctChange(before, after) {
    if (!Number.isFinite(before) || !Number.isFinite(after)) return null;
    if (Math.abs(before) < 1e-12) return Math.abs(after) < 1e-12 ? 0 : null;
    return Math.round(((after - before) / Math.abs(before)) * 1000) / 10;
  }

  function buildComparison(beforeEval, afterEval, rawLaborCfg = {}, rawDutyCfg = {}) {
    const dutyCfg = DC.normalizeConfig(rawDutyCfg || (beforeEval && beforeEval.config));
    const lc = normalizeLaborConfig(rawLaborCfg, dutyCfg);
    const costBefore = computeLaborCost(beforeEval, lc, dutyCfg);
    const costAfter = computeLaborCost(afterEval, lc, dutyCfg);
    const arithBefore = verifyArithmetic(beforeEval, costBefore, dutyCfg, lc);
    const arithAfter = verifyArithmetic(afterEval, costAfter, dutyCfg, lc);
    const auditBefore = auditPlan(beforeEval);
    const auditAfter = auditPlan(afterEval);

    const bSt = beforeEval.stats;
    const aSt = afterEval.stats;
    const row = (key, label, unit, before, after, betterWhen = 'lower') => ({
      key,
      label,
      unit,
      before,
      after,
      delta: Number.isFinite(before) && Number.isFinite(after) ? Math.round((after - before) * 100) / 100 : null,
      deltaPct: pctChange(before, after),
      betterWhen,
    });

    const bPaidH = Math.round((bSt.totalPaidWorkSec / 3600) * 100) / 100;
    const aPaidH = Math.round((aSt.totalPaidWorkSec / 3600) * 100) / 100;
    const bIdleMin = Math.round((bSt.totalWaitSec / 60) * 10) / 10;
    const aIdleMin = Math.round((aSt.totalWaitSec / 60) * 10) / 10;
    const bBrkMin = Math.round((bSt.totalBreakSec / 60) * 10) / 10;
    const aBrkMin = Math.round((aSt.totalBreakSec / 60) * 10) / 10;
    const bOtH = Math.round((costBefore.totalOvertimeSec / 3600) * 100) / 100;
    const aOtH = Math.round((costAfter.totalOvertimeSec / 3600) * 100) / 100;
    const bDriveH = Math.round((bSt.totalDrivingSec / 3600) * 100) / 100;
    const aDriveH = Math.round((aSt.totalDrivingSec / 3600) * 100) / 100;

    const rows = [
      row('duties', 'Active duties', 'duties', bSt.driverCount, aSt.driverCount, 'lower'),
      row('coverage', 'Covered trips (of ' + bSt.eligibleTrips + ')', 'trips', bSt.coveredTrips, aSt.coveredTrips, 'higher'),
      row('coverage_pct', 'Trip coverage', '%', bSt.coveragePct, aSt.coveragePct, 'higher'),
      row('paid_hours', 'Paid hours', 'h', bPaidH, aPaidH, 'lower'),
      row('driving_hours', 'Driving hours (fixed work)', 'h', bDriveH, aDriveH, 'neutral'),
      row('idle_min', 'Paid idle / wait time', 'min', bIdleMin, aIdleMin, 'lower'),
      row('break_min', 'Break time (' + (dutyCfg.breaksPaid ? 'paid' : 'unpaid') + ')', 'min', bBrkMin, aBrkMin, 'neutral'),
      row('break_count', 'Break count', 'breaks', bSt.breakCount, aSt.breakCount, 'neutral'),
      row('handovers', 'Driver handovers (same block)', 'handovers', bSt.handoverCount, aSt.handoverCount, 'lower'),
      row('vehicle_changes', 'Vehicle changes (cross-block)', 'swaps', bSt.vehicleChangeCount, aSt.vehicleChangeCount, 'lower'),
      row('overtime_hours', 'Overtime hours (>' + lc.overtimeThresholdMin + 'm/duty)', 'h', bOtH, aOtH, 'lower'),
      row('conflicts', 'Hard conflicts', 'conflicts', bSt.conflictCount, aSt.conflictCount, 'lower'),
      row('unknown_transfers', 'Unresolved transfers', 'unknown', bSt.unknownTransferCount, aSt.unknownTransferCount, 'lower'),
      row('rule_warnings', 'Rule warnings (planning)', 'warnings', bSt.assumptionNoticeCount, aSt.assumptionNoticeCount, 'lower'),
      row('labor_cost', 'Total modeled labor cost', lc.currency, costBefore.totalCost, costAfter.totalCost, 'lower'),
    ];

    return {
      rows,
      laborConfig: lc,
      dutyConfig: dutyCfg,
      costBefore,
      costAfter,
      costDelta: roundCents(costAfter.totalCost - costBefore.totalCost),
      costDeltaPct: pctChange(costBefore.totalCost, costAfter.totalCost),
      arithmeticBefore: arithBefore,
      arithmeticAfter: arithAfter,
      arithmeticOk: arithBefore.ok && arithAfter.ok,
      auditBefore,
      auditAfter,
    };
  }

  /* ---------- Main entrypoint: optimizeDuties ---------- */
  function optimizeDuties({ dayInfo, baselineState, dutyConfig = {}, laborConfig = {}, options = {} }) {
    const t0 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();
    const cfg = DC.normalizeConfig(dutyConfig);
    const lc = normalizeLaborConfig(laborConfig, cfg);
    const allowVc = options.allowVehicleChanges !== undefined ? Boolean(options.allowVehicleChanges) : lc.allowVehicleChanges;
    const allowOt = options.allowOvertime !== undefined ? Boolean(options.allowOvertime) : lc.allowOvertime;
    const preserveManualBreaks = options.preserveManualBreaks !== undefined ? Boolean(options.preserveManualBreaks) : lc.preserveManualBreaks;
    const baseState = DC.cloneState(baselineState || DC.emptyState(dayInfo ? dayInfo.day : 0));

    // Effective config used for BOTH baseline & proposal evaluation (identical inputs & rates!)
    const evalCfg = { ...cfg, allowVehicleChanges: allowVc };
    const baseEval = DC.evaluate(baseState, dayInfo, evalCfg);
    const baseCost = computeLaborCost(baseEval, lc, evalCfg);
    const baseAudit = auditPlan(baseEval);
    const { eligible } = DC.extractRuns(dayInfo);

    // Partition locked manual-break drivers vs optimizable trips
    const lockedDriverIds = new Set();
    const lockedDrivers = [];
    const lockedAssignments = {};
    const lockedBreaks = [];
    if (preserveManualBreaks) {
      for (const b of baseState.breaks || []) {
        if (!b.auto && b.driverId) lockedDriverIds.add(b.driverId);
      }
      for (const d of baseState.drivers || []) {
        if (lockedDriverIds.has(d.id)) lockedDrivers.push({ ...d });
      }
      for (const [tid, did] of Object.entries(baseState.assignments || {})) {
        if (lockedDriverIds.has(did)) lockedAssignments[tid] = did;
      }
      for (const b of baseState.breaks || []) {
        if (lockedDriverIds.has(b.driverId)) lockedBreaks.push({ ...b });
      }
    }

    const unassignedReasons = {};
    const byBlock = new Map();
    for (const r of eligible) {
      if (Object.prototype.hasOwnProperty.call(lockedAssignments, r.id)) continue;
      if (r.frequency) {
        unassignedReasons[r.id] = 'frequency_trip';
        continue;
      }
      if (!Number.isFinite(r.start) || !Number.isFinite(r.end) || r.end < r.start) {
        unassignedReasons[r.id] = 'invalid_times';
        continue;
      }
      if (!r.block && !cfg.includeUnblocked) {
        unassignedReasons[r.id] = 'no_vehicle_block';
        continue;
      }
      const key = r.block || '__UNBLOCKED__';
      if (!byBlock.has(key)) byBlock.set(key, []);
      byBlock.get(key).push(r);
    }

    const blockKeys = [...byBlock.keys()].sort((a, b) => {
      if (a === '__UNBLOCKED__') return 1;
      if (b === '__UNBLOCKED__') return -1;
      return compareId(a, b);
    });

    const notes = [];
    const candidates = [];

    // Helper to test & register a candidate state
    const tryCandidate = (strategy, pieces) => {
      if (!pieces || !pieces.length) return;
      const st = assembleState({ pieces, lockedDrivers, lockedAssignments, lockedBreaks, unassignedReasons, dayInfo, cfg: evalCfg });
      const ev = DC.evaluate(st, dayInfo, evalCfg);
      const cost = computeLaborCost(ev, lc, evalCfg);
      candidates.push({ strategy, state: st, evalData: ev, cost });
    };

    // Candidate 1: Exact within-block DP (no cross-block vehicle changes)
    const dpPieces = [];
    let dpAllExact = true;
    for (const bk of blockKeys) {
      const list = byBlock.get(bk).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      const res = solveBlockDP(list, evalCfg, lc, allowOt);
      if (res.exact) {
        dpPieces.push(...res.pieces);
      } else {
        dpAllExact = false;
        // Fallback for this block: keep baseline segments if feasible or split per unknown/infeasible gap
        const subDay = { day: dayInfo ? dayInfo.day : 0, vehicles: [{ block: bk === '__UNBLOCKED__' ? '' : bk, runs: list }], unassigned: [] };
        const fbState = DC.generateDuties(subDay, { ...evalCfg, allowVehicleChanges: false });
        const fbEval = DC.evaluate(fbState, subDay, { ...evalCfg, allowVehicleChanges: false });
        for (const d of fbEval.duties) {
          if (!d.trips.length) continue;
          dpPieces.push({
            trips: d.trips.slice(),
            breaks: d.breaks.map((b) => ({ start: b.start, end: b.end, stopId: b.stopId, blockId: b.blockId, label: b.label, auto: true })),
            start: d.trips[0].start,
            end: d.trips[d.trips.length - 1].end,
            firstStopId: d.trips[0].firstStopId,
            lastStopId: d.trips[d.trips.length - 1].lastStopId,
            firstBlock: d.trips[0].block || '',
            lastBlock: d.trips[d.trips.length - 1].block || '',
            drivingSec: d.drivingSec,
            vehicleDeadheadSec: d.vehicleDeadheadSec,
            driverTravelSec: d.driverTravelSec,
            waitSec: d.waitSec,
            breakSec: d.breakSec,
            paidWorkSec: d.paidWorkSec,
            spanSec: d.spanSec,
            overtimeSec: Math.max(0, d.paidWorkSec - lc.overtimeThresholdSec),
            vcCount: 0,
            costRaw: (d.paidWorkSec / 3600) * lc.hourlyRate + (Math.max(0, d.paidWorkSec - lc.overtimeThresholdSec) / 3600) * lc.hourlyRate * (lc.overtimeMultiplier - 1) + lc.fixedDutyCost,
            costCents: toCentsInt((d.paidWorkSec / 3600) * lc.hourlyRate + (Math.max(0, d.paidWorkSec - lc.overtimeThresholdSec) / 3600) * lc.hourlyRate * (lc.overtimeMultiplier - 1) + lc.fixedDutyCost),
          });
        }
      }
    }
    if (dpPieces.length) {
      tryCandidate(dpAllExact ? 'within_block_dp' : 'within_block_dp_partial', dpPieces);
    }

    // Candidate 1b: Within-block DP minimizing duties first (prevents pure-cost DP from hiding a lower-duty feasible plan)
    if (lc.objective !== 'duties_first') {
      const dpDutyPieces = [];
      let dpDutyAllExact = true;
      const dutyLc = { ...lc, objective: 'duties_first' };
      for (const bk of blockKeys) {
        const list = byBlock.get(bk).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
        const res = solveBlockDP(list, evalCfg, dutyLc, allowOt);
        if (res.exact) dpDutyPieces.push(...res.pieces);
        else { dpDutyAllExact = false; break; }
      }
      if (dpDutyAllExact && dpDutyPieces.length) {
        tryCandidate('within_block_dp_duties', dpDutyPieces);
      }
    }

    // Candidate 2 & 3: Cross-block consolidation (ONLY when allowVehicleChanges is enabled!)
    if (allowVc && dpPieces.length > 1) {
      const mergedA = mergePiecesIntoDuties(dpPieces, evalCfg, lc, allowOt);
      tryCandidate('cross_block_hungarian', mergedA);

      // Also try midpoint-split pieces (gives peak/split-shift flexibility across blocks)
      const halfPieces = splitPiecesForMatching(dpPieces, evalCfg, lc, Math.round(cfg.maxWorkingTimeSec * 0.6), allowOt);
      if (halfPieces.length !== dpPieces.length) {
        const mergedB = mergePiecesIntoDuties(halfPieces, evalCfg, lc, allowOt);
        tryCandidate('cross_block_split_hungarian', mergedB);
      }

      // Candidates 4+: Deterministic spell-based Hungarian matching across block-cut durations
      for (const targetMin of [180, 210, 240, 270]) {
        const targetSec = targetMin * 60;
        if (targetSec > cfg.maxContinuousSec + 1800) continue;
        const consolidated = buildConsolidatedCrossBlock(byBlock, blockKeys, evalCfg, lc, targetSec, allowOt);
        tryCandidate('cross_block_spells_' + targetMin + 'm', consolidated);
      }
    }

    // Pick best strictly improving feasible candidate
    let best = null;
    for (const cand of candidates) {
      if (!isStrictlyBetterPlan(cand.evalData, cand.cost, baseEval, baseCost, lc.objective, allowVc)) continue;
      if (!best || isStrictlyBetterPlan(cand.evalData, cand.cost, best.evalData, best.cost, lc.objective, allowVc)) {
        best = cand;
      }
    }

    if (baseAudit.hardInvalid) {
      notes.push('Baseline has hard conflict(s) or broken coverage — flagged for review.');
    }
    if (baseAudit.hasUnresolvedTransfers) {
      notes.push('Baseline has ' + baseEval.stats.unknownTransferCount + ' unresolved different-stop transfer(s). The optimizer never assumes zero for missing transfers.');
    }
    if (baseAudit.hasUnknownRest) {
      notes.push(baseEval.stats.unknownRestCount + ' duty/duties lack previous-day duty end time — daily rest remains flagged unknown.');
    }
    if (lockedDriverIds.size > 0) {
      notes.push('Preserved ' + lockedDriverIds.size + ' driver duty/duties containing manual break(s).');
    }
    if (!dpAllExact) {
      notes.push('One or more blocks lacked fully feasible DP split boundaries (e.g., unknown transfer, tight handover, or trip longer than limit); kept safe fallback partition.');
    }

    const improved = Boolean(best);
    const chosenState = improved ? best.state : DC.cloneState(baseState);
    const chosenEval = improved ? best.evalData : baseEval;
    const chosenStrategy = improved ? best.strategy : 'kept_baseline';
    if (!improved) {
      let msg = 'No feasible improvement found under the active rules, transfers, and objective. Existing plan is kept unchanged.';
      if (!allowVc && baseAudit.hasRuleViolations) {
        msg += ' Tip: when single-block turnarounds are shorter than the configured break duration, enabling cross-block vehicle changes (known transfers only) may allow breaks during terminal relief.';
      }
      notes.push(msg);
    } else {
      notes.push('Proposal generated via "' + chosenStrategy + '". Review before applying — nothing is applied automatically.');
    }

    const comparison = buildComparison(baseEval, chosenEval, lc, evalCfg);
    const t1 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

    return {
      ok: true,
      improved,
      feasibleToApply: improved && comparison.arithmeticOk,
      status: improved ? 'improved' : 'no_improvement',
      strategy: chosenStrategy,
      durationMs: Math.round((t1 - t0) * 100) / 100,
      baselineState: baseState,
      proposalState: chosenState,
      baselineEval: baseEval,
      proposalEval: chosenEval,
      comparison,
      notes,
      allowVehicleChanges: allowVc,
      allowOvertime: allowOt,
      preserveManualBreaks,
      evaluatedCandidates: candidates.map((c) => ({
        strategy: c.strategy,
        duties: c.evalData.stats.driverCount,
        cost: c.cost.totalCost,
        waitMin: Math.round((c.evalData.stats.totalWaitSec / 60) * 10) / 10,
        handovers: c.evalData.stats.handoverCount,
        conflicts: c.evalData.stats.conflictCount,
        unknownTransfers: c.evalData.stats.unknownTransferCount,
        ruleWarnings: c.evalData.stats.assumptionNoticeCount,
        feasibleImprovement: isStrictlyBetterPlan(c.evalData, c.cost, baseEval, baseCost, lc.objective, allowVc),
      })),
    };
  }

  return Object.freeze({
    ALLOWED_CURRENCIES,
    OBJECTIVES,
    DEFAULT_LABOR_CONFIG,
    roundCents,
    normalizeLaborConfig,
    computeLaborCost,
    verifyArithmetic,
    auditPlan,
    buildComparison,
    buildFeasiblePiece,
    solveBlockDP,
    optimizeDuties,
  });
}));
