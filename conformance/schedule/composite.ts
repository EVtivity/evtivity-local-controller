// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * The runner's own composite schedule calculator. It turns the charging
 * profiles a runner station holds into the limit that station enforces at a point in time, by the
 * rules of the specification only, so the suite never judges the controller with the controller's
 * own rules (`@evtivity/load-rules` is never used here).
 *
 * OCPP 2.x rules (OCPP 2.1 Edition 2 Part 2, sections 3.5 to 3.8 and K08):
 * - Per purpose, the leading schedule at a time is the one that has a period defined for that time
 *   and belongs to the valid profile with the highest stack level (3.6); a profile on EVSE 0 is
 *   active on all EVSEs (3.5).
 * - The composite is the lowest limit among the leading schedules of ChargingStationMaxProfile,
 *   ChargingStationExternalConstraints and TxDefaultProfile or TxProfile (K08.FR.04); a TxProfile
 *   overrules the TxDefaultProfile (3.6, situation 2), a PriorityCharging profile in use overrules
 *   both (3.6).
 * - A LocalGeneration profile adds its capacity on top (3.6, K08.FR.04).
 * - On EVSE 0 the ChargingStationMaxProfile limit is the limit for all EVSEs combined (3.6).
 * - Without a transaction, the TxDefaultProfile counts as if a transaction were ongoing (K08.FR.06).
 * - numberPhases: the lowest value of the periods merged (3.8); absent means 3 (AC).
 *
 * OCPP 1.6 rules (OCPP 1.6 Edition 2, sections 3.13.1 to 3.13.3):
 * - Per purpose, the prevailing profile is the valid one with the highest stackLevel (3.13.2);
 *   once a schedule's duration ends it no longer prevails (the NOTE of 3.13.2: only a schedule
 *   without a duration never falls back).
 * - A TxProfile overrules the TxDefaultProfile for its transaction (3.13.1).
 * - A TxDefaultProfile on a connector above 0 replaces the connector 0 one for that connector
 *   (3.13.1), whatever their stack levels.
 * - The composite is the minimum of ChargePointMaxProfile and TxProfile (or TxDefaultProfile)
 *   (3.13.3); ChargePointMaxProfile on connector 0 is the limit for all connectors combined.
 *
 * Limits are returned in W. A schedule in A converts with the nominal voltage and the period's
 * phases (W = A x V x phases), as the CSMS and the stations of the runner both assume 230 V AC.
 */

export type StackRules = '2.x' | '1.6';

/** A profile a station holds, on its EVSE (1.6: connector). */
export interface HeldProfileInput {
  evseId: number;
  profile: Record<string, unknown>;
  /** When the station received it (a fallback start for an Absolute schedule without one). */
  receivedAtMs?: number;
}

/** A transaction on an EVSE. */
export interface TransactionInput {
  id?: string | number;
  startedAtMs: number;
}

export interface CompositeContext {
  rules: StackRules;
  /** Transactions per EVSE (1.6: connector). */
  transactions?: ReadonlyMap<number, TransactionInput>;
  /** Phase to neutral voltage for A schedules (default 230). */
  voltageV?: number;
  /** EVSEs whose transaction runs in priority charging (2.1, K21). */
  priority?: ReadonlySet<number>;
}

type Purpose =
  | 'ChargingStationMaxProfile'
  | 'ChargingStationExternalConstraints'
  | 'TxDefaultProfile'
  | 'TxProfile'
  | 'PriorityCharging'
  | 'LocalGeneration';

interface Normalized {
  id: number | undefined;
  evseId: number;
  stackLevel: number;
  /** A Purpose, or another value for an unknown purpose. */
  purpose: string;
  kind: string;
  recurrency: string | undefined;
  validFrom: number | undefined;
  validTo: number | undefined;
  transactionId: string | number | undefined;
  schedule: Schedule | undefined;
  receivedAtMs: number | undefined;
}

