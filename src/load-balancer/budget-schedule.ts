// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { conductorFactor } from '@evtivity/load-rules/load-allocation';

/**
 * The CSMS budget schedule (the design plan, section 2.6, safety
 * spec B1 and B2): the budget `ChargingStationMaxProfile` is evaluated at the cycle's time from
 * all of its schedule (OCPP 2.1 Part 2 K01, charging profiles; 3.5 to 3.8), not from its first
 * period alone. `@evtivity/load-rules` has no schedule evaluator yet (open decision: move one
 * there for the CSMS and the controller); this is controller code, not a copy of CSMS code.
 */

/** The zone root the budget converts with (an A budget is per phase). */
export interface BudgetRate {
  /** The zone root's voltage, V. */
  voltageV: number;
  /** The zone root's conductor phases. */
  phases: number;
}

interface Period {
  startS: number;
  limit: number;
  limitL2?: number;
  limitL3?: number;
  phases?: number;
}

interface Schedule {
  unit: 'A' | 'W';
  startMs?: number;
  durationS?: number;
  periods: Period[];
}

export interface BudgetSchedule {
  kind: 'Absolute' | 'Recurring' | 'Relative';
  recurrencyMs?: number;
  validFromMs?: number;
  /** Where a Relative schedule, or one without startSchedule, counts from. */
  receivedAtMs: number;
  schedules: Schedule[];
}

const DAY_MS = 86_400_000;
const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

function time(v: unknown): number | undefined | null {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
}

