/* CrewOptimizer: deterministic crew duty optimizer, labor cost model & independent arithmetic verifier (P15.5).
   No DOM, no network, no browser storage.

   Safety & determinism invariants:
   - Never mutates GTFS feeds, vehicle blocks (block_id), service dates, or baseline duty state.
   - Never assumes zero transfer time for different stops; never uses unknown/rejected transfers.
   - Preserves configured break rules, continuous driving limits, working time, span, rest history,
     handover buffers, and vehicle vs driver travel semantics.
   - Covers every eligible trip exactly once (preserving unassigned/frequency reasons).
   - Keeps operator labor cost strictly separate from vehicle operating costs (no double counting).
   - Models base paid hours (driving, vehicle deadhead, driver travel, paid/unpaid waiting, paid/unpaid breaks),
     minimum paid hours guarantee top-up per duty, fixed duty cost, overtime premium above threshold,
     and handover cost — strictly without double counting overtime base or guarantee hours.
   - Uses explicit €45/paid hour simulation scenario when no custom rate exists.
   - Never auto-applies; keeps a feasible baseline when no cheaper valid plan is found.
   - Explicitly distinguishes necessary corrections to invalid baselines from cost savings.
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
    minPaidHoursPerDuty: 0,
    waitPaid: true,
    overtimeThresholdMin: 480,
    overtimeMultiplier: 1.5,
    fixedDutyCost: 0,
    handoverCost: 0,
    isTestScenario: true,
    rateLabel: '€45/paid hour test scenario (simulation, not actual wages)',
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

  function parseBoundedNum(raw, def, min, max, decimals = 4) {
    if (raw === undefined || raw === null || String(raw).trim() === '') return def;
    const n = Number(String(raw).replace(',', '.'));
    if (!Number.isFinite(n) || n < min || n > max) return def;
    const f = Math.pow(10, decimals);
    return Math.round(n * f) / f;
  }

  function normalizeLaborConfig(raw = {}, rawDutyCfg = {}) {
    const dutyCfg = DC.normalizeConfig(rawDutyCfg);
    const r = raw && typeof raw === 'object' ? raw : {};
    const currencyRaw = typeof r.currency === 'string' ? r.currency.trim().toUpperCase() : DEFAULT_LABOR_CONFIG.currency;
    const currency = ALLOWED_CURRENCIES.includes(currencyRaw) ? currencyRaw : DEFAULT_LABOR_CONFIG.currency;

    const hasExplicitRate = r.hourlyRate !== undefined && r.hourlyRate !== null && String(r.hourlyRate).trim() !== '';
    const hourlyRate = parseBoundedNum(r.hourlyRate, DEFAULT_LABOR_CONFIG.hourlyRate, 0, 10000, 4);

    const minPaidHoursPerDuty = parseBoundedNum(r.minPaidHoursPerDuty, DEFAULT_LABOR_CONFIG.minPaidHoursPerDuty, 0, 24, 4);
    const minPaidSec = Math.round(minPaidHoursPerDuty * 3600);
    const waitPaid = r.waitPaid !== undefined ? Boolean(r.waitPaid) : DEFAULT_LABOR_CONFIG.waitPaid;

    const fixedDutyCost = parseBoundedNum(r.fixedDutyCost, 0, 0, 100000, 4);
    const handoverCost = parseBoundedNum(r.handoverCost, 0, 0, 10000, 4);

    const defOtMin = Math.round(dutyCfg.maxWorkingTimeSec / 60);
    const otMinRaw = parseBoundedNum(r.overtimeThresholdMin, defOtMin, 0, 1440, 0);
    const overtimeThresholdMin = Math.round(otMinRaw);
    const overtimeMultiplier = parseBoundedNum(r.overtimeMultiplier, DEFAULT_LABOR_CONFIG.overtimeMultiplier, 1, 5, 4);

    const isDefaultEur45 = currency === 'EUR' && Math.abs(hourlyRate - 45) < 1e-9;
    const isTestScenario = r.isTestScenario !== undefined ? Boolean(r.isTestScenario) : (!hasExplicitRate || isDefaultEur45);
    const extras = [];
    if (minPaidHoursPerDuty > 0) extras.push(minPaidHoursPerDuty + 'h min');
    if (fixedDutyCost > 0) extras.push(currency + ' ' + fixedDutyCost + ' fixed/duty');
    if (!waitPaid) extras.push('unpaid wait');
    const suffix = extras.length ? ' · ' + extras.join(', ') : '';
    const defaultLabel = isTestScenario && isDefaultEur45
      ? '€45/paid hour test scenario' + suffix + ' (simulation, not actual wages)'
      : 'Custom simulation (' + currency + ' ' + hourlyRate + '/paid hour' + suffix + ')';
    const rateLabel = typeof r.rateLabel === 'string' && r.rateLabel.trim()
      ? r.rateLabel.trim().slice(0, 140)
      : defaultLabel;

    const objective = r.objective && Object.prototype.hasOwnProperty.call(OBJECTIVES, r.objective)
      ? r.objective
      : DEFAULT_LABOR_CONFIG.objective;

    return {
      currency,
      hourlyRate,
      minPaidHoursPerDuty,
      minPaidSec,
      waitPaid,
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

  function detectStaleAssumptions(lc, dutyCfg) {
    const warnings = [];
    const maxWorkH = dutyCfg.maxWorkingTimeSec / 3600;
    const otH = lc.overtimeThresholdSec / 3600;
    if (lc.minPaidSec > 0 && lc.minPaidSec > lc.overtimeThresholdSec) {
      warnings.push('Minimum paid guarantee (' + lc.minPaidHoursPerDuty + ' h) exceeds overtime threshold (' + otH.toFixed(2) + ' h). Guarantee top-up is billed at base rate only (never overtime premium) to prevent double counting.');
    }
    if (lc.minPaidSec > 0 && lc.minPaidSec > dutyCfg.maxWorkingTimeSec) {
      warnings.push('Minimum paid guarantee (' + lc.minPaidHoursPerDuty + ' h) exceeds max working time rule (' + maxWorkH.toFixed(2) + ' h). Every legal duty receives a guarantee top-up.');
    }
    if (lc.hourlyRate === 0) {
      warnings.push('Hourly rate is 0 ' + lc.currency + '/h: modeled cost reflects only fixed duty and handover fees.');
    }
    if (lc.overtimeMultiplier === 1 && lc.overtimeThresholdSec < dutyCfg.maxWorkingTimeSec) {
      warnings.push('Overtime multiplier is 1×: hours above ' + lc.overtimeThresholdMin + ' min incur no extra overtime premium.');
    }
    if (!lc.waitPaid) {
      warnings.push('Waiting / layover time is modeled as UNPAID in labor cost (simulation). DutiesCore working-time feasibility limits still track total on-duty time.');
    }
    if (lc.hourlyRate > 0 && lc.minPaidSec === 0 && lc.fixedDutyCost === 0 && lc.handoverCost === 0) {
      warnings.push('Zero minimum paid hours, fixed duty cost, and handover cost: pure hourly pricing has no penalty for extra short duties. Optimizer prevents duty-count blowup above baseline when a valid plan fits within baseline duties.');
    }
    return warnings;
  }

  /* ---------- Labor cost model (strictly separate from vehicle costs, zero double counting) ---------- */
  function buildFormulaText(lc, dutyCfg) {
    const paidParts = ['driving', 'vehDeadhead', 'driverTravel'];
    if (lc.waitPaid) paidParts.push('wait');
    if (dutyCfg.breaksPaid) paidParts.push('breaks');
    const paidDef = 'workedPaidSec = ' + paidParts.join(' + ')
      + (lc.waitPaid ? '' : ' (wait unpaid)')
      + (dutyCfg.breaksPaid ? ' (breaks paid)' : ' (breaks unpaid)');

    const parts = ['workedPaidHours × ' + lc.hourlyRate + ' ' + lc.currency + '/h'];
    if (lc.minPaidSec > 0) {
      parts.push('guaranteeTopUpHours (max(0, ' + lc.minPaidHoursPerDuty + 'h − workedPaidHours)/duty) × ' + lc.hourlyRate);
    }
    if (lc.overtimeMultiplier > 1) {
      parts.push('overtimeHours (>' + lc.overtimeThresholdMin + ' min worked/duty) × ' + lc.hourlyRate + ' × ' + (Math.round((lc.overtimeMultiplier - 1) * 10000) / 10000) + ' premium');
    }
    if (lc.fixedDutyCost > 0) parts.push('activeDuties × ' + lc.fixedDutyCost + ' ' + lc.currency);
    if (lc.handoverCost > 0) parts.push('handovers × ' + lc.handoverCost + ' ' + lc.currency);

    return 'SIMULATION: laborCost = ' + parts.join(' + ') + '; ' + paidDef
      + '. (Equivalently regularWorked × rate + overtimeWorked × rate × ' + lc.overtimeMultiplier
      + (lc.minPaidSec > 0 ? ' + guaranteeTopUp × rate' : '')
      + ' — overtime base & guarantee never double counted.)';
  }

  function dutyCostRawFromSec({ drivingSec, vehicleDeadheadSec, driverTravelSec, waitSec, breakSec }, lc, dutyCfg) {
    const paidWaitSec = lc.waitPaid ? waitSec : 0;
    const paidBreakSec = dutyCfg.breaksPaid ? breakSec : 0;
    const workedPaidSec = drivingSec + vehicleDeadheadSec + driverTravelSec + paidWaitSec + paidBreakSec;
    const guaranteeTopUpSec = lc.minPaidSec > 0 ? Math.max(0, lc.minPaidSec - workedPaidSec) : 0;
    const billedPaidSec = workedPaidSec + guaranteeTopUpSec;
    const regularSec = Math.min(workedPaidSec, lc.overtimeThresholdSec);
    const overtimeSec = Math.max(0, workedPaidSec - lc.overtimeThresholdSec);
    const drivingCostRaw = (drivingSec / 3600) * lc.hourlyRate;
    const vehicleDeadheadCostRaw = (vehicleDeadheadSec / 3600) * lc.hourlyRate;
    const driverTravelCostRaw = (driverTravelSec / 3600) * lc.hourlyRate;
    const paidWaitCostRaw = (paidWaitSec / 3600) * lc.hourlyRate;
    const paidBreakCostRaw = (paidBreakSec / 3600) * lc.hourlyRate;
    const basePaidCostRaw = (workedPaidSec / 3600) * lc.hourlyRate;
    const guaranteeTopUpCostRaw = (guaranteeTopUpSec / 3600) * lc.hourlyRate;
    const overtimePremiumRaw = (overtimeSec / 3600) * lc.hourlyRate * (lc.overtimeMultiplier - 1);
    const fixedDutyCostRaw = lc.fixedDutyCost;
    const totalCostRaw = basePaidCostRaw + guaranteeTopUpCostRaw + overtimePremiumRaw + fixedDutyCostRaw;
    return {
      paidWaitSec,
      unpaidWaitSec: waitSec - paidWaitSec,
      paidBreakSec,
      unpaidBreakSec: breakSec - paidBreakSec,
      workedPaidSec,
      guaranteeTopUpSec,
      billedPaidSec,
      regularSec,
      overtimeSec,
      drivingCostRaw,
      vehicleDeadheadCostRaw,
      driverTravelCostRaw,
      paidWaitCostRaw,
      paidBreakCostRaw,
      basePaidCostRaw,
      guaranteeTopUpCostRaw,
      overtimePremiumRaw,
      fixedDutyCostRaw,
      totalCostRaw,
      directCheckRaw: ((regularSec / 3600) * lc.hourlyRate)
        + ((overtimeSec / 3600) * lc.hourlyRate * lc.overtimeMultiplier)
        + guaranteeTopUpCostRaw
        + fixedDutyCostRaw,
    };
  }

  function computeLaborCost(evalData, rawLaborCfg = {}, rawDutyCfg = {}) {
    const dutyCfg = DC.normalizeConfig(rawDutyCfg || (evalData && evalData.config));
    const lc = normalizeLaborConfig(rawLaborCfg, dutyCfg);
    const activeDuties = (evalData && evalData.duties || []).filter((d) => d.trips.length || d.breaks.length);

    let totalDrivingSec = 0;
    let totalVehicleDeadheadSec = 0;
    let totalDriverTravelSec = 0;
    let totalPaidWaitSec = 0;
    let totalUnpaidWaitSec = 0;
    let totalPaidBreakSec = 0;
    let totalUnpaidBreakSec = 0;
    let totalWorkedPaidSec = 0;
    let totalGuaranteeTopUpSec = 0;
    let totalBilledPaidSec = 0;
    let totalRegularSec = 0;
    let totalOvertimeSec = 0;
    let guaranteeDutyCount = 0;

    let drivingCostRaw = 0;
    let vehicleDeadheadCostRaw = 0;
    let driverTravelCostRaw = 0;
    let paidWaitCostRaw = 0;
    let paidBreakCostRaw = 0;
    let basePaidCostRaw = 0;
    let guaranteeTopUpCostRaw = 0;
    let overtimePremiumRaw = 0;
    let fixedDutyCostRaw = 0;
    let directCheckRaw = 0;
    const perDuty = [];

    for (const d of activeDuties) {
      const c = dutyCostRawFromSec(d, lc, dutyCfg);
      if (c.guaranteeTopUpSec > 0) guaranteeDutyCount++;

      totalDrivingSec += d.drivingSec;
      totalVehicleDeadheadSec += d.vehicleDeadheadSec;
      totalDriverTravelSec += d.driverTravelSec;
      totalPaidWaitSec += c.paidWaitSec;
      totalUnpaidWaitSec += c.unpaidWaitSec;
      totalPaidBreakSec += c.paidBreakSec;
      totalUnpaidBreakSec += c.unpaidBreakSec;
      totalWorkedPaidSec += c.workedPaidSec;
      totalGuaranteeTopUpSec += c.guaranteeTopUpSec;
      totalBilledPaidSec += c.billedPaidSec;
      totalRegularSec += c.regularSec;
      totalOvertimeSec += c.overtimeSec;

      drivingCostRaw += c.drivingCostRaw;
      vehicleDeadheadCostRaw += c.vehicleDeadheadCostRaw;
      driverTravelCostRaw += c.driverTravelCostRaw;
      paidWaitCostRaw += c.paidWaitCostRaw;
      paidBreakCostRaw += c.paidBreakCostRaw;
      basePaidCostRaw += c.basePaidCostRaw;
      guaranteeTopUpCostRaw += c.guaranteeTopUpCostRaw;
      overtimePremiumRaw += c.overtimePremiumRaw;
      fixedDutyCostRaw += c.fixedDutyCostRaw;
      directCheckRaw += c.directCheckRaw;

      perDuty.push({
        driverId: d.id,
        paidSec: c.workedPaidSec,
        workedPaidSec: c.workedPaidSec,
        guaranteeTopUpSec: c.guaranteeTopUpSec,
        billedPaidSec: c.billedPaidSec,
        regularSec: c.regularSec,
        overtimeSec: c.overtimeSec,
        basePaidCost: roundCents(c.basePaidCostRaw),
        guaranteeTopUpCost: roundCents(c.guaranteeTopUpCostRaw),
        overtimePremium: roundCents(c.overtimePremiumRaw),
        fixedDutyCost: roundCents(c.fixedDutyCostRaw),
        totalCost: roundCents(c.totalCostRaw),
        totalCostRaw: c.totalCostRaw,
      });
    }

    const handoverCount = (evalData && evalData.stats && evalData.stats.handoverCount) || 0;
    const handoverCostRaw = handoverCount * lc.handoverCost;
    const totalCostRaw = basePaidCostRaw + guaranteeTopUpCostRaw + overtimePremiumRaw + fixedDutyCostRaw + handoverCostRaw;
    const totalCostCents = toCentsInt(totalCostRaw);

    return {
      currency: lc.currency,
      isTestScenario: lc.isTestScenario,
      rateLabel: lc.rateLabel,
      config: lc,
      activeDuties: activeDuties.length,
      handoverCount,
      guaranteeDutyCount,
      totalDrivingSec,
      totalVehicleDeadheadSec,
      totalDriverTravelSec,
      totalPaidWaitSec,
      totalUnpaidWaitSec,
      totalPaidBreakSec,
      totalUnpaidBreakSec,
      totalPaidSec: totalWorkedPaidSec,
      totalWorkedPaidSec,
      totalGuaranteeTopUpSec,
      totalBilledPaidSec,
      totalRegularSec,
      totalOvertimeSec,
      drivingCostRaw,
      vehicleDeadheadCostRaw,
      driverTravelCostRaw,
      paidWaitCostRaw,
      paidBreakCostRaw,
      basePaidCostRaw,
      guaranteeTopUpCostRaw,
      overtimePremiumRaw,
      fixedDutyCostRaw,
      handoverCostRaw,
      totalCostRaw,
      directCheckRaw: directCheckRaw + handoverCostRaw,
      drivingCost: roundCents(drivingCostRaw),
      vehicleDeadheadCost: roundCents(vehicleDeadheadCostRaw),
      driverTravelCost: roundCents(driverTravelCostRaw),
      paidWaitCost: roundCents(paidWaitCostRaw),
      paidBreakCost: roundCents(paidBreakCostRaw),
      basePaidCost: roundCents(basePaidCostRaw),
      guaranteeTopUpCost: roundCents(guaranteeTopUpCostRaw),
      overtimePremium: roundCents(overtimePremiumRaw),
      fixedDutyCost: roundCents(fixedDutyCostRaw),
      handoverCost: roundCents(handoverCostRaw),
      totalCost: totalCostCents / 100,
      totalCostCents,
      perDuty,
      formulaText: buildFormulaText(lc, dutyCfg),
      staleAssumptions: detectStaleAssumptions(lc, dutyCfg),
      separationNote: 'Operator labor cost only (simulation). Vehicle operating costs (service km, deadhead km, vehicle hours, vehicle-day fixed costs in Scenarios A/B) are strictly excluded to avoid double counting.',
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
    for (const d of duties) {
      for (const t of d.trips || []) {
        if (seen.has(t.id)) dupes++;
        seen.add(t.id);
      }
    }
    const covOk = dupes === 0 && seen.size === st.coveredTrips && (seen.size + (st.unassignedTrips || 0)) === (st.eligibleTrips || 0);
    checks.push({ key: 'coverage', label: 'Single-coverage & no duplicates', ok: covOk });
    if (!covOk) errors.push('Coverage mismatch: unique=' + seen.size + ', dupes=' + dupes + ', unassigned=' + st.unassignedTrips + ', eligible=' + st.eligibleTrips);

    // 2. Per-duty time accounting (no double counting of driving, deadhead, driver travel, wait, break)
    let sumDrive = 0, sumVehDh = 0, sumDrvTr = 0, sumWait = 0, sumBrk = 0, sumDutiesCorePaid = 0;
    let sumWorkedPaid = 0, sumTopUp = 0, sumReg = 0, sumOt = 0;
    let dutyTimeOk = true;
    let guaranteeOk = true;
    for (const d of duties) {
      const expectedDcPaid = d.drivingSec + d.vehicleDeadheadSec + d.driverTravelSec + d.waitSec + (dutyCfg.breaksPaid ? d.breakSec : 0);
      if (d.paidWorkSec !== expectedDcPaid) {
        dutyTimeOk = false;
        errors.push('Duty ' + d.id + ' paid time mismatch: ' + d.paidWorkSec + ' !== ' + expectedDcPaid);
      }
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
      const wPaid = reDrive + d.vehicleDeadheadSec + d.driverTravelSec + (lc.waitPaid ? d.waitSec : 0) + (dutyCfg.breaksPaid ? reBrk : 0);
      const topUp = lc.minPaidSec > 0 ? Math.max(0, lc.minPaidSec - wPaid) : 0;
      if (lc.minPaidSec > 0 && (wPaid + topUp) < lc.minPaidSec) {
        guaranteeOk = false;
        errors.push('Duty ' + d.id + ' billed paid time below minimum guarantee.');
      }
      sumDrive += reDrive;
      sumVehDh += d.vehicleDeadheadSec;
      sumDrvTr += d.driverTravelSec;
      sumWait += d.waitSec;
      sumBrk += reBrk;
      sumDutiesCorePaid += expectedDcPaid;
      sumWorkedPaid += wPaid;
      sumTopUp += topUp;
      sumReg += Math.min(wPaid, lc.overtimeThresholdSec);
      sumOt += Math.max(0, wPaid - lc.overtimeThresholdSec);
    }
    checks.push({ key: 'duty_time', label: 'Per-duty time balance (no overlap double count)', ok: dutyTimeOk });
    checks.push({ key: 'guarantee', label: 'Minimum paid hours guarantee top-up invariant', ok: guaranteeOk && sumTopUp === laborCost.totalGuaranteeTopUpSec });
    if (sumTopUp !== laborCost.totalGuaranteeTopUpSec) {
      errors.push('Guarantee top-up mismatch: independent=' + sumTopUp + 's vs reported=' + laborCost.totalGuaranteeTopUpSec + 's');
    }

    // 3. Totals match stats
    const totalsOk = sumDrive === st.totalDrivingSec
      && sumVehDh === st.totalVehicleDeadheadSec
      && sumDrvTr === st.totalDriverTravelSec
      && sumWait === st.totalWaitSec
      && sumBrk === st.totalBreakSec
      && sumDutiesCorePaid === st.totalPaidWorkSec;
    checks.push({ key: 'totals', label: 'Aggregate time totals match duty sums', ok: totalsOk });
    if (!totalsOk) errors.push('Aggregate time stats do not match independent sum of active duties.');

    // 4. Cost, guarantee & overtime no-double-count check
    const reDirectTotal = ((sumReg / 3600) * lc.hourlyRate)
      + ((sumOt / 3600) * lc.hourlyRate * lc.overtimeMultiplier)
      + ((sumTopUp / 3600) * lc.hourlyRate)
      + (duties.length * lc.fixedDutyCost)
      + ((st.handoverCount || 0) * lc.handoverCost);
    const reComponentTotal = ((sumDrive / 3600) * lc.hourlyRate)
      + ((sumVehDh / 3600) * lc.hourlyRate)
      + ((sumDrvTr / 3600) * lc.hourlyRate)
      + (((lc.waitPaid ? sumWait : 0) / 3600) * lc.hourlyRate)
      + (((dutyCfg.breaksPaid ? sumBrk : 0) / 3600) * lc.hourlyRate)
      + ((sumTopUp / 3600) * lc.hourlyRate)
      + ((sumOt / 3600) * lc.hourlyRate * (lc.overtimeMultiplier - 1))
      + (duties.length * lc.fixedDutyCost)
      + ((st.handoverCount || 0) * lc.handoverCost);
    const decompTotal = laborCost.basePaidCostRaw + laborCost.guaranteeTopUpCostRaw + laborCost.overtimePremiumRaw + laborCost.fixedDutyCostRaw + laborCost.handoverCostRaw;
    const sumPerDutyRaw = laborCost.perDuty.reduce((s, x) => s + x.totalCostRaw, 0) + laborCost.handoverCostRaw;

    const otOk = (sumReg + sumOt === sumWorkedPaid)
      && (sumWorkedPaid + sumTopUp === laborCost.totalBilledPaidSec)
      && Math.abs(reDirectTotal - laborCost.totalCostRaw) < 1e-6
      && Math.abs(reComponentTotal - laborCost.totalCostRaw) < 1e-6
      && Math.abs(decompTotal - laborCost.totalCostRaw) < 1e-6
      && Math.abs(sumPerDutyRaw - laborCost.totalCostRaw) < 1e-6;
    checks.push({ key: 'cost_ot', label: 'Labor cost, guarantee & overtime decomposition (no double counting)', ok: otOk });
    if (!otOk) {
      errors.push('Cost mismatch: direct=' + reDirectTotal.toFixed(6) + ', components=' + reComponentTotal.toFixed(6) + ', decomp=' + decompTotal.toFixed(6) + ', reported=' + laborCost.totalCostRaw.toFixed(6));
    }

    // 5. Rounded components display check (raw totals authoritative)
    const roundedSum = roundCents(
      laborCost.basePaidCost
      + laborCost.guaranteeTopUpCost
      + laborCost.overtimePremium
      + laborCost.fixedDutyCost
      + laborCost.handoverCost
    );
    const centDiff = Math.round((laborCost.totalCost - roundedSum) * 100);
    checks.push({ key: 'rounding', label: 'Half-up cent rounding from raw seconds (max ±2¢ component display diff)', ok: Math.abs(centDiff) <= 2 });

    return {
      ok: covOk && dutyTimeOk && guaranteeOk && sumTopUp === laborCost.totalGuaranteeTopUpSec && totalsOk && otOk,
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

    const needMinOneBreak = drivingSec > cfg.breakAfterSec;
    const breakGaps = new Set();

    // Greedy-latest minimal breaks for maxContinuousSec
    let cont = Math.max(0, trips[0].end - trips[0].start);
    let lastEligibleGap = -1;
    for (let i = 0; i < n - 1; i++) {
      const tr = links[i];
      const nextDur = Math.max(0, trips[i + 1].end - trips[i + 1].start);
      if (tr.availBreak >= cfg.breakDurationSec) {
        lastEligibleGap = i;
      }
      if (cont + nextDur > cfg.maxContinuousSec) {
        if (lastEligibleGap < 0) return null;
        breakGaps.add(lastEligibleGap);
        let sumAfter = 0;
        for (let k = lastEligibleGap + 1; k <= i + 1; k++) {
          sumAfter += Math.max(0, trips[k].end - trips[k].start);
        }
        if (sumAfter > cfg.maxContinuousSec) return null;
        cont = sumAfter;
        const afterIdx = lastEligibleGap + 1;
        lastEligibleGap = -1;
        for (let k = afterIdx; k <= i; k++) {
          if (links[k].availBreak >= cfg.breakDurationSec) lastEligibleGap = k;
        }
      } else {
        cont += nextDur;
      }
    }

    if (needMinOneBreak && breakGaps.size === 0) {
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
      if (bestGap < 0) return null;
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
    // DutiesCore feasibility working-time check always uses DutiesCore's paidWorkSec definition.
    const paidWorkSec = drivingSec + vehicleDeadheadSec + driverTravelSec + waitSec + (cfg.breaksPaid ? breakSec : 0);
    if (!allowOt && paidWorkSec > cfg.maxWorkingTimeSec) return null;

    const c = dutyCostRawFromSec({ drivingSec, vehicleDeadheadSec, driverTravelSec, waitSec, breakSec }, lc, cfg);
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
      workedPaidSec: c.workedPaidSec,
      guaranteeTopUpSec: c.guaranteeTopUpSec,
      billedPaidSec: c.billedPaidSec,
      spanSec,
      overtimeSec: c.overtimeSec,
      vcCount,
      costRaw: c.totalCostRaw,
      costCents: toCentsInt(c.totalCostRaw),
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

  function pieceObj(piece, handovers = 0) {
    return {
      costRaw: piece.costRaw,
      costCents: piece.costCents,
      duties: 1,
      waitSec: piece.waitSec,
      handovers,
      overtimeSec: piece.overtimeSec,
      vcCount: piece.vcCount,
    };
  }

  function piecesSetObjective(pieces, lc, cfg, blockTripOrder) {
    let costRaw = 0;
    let waitSec = 0;
    let overtimeSec = 0;
    let vcCount = 0;
    let duties = pieces.length;
    for (const p of pieces) {
      costRaw += p.costRaw;
      waitSec += p.waitSec;
      overtimeSec += p.overtimeSec;
      vcCount += p.vcCount;
    }
    // Count exact same-block handovers using blockTripOrder map (tripId -> { prevTripId, block })
    let handovers = 0;
    if (blockTripOrder) {
      const owner = new Map();
      for (let i = 0; i < pieces.length; i++) {
        for (const t of pieces[i].trips) owner.set(t.id, i);
      }
      for (const [tid, prevTid] of blockTripOrder) {
        const oa = owner.get(prevTid);
        const ob = owner.get(tid);
        if (oa !== undefined && ob !== undefined && oa !== ob) handovers++;
      }
    }
    costRaw += handovers * lc.handoverCost;
    return {
      costRaw,
      costCents: toCentsInt(costRaw),
      duties,
      waitSec,
      handovers,
      overtimeSec,
      vcCount,
    };
  }

  function buildBlockPrevMap(byBlock) {
    const prevMap = new Map(); // tripId -> prevTripId on same block
    for (const [, list] of byBlock) {
      const sorted = [...list].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].block && sorted[i].block === sorted[i - 1].block) {
          prevMap.set(sorted[i].id, sorted[i - 1].id);
        }
      }
    }
    return prevMap;
  }

  /* ---------- Phase A: Exact within-block DP ---------- */
  function solveBlockDP(blockTrips, cfg, lc, allowOt) {
    const m = blockTrips.length;
    if (!m) return { pieces: [], exact: true };

    const canSplitAt = new Array(m + 1).fill(false);
    canSplitAt[0] = true;
    canSplitAt[m] = true;
    for (let i = 1; i < m; i++) {
      const tr = transferBetween(blockTrips[i - 1], blockTrips[i], cfg, false);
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

    if (!dp[m]) return { pieces: [], exact: false };
    const pieces = [];
    let cur = m;
    while (cur > 0) {
      pieces.unshift(pieceAt[cur]);
      cur = prev[cur];
    }
    return { pieces, exact: true };
  }

  /* ---------- Hungarian minimum-cost matching on piece DAG (TRUE modeled labor cost!) ---------- */
  function hungarianMatchPieces(pieces, cfg, lc, allowOt, opts = {}) {
    const sorted = [...pieces].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
    const n = sorted.length;
    if (n <= 1) return sorted;

    const strictCost = opts.strictCost !== undefined ? Boolean(opts.strictCost) : (lc.objective === 'cost_first');
    const dutyBonusCents = Number.isFinite(opts.dutyBonusCents) ? opts.dutyBonusCents : 0;
    const maxAddedWaitSec = Number.isFinite(opts.maxAddedWaitSec) ? opts.maxAddedWaitSec : Infinity;

    if (n <= 240) {
      const bigPenalty = 1e14;
      const costMat = Array.from({ length: n }, () => new Float64Array(n).fill(Infinity));
      const mergedCache = new Map();

      for (let i = 0; i < n; i++) {
        const a = sorted[i];
        for (let j = i + 1; j < n; j++) {
          const b = sorted[j];
          if (a.end > b.start) continue;
          if (b.end - a.start > cfg.maxDutySpanSec) continue;
          const tr = transferBetween(a.trips[a.trips.length - 1], b.trips[0], cfg, true);
          if (!tr.ok) continue;
          const merged = buildFeasiblePiece([...a.trips, ...b.trips], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
          if (!merged) continue;

          const deltaWaitSec = merged.waitSec - (a.waitSec + b.waitSec);
          if (deltaWaitSec > maxAddedWaitSec) continue;
          // Include exact handover cost saving when a & b are consecutive on the same block!
          const removesSameBlockHo = a.lastBlock && a.lastBlock === b.firstBlock;
          const deltaCostRaw = merged.costRaw - (a.costRaw + b.costRaw) - (removesSameBlockHo ? lc.handoverCost : 0);
          const deltaCostCents = toCentsInt(deltaCostRaw);

          let edgeScore;
          if (lc.objective === 'duties_first') {
            edgeScore = -1e9 + deltaCostCents * 100 + deltaWaitSec;
          } else if (lc.objective === 'idle_first') {
            edgeScore = deltaWaitSec * 10000 + deltaCostCents * 10 - 1e6;
          } else if (lc.objective === 'handovers_first') {
            edgeScore = (removesSameBlockHo ? -1e9 : 0) - 1e7 + deltaCostCents * 10 + deltaWaitSec;
          } else if (dutyBonusCents > 0) {
            // Consolidation seed scoring: balances duty reduction against exact incremental labor cost & paid wait.
            edgeScore = -dutyBonusCents + deltaCostCents * 100 + deltaWaitSec * 10
              + (removesSameBlockHo ? -5000 : 0)
              + (a.lastStopId === b.firstStopId ? -1000 : 0);
          } else {
            // cost_first: score strictly by true delta modeled labor cost (in cents, exact economics!)
            // Small deterministic tie-breakers only (< 1 cent scale): wait sec, same-block, same-stop.
            if (strictCost && deltaCostCents > 0) continue;
            edgeScore = deltaCostCents * 1000
              + Math.min(900, Math.max(-900, Math.round(deltaWaitSec / 10)))
              + (removesSameBlockHo ? -2 : 0)
              + (a.lastStopId === b.firstStopId ? -1 : 0);
            if (strictCost && edgeScore >= 0) continue;
          }
          costMat[i][j] = edgeScore;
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
          let acc = sorted[i];
          let k = succ.get(i);
          while (k !== undefined) {
            const nxt = sorted[k];
            const comb = buildFeasiblePiece([...acc.trips, ...nxt.trips], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
            if (comb) acc = comb;
            else { out.push(acc); acc = nxt; }
            k = succ.get(k);
          }
          out.push(acc);
        }
        return out;
      }
    }
    return sorted;
  }

  /* ---------- True-cost iterative greedy merging ---------- */
  function mergePiecesByObjective(pieces, cfg, lc, allowOt, allowVc = true, opts = {}) {
    let cur = [...pieces].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
    const maxPasses = opts.maxPasses || 80;
    let improved = true;
    let passes = 0;
    while (improved && passes < maxPasses) {
      improved = false;
      passes++;
      cur.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
      let bestMove = null;
      for (let i = 0; i < cur.length; i++) {
        const a = cur[i];
        for (let j = i + 1; j < cur.length; j++) {
          const b = cur[j];
          if (a.end > b.start) continue;
          if (b.end - a.start > cfg.maxDutySpanSec) continue;
          const tr = transferBetween(a.trips[a.trips.length - 1], b.trips[0], cfg, allowVc);
          if (!tr.ok) continue;
          const merged = buildFeasiblePiece([...a.trips, ...b.trips], cfg, lc, { allowVehicleChanges: allowVc, allowOvertime: allowOt });
          if (!merged) continue;
          const removesHo = a.lastBlock && a.lastBlock === b.firstBlock ? 1 : 0;
          const beforeObj = {
            costCents: toCentsInt(a.costRaw + b.costRaw + removesHo * lc.handoverCost),
            duties: 2,
            waitSec: a.waitSec + b.waitSec,
            handovers: removesHo,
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
            const deltaObj = {
              costCents: afterObj.costCents - beforeObj.costCents,
              duties: afterObj.duties - beforeObj.duties,
              waitSec: afterObj.waitSec - beforeObj.waitSec,
              handovers: afterObj.handovers - beforeObj.handovers,
              overtimeSec: afterObj.overtimeSec - beforeObj.overtimeSec,
              vcCount: afterObj.vcCount - beforeObj.vcCount,
            };
            if (!bestMove || compareObjective(deltaObj, bestMove.deltaObj, lc.objective) < 0) {
              bestMove = { i, j, merged, deltaObj };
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

  function mergePiecesIntoDuties(pieces, cfg, lc, allowOt) {
    const matched = hungarianMatchPieces(pieces, cfg, lc, allowOt, { strictCost: lc.objective === 'cost_first' });
    return mergePiecesByObjective(matched, cfg, lc, allowOt, true);
  }

  // Split long pieces into balanced sub-pieces at clean handover-eligible gaps.
  function splitPiecesForMatching(pieces, cfg, lc, targetPieceSec, allowOt) {
    const out = [];
    for (const p of pieces) {
      if (p.trips.length < 2 || p.paidWorkSec <= targetPieceSec) {
        out.push(p);
        continue;
      }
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
      if (bestIdx <= 0) { out.push(p); continue; }
      const left = buildFeasiblePiece(p.trips.slice(0, bestIdx), cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
      const right = buildFeasiblePiece(p.trips.slice(bestIdx), cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
      if (left && right) out.push(left, right);
      else out.push(p);
    }
    return out;
  }

  /* ---------- Cross-block spell builder ---------- */
  function buildBlockSpells(blockTrips, cfg, maxSpellDriveSec, offsetDriveSec = 0) {
    const m = blockTrips.length;
    if (!m) return [];
    const spells = [];
    let start = 0;
    let firstSpell = true;
    while (start < m) {
      const cap = firstSpell && offsetDriveSec > 0 ? Math.min(maxSpellDriveSec, offsetDriveSec) : maxSpellDriveSec;
      firstSpell = false;
      let bestEnd = start;
      let curDrive = Math.max(0, blockTrips[start].end - blockTrips[start].start);
      for (let end = start; end < m; end++) {
        if (end > start) {
          const tr = transferBetween(blockTrips[end - 1], blockTrips[end], cfg, false);
          if (!tr.ok) break;
          const d = Math.max(0, blockTrips[end].end - blockTrips[end].start);
          if (curDrive + d > cap) break;
          if (blockTrips[end].end - blockTrips[start].start > cfg.maxDutySpanSec) break;
          curDrive += d;
        }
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

  function buildSpellsList(byBlock, blockKeys, cfg, lc, maxSpellDriveSec, allowOt, staggerPhase = 0) {
    const rawSpells = [];
    for (let bi = 0; bi < blockKeys.length; bi++) {
      const bk = blockKeys[bi];
      const list = byBlock.get(bk).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      const cap = Math.min(maxSpellDriveSec, cfg.maxContinuousSec);
      const offset = staggerPhase > 0 && (bi % 2 === 1) ? Math.max(60 * 60, Math.round(cap * staggerPhase)) : 0;
      const spList = buildBlockSpells(list, cfg, cap, offset);
      for (const trips of spList) {
        const piece = buildFeasiblePiece(trips, cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
        if (piece) {
          rawSpells.push(piece);
        } else {
          const sub = solveBlockDP(trips, cfg, lc, allowOt);
          if (sub.exact) rawSpells.push(...sub.pieces);
          else rawSpells.push(...trips.map((t) => buildFeasiblePiece([t], cfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt })).filter(Boolean));
        }
      }
    }
    return rawSpells;
  }

  function buildConsolidatedCrossBlock(byBlock, blockKeys, cfg, lc, maxSpellDriveSec, allowOt, opts = {}) {
    const rawSpells = buildSpellsList(byBlock, blockKeys, cfg, lc, maxSpellDriveSec, allowOt, opts.staggerPhase || 0);
    const dutyBonusCents = opts.dutyBonusCents || 0;
    const matched = hungarianMatchPieces(rawSpells, cfg, lc, allowOt, {
      strictCost: opts.strictCost !== undefined ? opts.strictCost : (dutyBonusCents ? false : (lc.objective === 'cost_first')),
      dutyBonusCents,
      maxAddedWaitSec: opts.maxAddedWaitSec !== undefined ? opts.maxAddedWaitSec : Infinity,
    });
    if (dutyBonusCents > 0 && lc.objective === 'cost_first') {
      // Consolidation seed: tight-gap residual merge (keeps duty count compact before exact-cost local search).
      let cur = [...matched].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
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
            if (dw > 3600) continue;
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
    return mergePiecesByObjective(matched, cfg, lc, allowOt, true, { maxPasses: 80 });
  }

  /* ---------- Deterministic Exact-Cost Local Search (absorbs stubs, shifts relief points, 2-opt tail swaps) ---------- */
  function insertTripsSorted(trips, extras) {
    const merged = [...trips, ...extras].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
    return merged;
  }

  function refineDutiesLocalSearch(initialPieces, cfg, lc, allowOt, allowVc, blockPrevMap, opts = {}) {
    let cur = initialPieces.map((p) => ({ ...p, trips: p.trips.slice(), breaks: p.breaks.slice() }));
    const maxRounds = 18;
    const maxDuties = Number.isFinite(opts.maxDuties) ? opts.maxDuties : Infinity;
    const isBetterDelta = (afterCostRaw, beforeCostRaw, afterWait, beforeWait, afterDuties, beforeDuties, afterHo, beforeHo) => {
      const aObj = { costCents: toCentsInt(afterCostRaw), duties: afterDuties, waitSec: afterWait, handovers: afterHo, overtimeSec: 0, vcCount: 0 };
      const bObj = { costCents: toCentsInt(beforeCostRaw), duties: beforeDuties, waitSec: beforeWait, handovers: beforeHo, overtimeSec: 0, vcCount: 0 };
      return compareObjective(aObj, bObj, lc.objective) < 0;
    };

    const currentObj = () => piecesSetObjective(cur, lc, cfg, blockPrevMap);

    for (let round = 0; round < maxRounds; round++) {
      let improved = false;
      cur.sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));

      // 1. Direct merge of any two duties that strictly improves objective
      let bestMerge = null;
      for (let i = 0; i < cur.length; i++) {
        const a = cur[i];
        for (let j = i + 1; j < cur.length; j++) {
          const b = cur[j];
          // Allow interleaved trips only if no overlap; fast check for sequential
          if (a.trips[0].start > b.trips[b.trips.length - 1].end) continue;
          const maxEnd = Math.max(a.end, b.end);
          const minStart = Math.min(a.start, b.start);
          if (maxEnd - minStart > cfg.maxDutySpanSec) continue;
          if (!allowVc && a.lastBlock !== b.firstBlock) continue;
          const mergedTrips = a.end <= b.start ? [...a.trips, ...b.trips] : insertTripsSorted(a.trips, b.trips);
          const merged = buildFeasiblePiece(mergedTrips, cfg, lc, { allowVehicleChanges: allowVc, allowOvertime: allowOt });
          if (!merged) continue;
          const deltaRaw = merged.costRaw - (a.costRaw + b.costRaw);
          if (isBetterDelta(merged.costRaw, a.costRaw + b.costRaw, merged.waitSec, a.waitSec + b.waitSec, 1, 2, 0, 0)) {
            if (!bestMerge || deltaRaw < bestMerge.deltaRaw - 1e-9 || (Math.abs(deltaRaw - bestMerge.deltaRaw) <= 1e-9 && merged.waitSec < bestMerge.merged.waitSec)) {
              bestMerge = { i, j, merged, deltaRaw };
            }
          }
        }
      }
      if (bestMerge) {
        const next = [];
        for (let k = 0; k < cur.length; k++) {
          if (k === bestMerge.i) next.push(bestMerge.merged);
          else if (k !== bestMerge.j) next.push(cur[k]);
        }
        cur = next;
        improved = true;
        continue;
      }

      // 2. Relocate a single trip (or dissolve a short duty into 2 existing duties!)
      const beforeObj = currentObj();
      let bestReloc = null;
      // 2a. Move boundary trip (first or last trip) from duty i into duty j
      for (let i = 0; i < cur.length; i++) {
        const src = cur[i];
        const edgeIndices = src.trips.length === 1 ? [0] : [0, src.trips.length - 1];
        for (const ti of edgeIndices) {
          const trip = src.trips[ti];
          const srcRem = src.trips.length === 1 ? null : buildFeasiblePiece(
            src.trips.filter((_, k) => k !== ti), cfg, lc, { allowVehicleChanges: allowVc, allowOvertime: allowOt }
          );
          if (src.trips.length > 1 && !srcRem) continue;

          for (let j = 0; j < cur.length; j++) {
            if (j === i) continue;
            const dst = cur[j];
            if (!allowVc && dst.firstBlock !== trip.block) continue;
            const minStart = Math.min(dst.start, trip.start);
            const maxEnd = Math.max(dst.end, trip.end);
            if (maxEnd - minStart > cfg.maxDutySpanSec) continue;
            const dstNew = buildFeasiblePiece(insertTripsSorted(dst.trips, [trip]), cfg, lc, { allowVehicleChanges: allowVc, allowOvertime: allowOt });
            if (!dstNew) continue;

            const beforePairCost = src.costRaw + dst.costRaw;
            const afterPairCost = (srcRem ? srcRem.costRaw : 0) + dstNew.costRaw;
            const beforePairWait = src.waitSec + dst.waitSec;
            const afterPairWait = (srcRem ? srcRem.waitSec : 0) + dstNew.waitSec;
            const beforePairDuties = 2;
            const afterPairDuties = srcRem ? 2 : 1;

            const aC = toCentsInt(afterPairCost);
            const bC = toCentsInt(beforePairCost);
            const pairBetter = lc.objective === 'cost_first'
              ? (aC < bC || (aC === bC && (afterPairDuties < beforePairDuties || (afterPairDuties === beforePairDuties && afterPairWait < beforePairWait))))
              : lc.objective === 'duties_first'
                ? (afterPairDuties < beforePairDuties || (afterPairDuties === beforePairDuties && aC < bC))
                : lc.objective === 'idle_first'
                  ? (afterPairWait < beforePairWait || (afterPairWait === beforePairWait && aC < bC))
                  : false;

            if (pairBetter) {
              const score = (aC - bC) * 10000 + (afterPairDuties - beforePairDuties) * 1000 + (afterPairWait - beforePairWait);
              if (!bestReloc || score < bestReloc.score) {
                bestReloc = { i, j, srcRem, dstNew, score };
              }
            }
          }
        }
      }
      if (bestReloc) {
        const next = [];
        for (let k = 0; k < cur.length; k++) {
          if (k === bestReloc.i) { if (bestReloc.srcRem) next.push(bestReloc.srcRem); }
          else if (k === bestReloc.j) next.push(bestReloc.dstNew);
          else next.push(cur[k]);
        }
        const candCheck = next;
        const candObj = piecesSetObjective(candCheck, lc, cfg, blockPrevMap);
        if (candCheck.length <= maxDuties && compareObjective(candObj, beforeObj, lc.objective) < 0) {
          cur = candCheck;
          improved = true;
          continue;
        }
      }

      // 2b. Dissolve a stub duty (<= 6 trips, especially with guarantee top-up or low hours) by splitting it into 2 duties
      if (allowVc && cur.length + 1 <= maxDuties) {
        let dissolved = false;
        const stubIndices = cur
          .map((p, idx) => ({ idx, p }))
          .filter((x) => x.p.trips.length >= 2 && x.p.trips.length <= 6 && (x.p.guaranteeTopUpSec > 0 || x.p.workedPaidSec < 3.5 * 3600))
          .sort((a, b) => a.p.workedPaidSec - b.p.workedPaidSec);
        for (const { idx, p } of stubIndices) {
          for (let split = 1; split < p.trips.length; split++) {
            const leftTrips = p.trips.slice(0, split);
            const rightTrips = p.trips.slice(split);
            let bestL = null, bestR = null;
            for (let j = 0; j < cur.length; j++) {
              if (j === idx) continue;
              const d = cur[j];
              if (Math.max(d.end, leftTrips[leftTrips.length - 1].end) - Math.min(d.start, leftTrips[0].start) <= cfg.maxDutySpanSec) {
                const candL = buildFeasiblePiece(insertTripsSorted(d.trips, leftTrips), cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
                if (candL) {
                  const dc = candL.costRaw - d.costRaw;
                  if (!bestL || dc < bestL.dc) bestL = { j, piece: candL, dc };
                }
              }
            }
            if (!bestL) continue;
            for (let j = 0; j < cur.length; j++) {
              if (j === idx || j === bestL.j) continue;
              const d = cur[j];
              if (Math.max(d.end, rightTrips[rightTrips.length - 1].end) - Math.min(d.start, rightTrips[0].start) <= cfg.maxDutySpanSec) {
                const candR = buildFeasiblePiece(insertTripsSorted(d.trips, rightTrips), cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
                if (candR) {
                  const dc = candR.costRaw - d.costRaw;
                  if (!bestR || dc < bestR.dc) bestR = { j, piece: candR, dc };
                }
              }
            }
            if (!bestR) continue;
            const beforeC = p.costRaw + cur[bestL.j].costRaw + cur[bestR.j].costRaw;
            const afterC = bestL.piece.costRaw + bestR.piece.costRaw;
            if (isBetterDelta(afterC, beforeC, bestL.piece.waitSec + bestR.piece.waitSec, p.waitSec + cur[bestL.j].waitSec + cur[bestR.j].waitSec, 2, 3, 0, 0)) {
              const next = [];
              for (let k = 0; k < cur.length; k++) {
                if (k === idx) continue;
                if (k === bestL.j) next.push(bestL.piece);
                else if (k === bestR.j) next.push(bestR.piece);
                else next.push(cur[k]);
              }
              cur = next;
              improved = true;
              dissolved = true;
              break;
            }
          }
          if (dissolved) break;
        }
        if (dissolved) continue;
      }

      // 3. 2-opt tail swap across two duties (fixes bad paid waits & rebalances short/long duties!)
      if (allowVc && cur.length <= 120) {
        let bestSwap = null;
        for (let i = 0; i < cur.length; i++) {
          const a = cur[i];
          if (a.trips.length < 2) continue;
          for (let j = i + 1; j < cur.length; j++) {
            const b = cur[j];
            if (b.trips.length < 2) continue;
            if (a.end < b.start || b.end < a.start) continue;
            // Try cutting a and b near overlapping times (limit split pairs to keep deterministic & fast)
            const aCuts = [];
            const bCuts = [];
            for (let sa = 1; sa < a.trips.length; sa++) {
              if (a.trips[sa].start - a.trips[sa - 1].end >= 120) aCuts.push(sa);
            }
            for (let sb = 1; sb < b.trips.length; sb++) {
              if (b.trips[sb].start - b.trips[sb - 1].end >= 120) bCuts.push(sb);
            }
            for (const sa of aCuts) {
              const aEnd = a.trips[sa - 1].end;
              const aNextStart = a.trips[sa].start;
              for (const sb of bCuts) {
                const bEnd = b.trips[sb - 1].end;
                const bNextStart = b.trips[sb].start;
                if (Math.abs(aEnd - bEnd) > 3600) continue;
                if (aEnd > bNextStart || bEnd > aNextStart) continue;
                const tr1 = transferBetween(a.trips[sa - 1], b.trips[sb], cfg, true);
                if (!tr1.ok) continue;
                const tr2 = transferBetween(b.trips[sb - 1], a.trips[sa], cfg, true);
                if (!tr2.ok) continue;
                // Only evaluate if total raw gap shrinks OR we might eliminate a guarantee top-up
                const oldGap = (aNextStart - aEnd) + (bNextStart - bEnd);
                const newGap = (bNextStart - aEnd) + (aNextStart - bEnd);
                const hasTopUp = a.guaranteeTopUpSec > 0 || b.guaranteeTopUpSec > 0;
                if (newGap >= oldGap && !hasTopUp && Math.abs(a.workedPaidSec - b.workedPaidSec) < 3600) continue;

                const nA = buildFeasiblePiece([...a.trips.slice(0, sa), ...b.trips.slice(sb)], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
                if (!nA) continue;
                const nB = buildFeasiblePiece([...b.trips.slice(0, sb), ...a.trips.slice(sa)], cfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
                if (!nB) continue;

                const beforeC = a.costRaw + b.costRaw;
                const afterC = nA.costRaw + nB.costRaw;
                const beforeW = a.waitSec + b.waitSec;
                const afterW = nA.waitSec + nB.waitSec;
                const aC = toCentsInt(afterC), bC = toCentsInt(beforeC);
                const swapBetter = lc.objective === 'cost_first'
                  ? (aC < bC || (aC === bC && afterW < beforeW))
                  : lc.objective === 'idle_first'
                    ? (afterW < beforeW || (afterW === beforeW && aC < bC))
                    : (aC < bC);
                if (swapBetter) {
                  const score = (aC - bC) * 10000 + (afterW - beforeW);
                  if (!bestSwap || score < bestSwap.score) bestSwap = { i, j, nA, nB, score };
                }
              }
            }
          }
        }
        if (bestSwap) {
          cur[bestSwap.i] = bestSwap.nA;
          cur[bestSwap.j] = bestSwap.nB;
          improved = true;
          continue;
        }
      }

      if (!improved) break;
    }

    return cur;
  }

  /* ---------- Assemble candidate DutiesCore state respecting locks & prior-day rest ---------- */
  function assembleState({ pieces, lockedDrivers, lockedAssignments, lockedBreaks, unassignedReasons, dayInfo, cfg }) {
    const state = DC.emptyState(dayInfo ? dayInfo.day : 0);
    const usedIds = new Set();
    let breakSeq = 1;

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

    const sorted = [...pieces].sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.trips[0].id, b.trips[0].id));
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

  /* ---------- Objective vector & feasibility comparison ---------- */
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

  // Checks whether candidate satisfies all hard safety invariants relative to baseline.
  function isFeasibleVsBaseline(candEval, baseEval, allowVc) {
    if (!candEval.stats.coverageInvariantOk) return false;
    if (candEval.stats.coveredTrips < baseEval.stats.coveredTrips) return false;
    if (candEval.stats.conflictCount > baseEval.stats.conflictCount) return false;
    if (candEval.stats.unknownTransferCount > baseEval.stats.unknownTransferCount) return false;
    if (candEval.stats.assumptionNoticeCount > baseEval.stats.assumptionNoticeCount) return false;
    if (!allowVc && candEval.stats.vehicleChangeCount > baseEval.stats.vehicleChangeCount) return false;
    if (candEval.stats.isNaiveOnePerTrip && !baseEval.stats.isNaiveOnePerTrip) return false;
    return true;
  }

  // Strictly compares a candidate against the baseline plan (distinguishing invalid corrections from savings!).
  function isStrictlyBetterThanBaseline(candEval, candCost, baseEval, baseCost, objectiveId, allowVc) {
    if (!isFeasibleVsBaseline(candEval, baseEval, allowVc)) return false;

    // Strictly improving safety/coverage wins immediately (necessary correction to invalid baseline!).
    if (candEval.stats.coveredTrips > baseEval.stats.coveredTrips) return true;
    if (candEval.stats.conflictCount < baseEval.stats.conflictCount) return true;
    if (candEval.stats.unknownTransferCount < baseEval.stats.unknownTransferCount) return true;
    if (candEval.stats.assumptionNoticeCount < baseEval.stats.assumptionNoticeCount) return true;

    // Both plans have equal safety/validity: compare by active objective (NO duty-count block under cost_first!).
    const cObj = planObjective(candEval, candCost);
    const bObj = planObjective(baseEval, baseCost);
    if (objectiveId === 'cost_first' && cObj.costCents > bObj.costCents) return false;
    if (objectiveId === 'duties_first' && cObj.duties > bObj.duties) return false;
    return compareObjective(cObj, bObj, objectiveId) < 0;
  }

  // Ranks two candidates that are both already feasible relative to the baseline.
  function isBetterCandidate(candEval, candCost, bestEval, bestCost, objectiveId) {
    // Prefer higher coverage & fewer violations first
    if (candEval.stats.coveredTrips !== bestEval.stats.coveredTrips) {
      return candEval.stats.coveredTrips > bestEval.stats.coveredTrips;
    }
    if (candEval.stats.conflictCount !== bestEval.stats.conflictCount) {
      return candEval.stats.conflictCount < bestEval.stats.conflictCount;
    }
    if (candEval.stats.unknownTransferCount !== bestEval.stats.unknownTransferCount) {
      return candEval.stats.unknownTransferCount < bestEval.stats.unknownTransferCount;
    }
    if (candEval.stats.assumptionNoticeCount !== bestEval.stats.assumptionNoticeCount) {
      return candEval.stats.assumptionNoticeCount < bestEval.stats.assumptionNoticeCount;
    }
    // Same validity: rank strictly by active objective (NEVER rejecting a cheaper plan just for +1 duty!)
    return compareObjective(planObjective(candEval, candCost), planObjective(bestEval, bestCost), objectiveId) < 0;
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

    const bWorkedH = Math.round((costBefore.totalWorkedPaidSec / 3600) * 100) / 100;
    const aWorkedH = Math.round((costAfter.totalWorkedPaidSec / 3600) * 100) / 100;
    const bTopUpH = Math.round((costBefore.totalGuaranteeTopUpSec / 3600) * 100) / 100;
    const aTopUpH = Math.round((costAfter.totalGuaranteeTopUpSec / 3600) * 100) / 100;
    const bBilledH = Math.round((costBefore.totalBilledPaidSec / 3600) * 100) / 100;
    const aBilledH = Math.round((costAfter.totalBilledPaidSec / 3600) * 100) / 100;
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
      row('paid_hours', 'Worked paid hours', 'h', bWorkedH, aWorkedH, 'lower'),
      row('guarantee_topup_hours', 'Guarantee top-up (' + lc.minPaidHoursPerDuty + 'h min/duty)', 'h', bTopUpH, aTopUpH, 'lower'),
      row('billed_hours', 'Billed paid hours (incl. guarantee)', 'h', bBilledH, aBilledH, 'lower'),
      row('driving_hours', 'Driving hours (fixed work)', 'h', bDriveH, aDriveH, 'neutral'),
      row('idle_min', 'Waiting / layover (' + (lc.waitPaid ? 'paid' : 'unpaid') + ')', 'min', bIdleMin, aIdleMin, 'lower'),
      row('break_min', 'Break time (' + (dutyCfg.breaksPaid ? 'paid' : 'unpaid') + ')', 'min', bBrkMin, aBrkMin, 'neutral'),
      row('break_count', 'Break count', 'breaks', bSt.breakCount, aSt.breakCount, 'neutral'),
      row('handovers', 'Driver handovers (same block)', 'handovers', bSt.handoverCount, aSt.handoverCount, 'lower'),
      row('vehicle_changes', 'Vehicle changes (cross-block)', 'swaps', bSt.vehicleChangeCount, aSt.vehicleChangeCount, 'lower'),
      row('overtime_hours', 'Overtime hours (>' + lc.overtimeThresholdMin + 'm worked/duty)', 'h', bOtH, aOtH, 'lower'),
      row('conflicts', 'Hard conflicts', 'conflicts', bSt.conflictCount, aSt.conflictCount, 'lower'),
      row('unknown_transfers', 'Unresolved transfers', 'unknown', bSt.unknownTransferCount, aSt.unknownTransferCount, 'lower'),
      row('rule_warnings', 'Rule warnings (planning)', 'warnings', bSt.assumptionNoticeCount, aSt.assumptionNoticeCount, 'lower'),
      row('labor_cost', 'Total modeled labor cost (simulation)', lc.currency, costBefore.totalCost, costAfter.totalCost, 'lower'),
    ];

    const costDelta = roundCents(costAfter.totalCost - costBefore.totalCost);
    const samePlan = !auditBefore.valid && !auditAfter.valid && costDelta === 0 && bSt.driverCount === aSt.driverCount;

    let improvementKind = 'kept_baseline';
    let isCostSaving = false;
    let improvementLabel = 'Kept existing plan';
    if (bSt.coveredTrips < aSt.coveredTrips
      || bSt.conflictCount > aSt.conflictCount
      || bSt.unknownTransferCount > aSt.unknownTransferCount
      || bSt.assumptionNoticeCount > aSt.assumptionNoticeCount) {
      improvementKind = 'invalid_baseline_correction';
      isCostSaving = false;
      improvementLabel = costDelta > 0
        ? 'Necessary correction to invalid baseline (not a cost saving; +' + lc.currency + ' ' + costDelta.toFixed(2) + ' to become valid)'
        : 'Necessary correction to invalid baseline (also ' + (costDelta < 0 ? lc.currency + ' ' + costDelta.toFixed(2) : 'cost-neutral') + ' vs invalid baseline)';
    } else if (costAfter.totalCostCents < costBefore.totalCostCents && auditBefore.valid && auditAfter.valid) {
      improvementKind = 'cost_saving';
      isCostSaving = true;
      improvementLabel = 'Feasible cost saving (−' + lc.currency + ' ' + Math.abs(costDelta).toFixed(2) + ')';
    } else if (costAfter.totalCostCents === costBefore.totalCostCents && !samePlan && (bSt.driverCount !== aSt.driverCount || bSt.totalWaitSec !== aSt.totalWaitSec || bSt.handoverCount !== aSt.handoverCount)) {
      improvementKind = 'tie_break_improvement';
      isCostSaving = false;
      improvementLabel = 'Cost-neutral tie-break improvement';
    } else if (costAfter.totalCostCents > costBefore.totalCostCents && auditBefore.valid && auditAfter.valid) {
      improvementKind = 'objective_tradeoff';
      isCostSaving = false;
      improvementLabel = 'Non-cost objective trade-off (+' + lc.currency + ' ' + costDelta.toFixed(2) + ')';
    }

    return {
      rows,
      laborConfig: lc,
      dutyConfig: dutyCfg,
      costBefore,
      costAfter,
      costDelta,
      costDeltaPct: pctChange(costBefore.totalCost, costAfter.totalCost),
      arithmeticBefore: arithBefore,
      arithmeticAfter: arithAfter,
      arithmeticOk: arithBefore.ok && arithAfter.ok,
      auditBefore,
      auditAfter,
      improvementKind,
      isCostSaving,
      improvementLabel,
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
    const blockPrevMap = buildBlockPrevMap(byBlock);

    const notes = [];
    const candidates = [];

    const tryCandidate = (strategy, pieces) => {
      if (!pieces || !pieces.length) return;
      const st = assembleState({ pieces, lockedDrivers, lockedAssignments, lockedBreaks, unassignedReasons, dayInfo, cfg: evalCfg });
      const ev = DC.evaluate(st, dayInfo, evalCfg);
      const cost = computeLaborCost(ev, lc, evalCfg);
      candidates.push({ strategy, state: st, evalData: ev, cost });
    };

    // Candidate 1: Exact within-block DP (true labor cost objective)
    const dpPieces = [];
    let dpAllExact = true;
    for (const bk of blockKeys) {
      const list = byBlock.get(bk).sort((a, b) => a.start - b.start || a.end - b.end || compareId(a.id, b.id));
      const res = solveBlockDP(list, evalCfg, lc, allowOt);
      if (res.exact) {
        dpPieces.push(...res.pieces);
      } else {
        dpAllExact = false;
        const subDay = { day: dayInfo ? dayInfo.day : 0, vehicles: [{ block: bk === '__UNBLOCKED__' ? '' : bk, runs: list }], unassigned: [] };
        const fbState = DC.generateDuties(subDay, { ...evalCfg, allowVehicleChanges: false });
        const fbEval = DC.evaluate(fbState, subDay, { ...evalCfg, allowVehicleChanges: false });
        for (const d of fbEval.duties) {
          if (!d.trips.length) continue;
          const p = buildFeasiblePiece(d.trips, evalCfg, lc, { allowVehicleChanges: false, allowOvertime: allowOt });
          if (p) dpPieces.push(p);
          else {
            const c = dutyCostRawFromSec(d, lc, evalCfg);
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
              workedPaidSec: c.workedPaidSec,
              guaranteeTopUpSec: c.guaranteeTopUpSec,
              billedPaidSec: c.billedPaidSec,
              spanSec: d.spanSec,
              overtimeSec: c.overtimeSec,
              vcCount: 0,
              costRaw: c.totalCostRaw,
              costCents: toCentsInt(c.totalCostRaw),
            });
          }
        }
      }
    }
    if (dpPieces.length) {
      tryCandidate(dpAllExact ? 'within_block_dp' : 'within_block_dp_partial', dpPieces);
      const dpRefined = refineDutiesLocalSearch(dpPieces, evalCfg, lc, allowOt, false, blockPrevMap);
      tryCandidate('within_block_dp_refined', dpRefined);
    }

    // Candidate 1b: Within-block DP minimizing duties first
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

    // Candidate 2+: True-cost cross-block optimization (ONLY when allowVehicleChanges is enabled!)
    if (allowVc && dpPieces.length > 1) {
      const lsOpts = { maxDuties: lc.objective === 'idle_first' ? Infinity : baseEval.stats.driverCount };
      const mergedA = mergePiecesIntoDuties(dpPieces, evalCfg, lc, allowOt);
      tryCandidate('cross_block_hungarian', mergedA);
      const refinedA = refineDutiesLocalSearch(mergedA, evalCfg, lc, allowOt, true, blockPrevMap, lsOpts);
      tryCandidate('cross_block_hungarian_refined', refinedA);

      const halfPieces = splitPiecesForMatching(dpPieces, evalCfg, lc, Math.round(cfg.maxWorkingTimeSec * 0.6), allowOt);
      if (halfPieces.length !== dpPieces.length) {
        const mergedB = mergePiecesIntoDuties(halfPieces, evalCfg, lc, allowOt);
        tryCandidate('cross_block_split_hungarian', mergedB);
      }

      // Deterministic spell-based Hungarian matching + exact-cost local search refinement
      const rawSeedConfigs = [
        { min: 180, stagger: 0 },
        { min: 210, stagger: 0 },
        { min: 240, stagger: 0 },
        { min: 270, stagger: 0 },
        { min: 210, stagger: 0.6 },
        { min: 240, stagger: 0.6 },
        { min: 270, stagger: 0.6 },
      ];
      const seedSpecs = [];
      for (const sc of rawSeedConfigs) {
        const targetSec = sc.min * 60;
        if (targetSec > cfg.maxContinuousSec + 1800) continue;
        // Pure cost seed (optimal when guarantee/fixed fee prices duties)
        seedSpecs.push({ name: 'spells_' + sc.min + 'm' + (sc.stagger ? '_st' : ''), targetSec, stagger: sc.stagger, dutyBonusCents: 0, maxAddedWaitSec: 3600 });
        // Consolidated seed (matches spells so <= baseline.duties valid candidates exist even in €0 fixed control)
        if (lc.objective === 'cost_first') {
          seedSpecs.push({ name: 'spells_' + sc.min + 'm' + (sc.stagger ? '_st' : '') + '_consol', targetSec, stagger: sc.stagger, dutyBonusCents: 500000, maxAddedWaitSec: 5400 });
        }
      }

      for (const spec of seedSpecs) {
        const seedPieces = buildConsolidatedCrossBlock(byBlock, blockKeys, evalCfg, lc, spec.targetSec, allowOt, {
          staggerPhase: spec.stagger,
          dutyBonusCents: spec.dutyBonusCents,
          maxAddedWaitSec: spec.maxAddedWaitSec,
          strictCost: spec.dutyBonusCents === 0 && lc.objective === 'cost_first',
        });
        if (spec.dutyBonusCents > 0) {
          tryCandidate('cross_block_' + spec.name + '_seed', seedPieces);
        }
        const refined = refineDutiesLocalSearch(seedPieces, evalCfg, lc, allowOt, true, blockPrevMap, lsOpts);
        tryCandidate('cross_block_' + spec.name, refined);
      }

      // Also refine the baseline state's exact partition (when valid under vehicle changes) as a seed
      if (baseEval.duties.length > 0 && baseEval.stats.conflictCount === 0 && baseEval.stats.unknownTransferCount === 0) {
        const basePieces = [];
        let okBase = true;
        for (const d of baseEval.duties) {
          if (!d.trips.length) continue;
          const p = buildFeasiblePiece(d.trips, evalCfg, lc, { allowVehicleChanges: true, allowOvertime: allowOt });
          if (!p) { okBase = false; break; }
          basePieces.push(p);
        }
        if (okBase && basePieces.length) {
          const refBase = refineDutiesLocalSearch(basePieces, evalCfg, lc, allowOt, true, blockPrevMap, lsOpts);
          tryCandidate('baseline_refined', refBase);
        }
      }
    }

    // Select the single best feasible candidate strictly by active objective.
    // Prefer candidates with driverCount <= baseline.duties (no degenerate stub-duty explosion).
    // Only fall back to > baseline.duties if NO valid candidate fits within baseline.duties!
    const validCandidates = candidates.filter((cand) => isStrictlyBetterThanBaseline(cand.evalData, cand.cost, baseEval, baseCost, lc.objective, allowVc));
    const cappedPool = lc.objective === 'idle_first'
      ? validCandidates
      : validCandidates.filter((cand) => cand.evalData.stats.driverCount <= baseEval.stats.driverCount);
    const pool = cappedPool.length > 0 ? cappedPool : validCandidates;

    let best = null;
    for (const cand of pool) {
      if (!best || isBetterCandidate(cand.evalData, cand.cost, best.evalData, best.cost, lc.objective)) {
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
    for (const w of baseCost.staleAssumptions) notes.push('Assumption note: ' + w);

    const improved = Boolean(best);
    const chosenState = improved ? best.state : DC.cloneState(baseState);
    const chosenEval = improved ? best.evalData : baseEval;
    const chosenStrategy = improved ? best.strategy : 'kept_baseline';
    const comparison = buildComparison(baseEval, chosenEval, lc, evalCfg);

    if (!improved) {
      let msg = 'No cheaper feasible improvement found under the active rules, transfers, and objective. Existing plan is kept unchanged.';
      if (!allowVc && baseAudit.hasRuleViolations) {
        msg += ' Tip: when single-block turnarounds are shorter than the configured break duration, enabling cross-block vehicle changes (known transfers only) may allow breaks during terminal relief.';
      }
      notes.push(msg);
    } else if (comparison.improvementKind === 'invalid_baseline_correction') {
      notes.push('Proposal via "' + chosenStrategy + '": ' + comparison.improvementLabel + '. Review before applying — nothing is applied automatically.');
    } else {
      notes.push('Proposal via "' + chosenStrategy + '": ' + comparison.improvementLabel + '. Review before applying — nothing is applied automatically.');
    }

    const t1 = typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now();

    return {
      ok: true,
      improved,
      feasibleToApply: improved && comparison.arithmeticOk,
      status: improved ? 'improved' : 'no_improvement',
      improvementKind: comparison.improvementKind,
      isCostSaving: comparison.isCostSaving,
      improvementLabel: comparison.improvementLabel,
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
        topUpHours: Math.round((c.cost.totalGuaranteeTopUpSec / 3600) * 100) / 100,
        waitMin: Math.round((c.evalData.stats.totalWaitSec / 60) * 10) / 10,
        handovers: c.evalData.stats.handoverCount,
        conflicts: c.evalData.stats.conflictCount,
        unknownTransfers: c.evalData.stats.unknownTransferCount,
        ruleWarnings: c.evalData.stats.assumptionNoticeCount,
        feasibleImprovement: isStrictlyBetterThanBaseline(c.evalData, c.cost, baseEval, baseCost, lc.objective, allowVc),
      })),
    };
  }

  return Object.freeze({
    ALLOWED_CURRENCIES,
    OBJECTIVES,
    DEFAULT_LABOR_CONFIG,
    roundCents,
    normalizeLaborConfig,
    detectStaleAssumptions,
    computeLaborCost,
    verifyArithmetic,
    auditPlan,
    buildComparison,
    buildFeasiblePiece,
    solveBlockDP,
    optimizeDuties,
  });
}));