interface Period {
  startPeriod: number;
  limit: number;
  limitL2: number | undefined;
  limitL3: number | undefined;
  numberPhases: number | undefined;
}

interface Schedule {
  startSchedule: number | undefined;
  duration: number | undefined;
  unit: string;
  periods: Period[];
}

const DAY_S = 86_400;
const WEEK_S = 7 * DAY_S;

function num(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** An ISO time; a time without an offset counts as UTC (the specification examples omit it). */
function time(v: unknown): number | undefined {
  if (typeof v !== 'string') return undefined;
  const zoned = /([zZ]|[+-]\d\d:?\d\d)$/.test(v) ? v : `${v}Z`;
  const ms = Date.parse(zoned);
  return Number.isFinite(ms) ? ms : undefined;
}

function normalizeSchedule(raw: unknown): Schedule | undefined {
  const s = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
  if (typeof s !== 'object') return undefined;
  const periods = ((s['chargingSchedulePeriod'] ?? []) as Record<string, unknown>[])
    .map((p): Period => ({
      startPeriod: num(p['startPeriod']) ?? 0,
      limit: num(p['limit']) ?? Number.POSITIVE_INFINITY,
      limitL2: num(p['limit_L2']),
      limitL3: num(p['limit_L3']),
      numberPhases: num(p['numberPhases']),
    }))
    .sort((a, b) => a.startPeriod - b.startPeriod);
  return {
    startSchedule: time(s['startSchedule']),
    duration: num(s['duration']),
    unit: typeof s['chargingRateUnit'] === 'string' ? s['chargingRateUnit'] : 'W',
    periods,
  };
}

/** One profile in a version-neutral form (1.6 names mapped to the 2.x ones). */
export function normalize(input: HeldProfileInput): Normalized {
  const p = input.profile;
  const purposeRaw = String(p['chargingProfilePurpose']);
  const purpose = purposeRaw === 'ChargePointMaxProfile' ? 'ChargingStationMaxProfile' : purposeRaw;
  const transactionId = p['transactionId'];
  return {
    id: num(p['id'] ?? p['chargingProfileId']),
    evseId: input.evseId,
    stackLevel: num(p['stackLevel']) ?? 0,
    purpose,
    kind: String(p['chargingProfileKind']),
    recurrency: typeof p['recurrencyKind'] === 'string' ? p['recurrencyKind'] : undefined,
    validFrom: time(p['validFrom']),
    validTo: time(p['validTo']),
    transactionId:
      typeof transactionId === 'string' || typeof transactionId === 'number'
        ? transactionId
        : undefined,
    schedule: normalizeSchedule(p['chargingSchedule']),
    receivedAtMs: input.receivedAtMs,
  };
}

/** The schedule start of a profile at a time, or undefined when it has not started. */
function scheduleStart(
  n: Normalized,
  atMs: number,
  ctx: CompositeContext,
  evseId: number,
): number | undefined {
  const s = n.schedule;
  if (s === undefined) return undefined;
  if (n.kind === 'Relative') {
    // The transaction start; without a transaction, as if one starts now (K08.FR.06).
    return ctx.transactions?.get(evseId)?.startedAtMs ?? atMs;
  }
  if (n.kind === 'Recurring') {
    const base = s.startSchedule ?? n.receivedAtMs;
    if (base === undefined) return undefined;
    const periodMs = (n.recurrency === 'Weekly' ? WEEK_S : DAY_S) * 1000;
    if (atMs < base) return undefined;
    return base + Math.floor((atMs - base) / periodMs) * periodMs;
  }
  return s.startSchedule ?? n.receivedAtMs;
}

/** The limit in W of one schedule period. */
function periodW(period: Period, unit: string, voltageV: number): number {
  if (unit !== 'A') return period.limit;
  const phases = period.numberPhases ?? 3;
  if (period.limitL2 !== undefined || period.limitL3 !== undefined) {
    const l1 = period.limit;
    const sum = l1 + (period.limitL2 ?? l1) + (phases === 3 ? (period.limitL3 ?? l1) : 0);
    return sum * voltageV;
  }
  return period.limit * voltageV * phases;
}

/** The active period of a profile at a time on an EVSE, with its phases; undefined: none. */
function activePeriod(
  n: Normalized,
  atMs: number,
  ctx: CompositeContext,
  evseId: number,
): { w: number; phases: number } | undefined {
  if (n.validFrom !== undefined && atMs < n.validFrom) return undefined;
  if (n.validTo !== undefined && atMs >= n.validTo) return undefined;
  const s = n.schedule;
  if (s === undefined) return undefined;
  const start = scheduleStart(n, atMs, ctx, evseId);
  if (start === undefined || atMs < start) return undefined;
  const elapsedS = (atMs - start) / 1000;
  if (s.duration !== undefined && elapsedS >= s.duration) return undefined;
  const period = s.periods.filter((p) => p.startPeriod <= elapsedS).at(-1);
  if (period === undefined) return undefined;
  return { w: periodW(period, s.unit, ctx.voltageV ?? 230), phases: period.numberPhases ?? 3 };
}

/** Whether a TxProfile belongs to the transaction on the EVSE. */
function txMatches(n: Normalized, evseId: number, ctx: CompositeContext): boolean {
  const tx = ctx.transactions?.get(evseId);
  if (tx === undefined) return false;
  return (
    n.transactionId === undefined ||
    tx.id === undefined ||
    String(n.transactionId) === String(tx.id)
  );
}

/**
 * The leading active period of a purpose for an EVSE at a time: the highest stack level among the
 * valid profiles with a period then (2.x 3.6, 1.6 3.13.2). `evseScope` names the EVSEs whose
 * profiles count (the EVSE itself, and EVSE 0 for the per-EVSE purposes).
 */
function leading(
  all: Normalized[],
  purpose: Purpose,
  evseScope: number[],
  atMs: number,
  ctx: CompositeContext,
  evseId: number,
): { w: number; phases: number; profile: Normalized } | undefined {
  let candidates = all.filter((n) => n.purpose === purpose && evseScope.includes(n.evseId));
  if (purpose === 'TxProfile') candidates = candidates.filter((n) => txMatches(n, evseId, ctx));
  if (ctx.rules === '1.6' && purpose === 'TxDefaultProfile' && evseId !== 0) {
    // 1.6 3.13.1: a connector TxDefaultProfile replaces the connector 0 one for that connector.
    const own = candidates.filter((n) => n.evseId === evseId);
    if (own.length > 0) candidates = own;
  }
  let best: { w: number; phases: number; profile: Normalized } | undefined;
  for (const n of candidates) {
    const active = activePeriod(n, atMs, ctx, evseId);
    if (active === undefined) continue;
    if (best === undefined || n.stackLevel > best.profile.stackLevel)
      best = { ...active, profile: n };
  }
  return best;
}

export interface EvseComposite {
  /** The composite limit in W; +Infinity when no profile limits the EVSE. */
  w: number;
  /** The lowest numberPhases of the merged periods (3.8); undefined without a limit. */
  phases: number | undefined;
  /** Ids of the leading profiles that were merged (for step texts). */
  leadingIds: (number | undefined)[];
}

/**
 * The composite limit of one EVSE above 0 at a time (2.x K08.FR.04, 1.6 3.13.3), from the
 * profiles on that EVSE and the per-EVSE purposes of EVSE 0 (TxDefaultProfile, and the 2.x
 * ExternalConstraints and LocalGeneration of the EVSE itself). The EVSE 0 station maximum is a
 * limit of the whole station and counts in `stationLimitW`, not here.
 */
export function evseComposite(
  profiles: readonly HeldProfileInput[],
  evseId: number,
  atMs: number,
  ctx: CompositeContext,
): EvseComposite {
  const all = profiles.map(normalize);
  const merged: { w: number; phases: number; profile: Normalized }[] = [];
  const add = (v: { w: number; phases: number; profile: Normalized } | undefined): void => {
    if (v !== undefined) merged.push(v);
  };
  add(leading(all, 'ChargingStationMaxProfile', [evseId], atMs, ctx, evseId));
  if (ctx.rules === '2.x') {
    add(leading(all, 'ChargingStationExternalConstraints', [evseId], atMs, ctx, evseId));
  }
  const priority =
    ctx.rules === '2.x' && ctx.priority?.has(evseId) === true
      ? leading(all, 'PriorityCharging', [evseId, 0], atMs, ctx, evseId)
      : undefined;
  if (priority !== undefined) add(priority);
  else {
    add(
      leading(all, 'TxProfile', [evseId], atMs, ctx, evseId) ??
        leading(all, 'TxDefaultProfile', [evseId, 0], atMs, ctx, evseId),
    );
  }
  let w = Number.POSITIVE_INFINITY;
  let phases: number | undefined;
  for (const m of merged) {
    w = Math.min(w, m.w);
    phases = phases === undefined ? m.phases : Math.min(phases, m.phases);
  }
  if (ctx.rules === '2.x') {
    const gen = leading(all, 'LocalGeneration', [evseId], atMs, ctx, evseId);
    if (gen !== undefined && Number.isFinite(w)) w += gen.w;
  }
  return { w, phases, leadingIds: merged.map((m) => m.profile.id) };
}

/**
 * The limit of a whole station at a time, in W: the sum over its EVSEs of each EVSE's composite
 * capped at its rating, bounded by the EVSE 0 station maximum and (2.x) EVSE 0 external
 * constraints, which are limits of all EVSEs combined (2.x 3.6, 1.6 3.13.3), plus an EVSE 0
 * LocalGeneration capacity (2.1 3.6).
 */
export function stationLimitW(
  profiles: readonly HeldProfileInput[],
  evseRatingsW: ReadonlyMap<number, number>,
  atMs: number,
  ctx: CompositeContext,
): number {
  const all = profiles.map(normalize);
  let sum = 0;
  for (const [evseId, rating] of evseRatingsW) {
    sum += Math.min(rating, evseComposite(profiles, evseId, atMs, ctx).w);
  }
  let w = sum;
  const max = leading(all, 'ChargingStationMaxProfile', [0], atMs, ctx, 0);
  if (max !== undefined) w = Math.min(w, max.w);
  if (ctx.rules === '2.x') {
    const ext = leading(all, 'ChargingStationExternalConstraints', [0], atMs, ctx, 0);
    if (ext !== undefined) w = Math.min(w, ext.w);
    const gen = leading(all, 'LocalGeneration', [0], atMs, ctx, 0);
    if (gen !== undefined) w += gen.w;
  }
  return w;
}

/**
 * The next time after `fromMs` at which any held profile could change its limit (a period start,
 * a schedule end, validFrom or validTo), bounded by `untilMs`; the checker samples there too.
 */
export function nextChange(
  profiles: readonly HeldProfileInput[],
  fromMs: number,
  untilMs: number,
  ctx: CompositeContext,
): number {
  let next = untilMs;
  const consider = (t: number | undefined): void => {
    if (t !== undefined && t > fromMs && t < next) next = t;
  };
  for (const input of profiles) {
    const n = normalize(input);
    consider(n.validFrom);
    consider(n.validTo);
    const start = scheduleStart(n, fromMs, ctx, n.evseId === 0 ? 1 : n.evseId);
    if (start === undefined || n.schedule === undefined) {
      consider(n.schedule?.startSchedule);
      continue;
    }
    for (const p of n.schedule.periods) consider(start + p.startPeriod * 1000);
    if (n.schedule.duration !== undefined) consider(start + n.schedule.duration * 1000);
  }
  return next;
}