function record(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

/**
 * Reads a budget profile; null when the controller cannot evaluate it (the profile is then
 * Rejected): an unknown kind, a Recurring one without recurrency or start, a unit other than A
 * or W, local time or a random delay, a negative duration, a period list that is empty, does not
 * start at 0 or does not increase, or a limit that is not a number of 0 or more.
 */
export function parseBudgetSchedule(
  profile: Record<string, unknown>,
  receivedAtMs: number,
): BudgetSchedule | null {
  const kind = profile['chargingProfileKind'];
  if (kind !== 'Absolute' && kind !== 'Recurring' && kind !== 'Relative') return null;
  const validFromMs = time(profile['validFrom']);
  if (validFromMs === null) return null;
  let recurrencyMs: number | undefined;
  if (kind === 'Recurring') {
    const r = profile['recurrencyKind'];
    if (r !== 'Daily' && r !== 'Weekly') return null;
    recurrencyMs = r === 'Daily' ? DAY_MS : 7 * DAY_MS;
  }
  const raw = profile['chargingSchedule'];
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const schedules: Schedule[] = [];
  for (const item of raw as unknown[]) {
    const s = record(item);
    if (s === undefined) return null;
    if (s['useLocalTime'] === true) return null;
    if (s['randomizedDelay'] !== undefined && s['randomizedDelay'] !== 0) return null;
    const unit = s['chargingRateUnit'];
    if (unit !== 'A' && unit !== 'W') return null;
    const startMs = time(s['startSchedule']);
    if (startMs === null) return null;
    if (kind === 'Recurring' && startMs === undefined) return null;
    const duration = s['duration'];
    if (duration !== undefined && (!finite(duration) || duration < 0)) return null;
    const rawPeriods = s['chargingSchedulePeriod'];
    if (!Array.isArray(rawPeriods) || rawPeriods.length === 0) return null;
    const periods: Period[] = [];
    for (const rp of rawPeriods as unknown[]) {
      const p = record(rp);
      if (p === undefined || !finite(p['startPeriod']) || !finite(p['limit'])) return null;
      const limits = [p['limit'], p['limit_L2'], p['limit_L3']];
      if (limits.some((l) => l !== undefined && (!finite(l) || l < 0))) return null;
      const phases = p['numberPhases'];
      if (phases !== undefined && (!finite(phases) || phases < 1 || phases > 3)) return null;
      const period: Period = { startS: p['startPeriod'], limit: p['limit'] };
      if (finite(p['limit_L2'])) period.limitL2 = p['limit_L2'];
      if (finite(p['limit_L3'])) period.limitL3 = p['limit_L3'];
      if (finite(phases)) period.phases = phases;
      periods.push(period);
    }
    if (periods[0]?.startS !== 0) return null;
    for (let i = 1; i < periods.length; i++) {
      if ((periods[i]?.startS ?? 0) <= (periods[i - 1]?.startS ?? 0)) return null;
    }
    const schedule: Schedule = { unit, periods };
    if (startMs !== undefined && kind !== 'Relative') schedule.startMs = startMs;
    if (finite(duration)) schedule.durationS = duration;
    schedules.push(schedule);
  }
  const out: BudgetSchedule = { kind, receivedAtMs, schedules };
  if (recurrencyMs !== undefined) out.recurrencyMs = recurrencyMs;
  if (validFromMs !== undefined) out.validFromMs = validFromMs;
  return out;
}

/**
 * The kW a period allows the zone. W: the zone total; with limit_L2 or limit_L3 (2.1) W per
 * phase, the lowest phase times the root's phases. A: per phase at the root voltage, the lowest
 * phase, on the lower of the period's numberPhases and the root's conductor phases.
 */
function periodKw(p: Period, unit: 'A' | 'W', rate: BudgetRate): number {
  const lowest = Math.min(p.limit, p.limitL2 ?? Infinity, p.limitL3 ?? Infinity);
  if (unit === 'W') {
    if (p.limitL2 !== undefined || p.limitL3 !== undefined) return (lowest * rate.phases) / 1000;
    return p.limit / 1000;
  }
  const phases = Math.min(rate.phases, p.phases ?? rate.phases);
  return (lowest * rate.voltageV * conductorFactor(phases)) / 1000;
}

function originMs(b: BudgetSchedule, s: Schedule): number {
  return b.kind === 'Relative' || s.startMs === undefined ? b.receivedAtMs : s.startMs;
}

/** The period of a schedule at `t`, or null (not valid yet, not started, past its duration). */
function periodAt(b: BudgetSchedule, s: Schedule, t: number): Period | null {
  if (b.validFromMs !== undefined && t < b.validFromMs) return null;
  const origin = originMs(b, s);
  if (t < origin) return null;
  let offsetMs = t - origin;
  if (b.recurrencyMs !== undefined) offsetMs %= b.recurrencyMs;
  const offsetS = offsetMs / 1000;
  if (s.durationS !== undefined && offsetS >= s.durationS) return null;
  let found: Period | null = null;
  for (const p of s.periods) if (p.startS <= offsetS) found = p;
  return found;
}

/** The lowest limit of every period of the profile, kW (B2: the value of a time with no period). */
export function lowestBudgetKw(b: BudgetSchedule, rate: BudgetRate): number {
  let lowest = Infinity;
  for (const s of b.schedules) {
    for (const p of s.periods) lowest = Math.min(lowest, periodKw(p, s.unit, rate));
  }
  return Number.isFinite(lowest) ? lowest : 0;
}

/** The budget at `t`, kW: the lowest schedule's period; the lowest limit when one has none. */
function budgetAt(b: BudgetSchedule, rate: BudgetRate, t: number): number {
  let kw = Infinity;
  for (const s of b.schedules) {
    const p = periodAt(b, s, t);
    kw = Math.min(kw, p === null ? lowestBudgetKw(b, rate) : periodKw(p, s.unit, rate));
  }
  return Number.isFinite(kw) ? kw : 0;
}

/** The times in (from, to] at which the budget may change. */
function changesIn(b: BudgetSchedule, from: number, to: number): number[] {
  const times: number[] = [];
  const add = (t: number | undefined): void => {
    if (t !== undefined && t > from && t <= to) times.push(t);
  };
  add(b.validFromMs);
  for (const s of b.schedules) {
    const origin = originMs(b, s);
    add(origin);
    const offsets = [
      ...s.periods.map((p) => p.startS),
      ...(s.durationS === undefined ? [] : [s.durationS]),
    ];
    const rec = b.recurrencyMs;
    const bases =
      rec === undefined
        ? [origin]
        : [0, 1].map((k) => origin + (Math.floor(Math.max(0, from - origin) / rec) + k) * rec);
    for (const base of bases) for (const o of offsets) add(base + o * 1000);
  }
  return times;
}

/**
 * `budgetScheduleKw` of the safety spec (B1): the lowest budget the profile allows at any time in
 * [fromMs, toMs], so a lower period counts before it starts.
 */
export function budgetScheduleKw(
  b: BudgetSchedule,
  rate: BudgetRate,
  fromMs: number,
  toMs: number,
): number {
  let kw = budgetAt(b, rate, fromMs);
  for (const t of changesIn(b, fromMs, toMs)) kw = Math.min(kw, budgetAt(b, rate, t));
  return kw;
}
