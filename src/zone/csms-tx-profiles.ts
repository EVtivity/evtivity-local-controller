// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { conductorFactor } from '@evtivity/load-rules/load-allocation';
import { LOAD_MANAGEMENT_CYCLE_MS } from '@evtivity/load-rules/load-management-model';
import type { Logger } from '../lib/logger.js';
import { systemScheduler } from '../lib/scheduler.js';
import { clearedBy, type ClearRequest, type StationProfile } from './clear-effect.js';

/**
 * CSMS transaction limits held by the controller (OCA "Local Controllers in OCPP 2.x" v1.0,
 * LC01.FR.030; safety spec U12). A CSMS SetChargingProfile with purpose TxProfile or
 * TxDefaultProfile to a member the controller limits never reaches the station: the controller
 * answers it, stores it per member, EVSE and transaction, and applies it itself (`evseCaps`):
 * the zone cycle counts each charging EVSE at no more than the profile's value and sends the
 * station the controller's own TxProfile per EVSE and transaction, never above the CSMS value
 * nor above the controller's allocation (`src/load-balancer/tx-limits.ts`). The CSMS's replies
 * for these profiles come from this store, never from the controller's own profiles.
 *
 * The one reader and writer of the stored profiles (key CSMS_TX_PROFILES_KEY).
 */

export const TX_PURPOSES: ReadonlySet<string> = new Set(['TxProfile', 'TxDefaultProfile']);

/** The store key of the profiles, one JSON list for every member. */
export const CSMS_TX_PROFILES_KEY = 'lc:csmsTxProfiles';

/**
 * The store key of the start of each transaction a held profile may count from (review M3): a
 * relative schedule needs it after a restart, when the zone state no longer knows it.
 */
export const CSMS_TX_STARTS_KEY = 'lc:csmsTxStarts';

/**
 * The store key of the members that hold profiles (review M5), written beside the profiles: when
 * the profile list does not read, only these members are held, and the marker stays until the
 * CSMS writes each of them again. `"*"`: every member.
 */
export const CSMS_TX_MEMBERS_KEY = 'lc:csmsTxMembers';

/**
 * Forwarded CSMS station maximums of limited members (redesign plan 2026-12-20, U14, F12): the
 * controller's own station maximum at the top stack level leads that purpose on the station, so a
 * lower CSMS one would be lost; the controller caps the member at it instead.
 */
export const CSMS_STATION_CAPS_KEY = 'lc:csmsStationCaps';

/** The members with station caps, kept beside the caps: who to hold when the caps do not read. */
export const CSMS_STATION_CAP_MEMBERS_KEY = 'lc:csmsStationCapMembers';

/**
 * Removes the stored CSMS limits of every member, before `load` reads them (the CSMS that set
 * them changed). The controller's own limits are not stored here and stay.
 */
export function clearHeldCsmsLimits(store: {
  setConfig(entries: Record<string, string>): Promise<void>;
}): Promise<void> {
  return store.setConfig({
    [CSMS_TX_PROFILES_KEY]: '[]',
    [CSMS_TX_STARTS_KEY]: '{}',
    [CSMS_TX_MEMBERS_KEY]: '[]',
    [CSMS_STATION_CAPS_KEY]: '',
    [CSMS_STATION_CAP_MEMBERS_KEY]: '[]',
  });
}

/**
 * Members whose station caps are lost (F22, security review M1, M2): each counts at a 0 kW cap
 * until the CSMS sends it a new station maximum. Stored in the caps row, so a write and a restart
 * keep it. `all`: the member marker did not read either, so every member but the released ones.
 */
interface CapsLost {
  all: boolean;
  members: Set<string>;
  released: Set<string>;
}

/** A CSMS station maximum forwarded to a member, recorded before the forward. */
interface StoredStationCap {
  stationId: string;
  id: number;
  v16: boolean;
  stackLevel: number;
  profile: Record<string, unknown>;
  /** The station's answer: none yet, Accepted, or lost (a timeout keeps the cap). */
  state: 'sent' | 'accepted' | 'unknown';
  /** When it was forwarded: the origin of a relative schedule. */
  atMs: number;
}

function parseStationCaps(text: string): { caps: StoredStationCap[]; lost: CapsLost | null } {
  const row: unknown = JSON.parse(text);
  if (row === null || typeof row !== 'object' || Array.isArray(row)) throw new Error('not a row');
  const r0 = row as Record<string, unknown>;
  const parsed = r0['caps'];
  if (!Array.isArray(parsed)) throw new Error('not a list');
  const caps = parsed.map((raw) => {
    const r = raw !== null && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const profile = r['profile'];
    if (
      typeof r['stationId'] !== 'string' ||
      !Number.isInteger(r['id']) ||
      !Number.isInteger(r['stackLevel']) ||
      typeof r['v16'] !== 'boolean' ||
      typeof r['atMs'] !== 'number' ||
      !['sent', 'accepted', 'unknown'].includes(r['state'] as string) ||
      profile === null ||
      typeof profile !== 'object' ||
      Array.isArray(profile)
    ) {
      throw new Error('a station cap does not parse');
    }
    return r as unknown as StoredStationCap;
  });
  const lostRaw = r0['lost'];
  if (lostRaw === undefined) return { caps, lost: null };
  const l = lostRaw as Record<string, unknown> | null;
  const strings = (v: unknown): string[] => {
    if (!Array.isArray(v) || !v.every((x) => typeof x === 'string')) {
      throw new Error('a lost list does not parse');
    }
    return v;
  };
  if (l === null || typeof l['all'] !== 'boolean') throw new Error('a lost state does not parse');
  return {
    caps,
    lost: {
      all: l['all'],
      members: new Set(strings(l['members'])),
      released: new Set(strings(l['released'])),
    },
  };
}

/** How often a refused hand-back is tried before the profile is dropped (review L5). */
export const HAND_BACK_ATTEMPTS = 3;

/** How long the controller waits before it tries a refused hand-back again. */
export const HAND_BACK_RETRY_MS = 30_000;

/** The most profiles the controller holds for one member; more are Rejected. */
export const MAX_PROFILES_PER_MEMBER = 64;

/** The longest transaction id OCPP allows. */
const MAX_TRANSACTION_ID = 36;

/**
 * How far ahead a schedule counts, ms: a limit that goes down within this window counts from now,
 * so the lowered station limit is in force when the schedule lowers (three zone cycles). A limit
 * that goes up counts only once it applies.
 */
export const CAP_LOOKAHEAD_MS = 3 * LOAD_MANAGEMENT_CYCLE_MS;

export type TxPurpose = 'TxProfile' | 'TxDefaultProfile';

/** One held CSMS profile. `profile` is the profile as the CSMS sent it (re-serialized). */
export interface StoredTxProfile {
  stationId: string;
  v16: boolean;
  /** 2.x evseId, 1.6 connectorId; 0 applies to every EVSE (K01.FR.14). */
  evseId: number;
  id: number;
  purpose: TxPurpose;
  stackLevel: number;
  /** TxProfile only: the transaction it limits. */
  transactionId?: string;
  profile: Record<string, unknown>;
}

/** What the controller knows of a member's circuit and EVSEs (the zone configuration). */
export interface MemberCircuit {
  voltageV: number;
  phases: number;
  evses: readonly { evseNumber: number; kind: 'ac' | 'dc' }[];
}

/** A running session of a member EVSE (the zone state). */
export interface MemberSession {
  evseNumber: number;
  transactionId: string;
  /** The start the zone state knows: exact when `startSeen`, else no earlier than the real one. */
  startedAtMs: number;
  /**
   * False for a session the controller first saw mid-way (after a restart): its real start is
   * unknown, and only no later than `startedAtMs`. Absent counts as seen.
   */
  startSeen?: boolean;
}

export interface TxProfileStore {
  getConfig(key: string): Promise<string | null>;
  setConfig(entries: Record<string, string>): Promise<void>;
}

type Reply = Record<string, unknown>;

function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);

/** One schedule period, normalized. */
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

interface Normalized {
  kind: 'Absolute' | 'Recurring' | 'Relative';
  recurrencyMs?: number;
  validFromMs?: number;
  validToMs?: number;
  schedules: Schedule[];
}

const DAY_MS = 86_400_000;

/** Period keys the controller can enforce; any other key makes the profile Rejected. */
const PERIOD_KEYS = new Set([
  'startPeriod',
  'limit',
  'limit_L2',
  'limit_L3',
  'numberPhases',
  'phaseToUse',
  'operationMode',
  'customData',
]);

/** Schedule keys that only inform (ISO 15118 tariffs, signatures) or are checked below. */
const SCHEDULE_KEYS = new Set([
  'id',
  'startSchedule',
  'duration',
  'chargingRateUnit',
  'chargingSchedulePeriod',
  'minChargingRate',
  'powerTolerance',
  'signatureId',
  'digestValue',
  'useLocalTime',
  'randomizedDelay',
  'salesTariff',
  'absolutePriceSchedule',
  'priceLevelSchedule',
  'customData',
]);

const parseTime = (v: unknown): number | undefined | null => {
  if (v === undefined) return undefined;
  if (typeof v !== 'string') return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? ms : null;
};

/**
 * Normalizes a CSMS profile and checks the controller can enforce it on these EVSEs. Returns
 * the reason code of a refusal (OCPP 2.1 K01 recommended codes) or the normalized profile.
 */
export function normalizeProfile(
  profile: Record<string, unknown>,
  v16: boolean,
  circuit: MemberCircuit,
  evses: readonly { evseNumber: number; kind: 'ac' | 'dc' }[],
): Normalized | { reason: string } {
  const kind = profile['chargingProfileKind'];
  if (kind !== 'Absolute' && kind !== 'Recurring' && kind !== 'Relative') {
    // 2.1 Dynamic profiles change through dynUpdate; the controller cannot follow them.
    return { reason: 'InvalidSchedule' };
  }
  const validFromMs = parseTime(profile['validFrom']);
  const validToMs = parseTime(profile['validTo']);
  if (validFromMs === null || validToMs === null) return { reason: 'InvalidProfile' };
  let recurrencyMs: number | undefined;
  if (kind === 'Recurring') {
    const r = profile['recurrencyKind'];
    if (r !== 'Daily' && r !== 'Weekly') return { reason: 'InvalidSchedule' };
    recurrencyMs = r === 'Daily' ? DAY_MS : 7 * DAY_MS;
  }
  const raw = v16 ? [profile['chargingSchedule']] : profile['chargingSchedule'];
  if (!Array.isArray(raw) || raw.length === 0) return { reason: 'InvalidSchedule' };
  const hasDc = evses.some((e) => e.kind === 'dc');
  const hasAc = evses.some((e) => e.kind === 'ac');
  const schedules: Schedule[] = [];
  for (const item of raw as unknown[]) {
    const s = obj(item);
    if (s === undefined) return { reason: 'InvalidSchedule' };
    if (!v16 && Object.keys(s).some((k) => !SCHEDULE_KEYS.has(k))) {
      // limitAtSoC lowers a limit above a state of charge the controller does not read.
      return { reason: 'InvalidSchedule' };
    }
    // Local time needs the station's time zone; a random delay moves period starts.
    if (s['useLocalTime'] === true) return { reason: 'InvalidSchedule' };
    if (s['randomizedDelay'] !== undefined && s['randomizedDelay'] !== 0) {
      return { reason: 'InvalidSchedule' };
    }
    const unit = s['chargingRateUnit'];
    if (unit !== 'A' && unit !== 'W') return { reason: 'UnsupportedRateUnit' };
    // A DC current limit needs the DC voltage, which the controller does not know.
    if (unit === 'A' && hasDc) return { reason: 'UnsupportedRateUnit' };
    const startMs = parseTime(s['startSchedule']);
    if (startMs === null) return { reason: 'InvalidSchedule' };
    // K01.FR.40 and FR.41 (2.x). 1.6: an Absolute schedule without a start is relative to the
    // start of charging, and a Relative one ignores startSchedule.
    if (kind === 'Recurring' && startMs === undefined) return { reason: 'InvalidSchedule' };
    if (!v16 && kind === 'Absolute' && startMs === undefined) return { reason: 'InvalidSchedule' };
    if (!v16 && kind === 'Relative' && startMs !== undefined) return { reason: 'InvalidSchedule' };
    const duration = s['duration'];
    if (duration !== undefined && (!finite(duration) || duration < 0)) {
      return { reason: 'InvalidSchedule' };
    }
    const rawPeriods = s['chargingSchedulePeriod'];
    if (!Array.isArray(rawPeriods) || rawPeriods.length === 0) return { reason: 'InvalidSchedule' };
    const periods: Period[] = [];
    for (const rp of rawPeriods as unknown[]) {
      const p = obj(rp);
      if (p === undefined || Object.keys(p).some((k) => !PERIOD_KEYS.has(k))) {
        // Setpoints, discharge, sleep and V2X curves are not charging limits.
        return { reason: 'InvalidSchedule' };
      }
      if (p['operationMode'] !== undefined && p['operationMode'] !== 'ChargingOnly') {
        return { reason: 'InvalidSchedule' };
      }
      const phases = p['numberPhases'];
      if ((phases !== undefined || p['phaseToUse'] !== undefined) && hasDc) {
        return { reason: 'NoPhaseForDC' };
      }
      // K01.FR.48: the controller cannot switch the phase a car uses. K01.FR.43: it cannot
      // ensure a car uses fewer phases than its circuit has.
      if (p['phaseToUse'] !== undefined) return { reason: 'InvalidSchedule' };
      if (phases !== undefined && (!finite(phases) || (hasAc && phases < circuit.phases))) {
        return { reason: 'InvalidSchedule' };
      }
      const limits = [p['limit'], p['limit_L2'], p['limit_L3']];
      if (!finite(p['startPeriod']) || !finite(limits[0])) return { reason: 'InvalidSchedule' };
      if (limits.some((l) => l !== undefined && (!finite(l) || l < 0))) {
        return { reason: 'InvalidSchedule' };
      }
      if (hasDc && (limits[1] !== undefined || limits[2] !== undefined)) {
        return { reason: 'InvalidSchedule' };
      }
      const period: Period = { startS: p['startPeriod'], limit: limits[0] };
      if (finite(limits[1])) period.limitL2 = limits[1];
      if (finite(limits[2])) period.limitL3 = limits[2];
      if (finite(phases)) period.phases = phases;
      periods.push(period);
    }
    // K01.FR.31 and FR.35: the first period starts at 0, the list in increasing order.
    if (periods[0]?.startS !== 0) return { reason: 'InvalidSchedule' };
    for (let i = 1; i < periods.length; i++) {
      if ((periods[i]?.startS ?? 0) <= (periods[i - 1]?.startS ?? 0)) {
        return { reason: 'InvalidSchedule' };
      }
    }
    const schedule: Schedule = { unit, periods };
    if (startMs !== undefined && kind !== 'Relative') schedule.startMs = startMs;
    if (finite(duration)) schedule.durationS = duration;
    schedules.push(schedule);
  }
  const out: Normalized = { kind, schedules };
  if (recurrencyMs !== undefined) out.recurrencyMs = recurrencyMs;
  if (validFromMs !== undefined) out.validFromMs = validFromMs;
  if (validToMs !== undefined) out.validToMs = validToMs;
  return out;
}

/**
 * The kW a period allows an EVSE, in the controller's own conversion of a station limit
 * (`buildLoadManagementProfile`: A per phase times V times the conductor factor) and by K01.FR.50
 * and FR.51.
 */
function periodKw(p: Period, unit: 'A' | 'W', kind: 'ac' | 'dc', circuit: MemberCircuit): number {
  if (kind === 'dc') return p.limit / 1000;
  const factor = conductorFactor(circuit.phases);
  const phaseLimit = Math.min(p.limit, p.limitL2 ?? Infinity, p.limitL3 ?? Infinity);
  // A per phase (K01.FR.51).
  if (unit === 'A') return (phaseLimit * circuit.voltageV * factor) / 1000;
  // 2.1: W per phase when L2 or L3 are given.
  if (p.limitL2 !== undefined || p.limitL3 !== undefined) return (phaseLimit * factor) / 1000;
  // K01.FR.50: current per phase = limit / (V * numberPhases), numberPhases 3 when absent.
  return (p.limit * factor) / ((p.phases ?? 3) * 1000);
}

/** When the schedule's offsets count from, ms; null when it does not apply at all yet. */
function originMs(n: Normalized, s: Schedule, relativeStartMs: number): number {
  return n.kind === 'Relative' || s.startMs === undefined ? relativeStartMs : s.startMs;
}

/** The schedule's period at `t`, or null (not started, past its duration, before period 0). */
function periodAt(n: Normalized, s: Schedule, t: number, relativeStartMs: number): Period | null {
  if (n.validFromMs !== undefined && t < n.validFromMs) return null;
  if (n.validToMs !== undefined && t >= n.validToMs) return null;
  const origin = originMs(n, s, relativeStartMs);
  if (t < origin) return null;
  let offsetMs = t - origin;
  if (n.recurrencyMs !== undefined) offsetMs %= n.recurrencyMs;
  const offsetS = offsetMs / 1000;
  // K01.FR.11, FR.13: past the duration no period applies.
  if (s.durationS !== undefined && offsetS >= s.durationS) return null;
  let found: Period | null = null;
  for (const p of s.periods) if (p.startS <= offsetS) found = p;
  return found;
}

/** The times in (from, to] at which the profile's value may change. */
function changesIn(n: Normalized, from: number, to: number, relativeStartMs: number): number[] {
  const times: number[] = [];
  const add = (t: number | undefined): void => {
    if (t !== undefined && t > from && t <= to) times.push(t);
  };
  add(n.validFromMs);
  add(n.validToMs);
  for (const s of n.schedules) {
    const origin = originMs(n, s, relativeStartMs);
    const offsets = [
      ...s.periods.map((p) => p.startS),
      ...(s.durationS !== undefined ? [s.durationS] : []),
    ];
    const bases =
      n.recurrencyMs === undefined
        ? [origin]
        : [0, 1].map(
            (k) =>
              origin +
              (Math.floor(Math.max(0, from - origin) / (n.recurrencyMs ?? 1)) + k) *
                (n.recurrencyMs ?? 1),
          );
    for (const base of bases) for (const o of offsets) add(base + o * 1000);
  }
  return times;
}

/** True once the profile can never apply again: past validTo, or Absolute past every duration. */
function expired(n: Normalized, nowMs: number): boolean {
  if (n.validToMs !== undefined && nowMs >= n.validToMs) return true;
  return (
    n.kind === 'Absolute' &&
    n.schedules.every(
      (s) =>
        s.startMs !== undefined &&
        s.durationS !== undefined &&
        nowMs >= s.startMs + s.durationS * 1000,
    )
  );
}

/** The lowest kW the profile allows the EVSE at `t` across its schedules; null: no limit. */
function profileKwAt(
  n: Normalized,
  t: number,
  kind: 'ac' | 'dc',
  circuit: MemberCircuit,
  relativeStartMs: number,
): number | null {
  let kw: number | null = null;
  for (const s of n.schedules) {
    const p = periodAt(n, s, t, relativeStartMs);
    if (p === null) continue;
    const v = periodKw(p, s.unit, kind, circuit);
    kw = kw === null ? v : Math.min(kw, v);
  }
  return kw;
}

/**
 * Within one purpose the profile with the highest stack level that has a value at `t` leads
 * (K01.FR.17); two at the same level (EVSE 0 and the EVSE itself) count at the lower value.
 */
function leadingKw(
  profiles: readonly { p: StoredTxProfile; n: Normalized }[],
  t: number,
  kind: 'ac' | 'dc',
  circuit: MemberCircuit,
  relativeStartMs: number,
): number | null {
  let level = -1;
  let kw: number | null = null;
  for (const { p, n } of profiles) {
    const v = profileKwAt(n, t, kind, circuit, relativeStartMs);
    if (v === null) continue;
    if (p.stackLevel > level) {
      level = p.stackLevel;
      kw = v;
    } else if (p.stackLevel === level && kw !== null) kw = Math.min(kw, v);
  }
  return kw;
}

/** A forwarded start's charging profile, until its transaction starts (review M1). */
interface StartProfile {
  stationId: string;
  v16: boolean;
  evseId?: number;
  remoteStartId?: number;
  idTag?: string;
  profile: Record<string, unknown>;
  /** 1.6: the connector its StartTransaction came from, until the CSMS gives the id. */
  connector?: number;
}

export interface CsmsTxProfilesOptions {
  store: TxProfileStore;
  logger: Logger;
  /** The controller's clock (its scheduler); the system clock when absent (tests). */
  now?: () => number;
  /** The stored profiles changed: the zone cycle runs soon. */
  onChange: () => void;
  /**
   * Clears the station's copy of a PriorityCharging profile id the CSMS sent the station before
   * and now set as a held profile (K01.FR.05, review L3), by id and purpose. The controller sends
   * it through the one limit path (U9).
   */
  clearStationCopy?: (stationId: string, id: number) => void;
}

/** What a clear does to the held profiles. */
export interface ClearPlan {
  /**
   * The clear names a profile the controller holds by its id: the station never got it
   * (LC01.FR.030), so it is answered from the store and not forwarded.
   */
  heldId: boolean;
  /** Applies the clear to the held profiles once the station answered (its status). */
  afterStation: (stationStatus: unknown) => number;
}

export class CsmsTxProfiles {
  readonly #o: CsmsTxProfilesOptions;
  #profiles: StoredTxProfile[] = [];
  #caps: StoredStationCap[] = [];
  #capsLost: CapsLost | null = null;
  /**
   * The stored list did not parse (review M5): the members it held count at 0 kW until the CSMS
   * sets or clears a profile for each. `all`: the member list did not read either, so every
   * member is held but those in `released`.
   */
  #lost: { members: Set<string>; all: boolean; released: Set<string> } | null = null;
  /** Transactions the station runs with PriorityCharging (2.1 K21, NotifyPriorityCharging). */
  readonly #priority = new Map<string, Set<string>>();
  /**
   * Charging profiles of RequestStartTransaction (1.6 RemoteStartTransaction) calls the station
   * accepted, until their transaction starts (review M1). The controller's own TxProfile at its
   * stack level would overrule such a profile at a lower level on the station, so it becomes a
   * held TxProfile of that transaction and counts in `evseCaps`.
   */
  readonly #startProfiles: StartProfile[] = [];
  /**
   * PriorityCharging profile ids the CSMS sent the station (forwarded, Accepted; review L3), the
   * one purpose besides the held ones a limited member gets.
   */
  readonly #stationHeld = new Map<string, Set<number>>();
  /** Hand-back tries per member and profile id (review L5). */
  readonly #handBackAttempts = new Map<string, number>();
  /** The known start of each transaction of a member with held profiles, ms. */
  #starts = new Map<string, number>();
  #writes: Promise<void> = Promise.resolve();

  constructor(o: CsmsTxProfilesOptions) {
    this.#o = o;
  }

  async load(): Promise<void> {
    try {
      const capsText = await this.#o.store.getConfig(CSMS_STATION_CAPS_KEY);
      const row =
        capsText === null || capsText === ''
          ? { caps: [], lost: null }
          : parseStationCaps(capsText);
      this.#caps = row.caps;
      this.#capsLost = row.lost;
    } catch (err) {
      // F22: the members the cap marker names (every member without one) count at a 0 kW cap
      // until the CSMS sends each a new station maximum, whatever happened to the Tx profiles.
      this.#caps = [];
      const members = await this.#readMarker(CSMS_STATION_CAP_MEMBERS_KEY, null);
      this.#capsLost = {
        all: members === null,
        members: new Set(members ?? []),
        released: new Set(),
      };
      this.#o.logger.error(
        { err, members: members ?? 'every member' },
        'CSMS station caps unreadable; their members held at a 0 kW cap',
      );
    }
    await this.#loadProfiles();
  }

  /** True while the member's station caps are lost (F22). */
  #isCapsLost(stationId: string): boolean {
    const lost = this.#capsLost;
    if (lost === null) return false;
    return lost.all ? !lost.released.has(stationId) : lost.members.has(stationId);
  }

  async #loadProfiles(): Promise<void> {
    const starts = await this.#o.store.getConfig(CSMS_TX_STARTS_KEY);
    try {
      const parsed: unknown = starts === null || starts === '' ? {} : JSON.parse(starts);
      for (const [k, v] of Object.entries(obj(parsed) ?? {})) {
        if (finite(v)) this.#starts.set(k, v);
      }
    } catch (err) {
      // An unknown start counts every remaining period (`evseCaps`): the safe side.
      this.#o.logger.warn({ err }, 'held transaction starts unreadable; counted as unknown');
    }
    const text = await this.#o.store.getConfig(CSMS_TX_PROFILES_KEY);
    if (text === null || text === '') return;
    try {
      const parsed: unknown = JSON.parse(text);
      if (!Array.isArray(parsed)) throw new Error('not a list');
      this.#profiles = parsed.filter((p): p is StoredTxProfile => {
        const r = obj(p);
        return (
          r !== undefined &&
          typeof r['stationId'] === 'string' &&
          Number.isInteger(r['evseId']) &&
          Number.isInteger(r['id']) &&
          Number.isInteger(r['stackLevel']) &&
          TX_PURPOSES.has(r['purpose'] as string) &&
          obj(r['profile']) !== undefined
        );
      });
      if (this.#profiles.length !== parsed.length) throw new Error('an entry does not parse');
      // A member still marked without profiles lost them in an earlier unreadable list and the
      // CSMS has not written it since: it stays held.
      const marked = await this.#readMembers([]);
      const held = new Set(this.stationIds());
      if (marked === null) {
        this.#lost = { members: new Set(), all: true, released: held };
      } else {
        const stillLost = marked.filter((m) => !held.has(m));
        if (stillLost.length > 0) {
          this.#lost = { members: new Set(stillLost), all: false, released: new Set() };
        }
      }
    } catch (err) {
      // Fail closed: the held CSMS limits are unknown, so the members that held them count at
      // 0 kW until the CSMS sets or clears a profile for each, which writes them again.
      this.#profiles = [];
      // Without a marker the lost members are unknown: every member is held.
      const members = await this.#readMembers(null);
      this.#lost = { members: new Set(members ?? []), all: members === null, released: new Set() };
      this.#o.logger.error(
        { err, members: members ?? 'every member' },
        'held CSMS transaction profiles unreadable; their members held at 0 kW until the CSMS sets or clears one',
      );
    }
  }

  /**
   * The member marker: the listed members; null when it is unreadable or "*". `missing` is what a
   * marker never written counts as.
   */
  #readMembers(missing: string[] | null): Promise<string[] | null> {
    return this.#readMarker(CSMS_TX_MEMBERS_KEY, missing);
  }

  async #readMarker(key: string, missing: string[] | null): Promise<string[] | null> {
    const marker = await this.#o.store.getConfig(key);
    if (marker === null) return missing;
    try {
      const parsed: unknown = JSON.parse(marker);
      return Array.isArray(parsed) && parsed.every((m) => typeof m === 'string') ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * The operator alert while held profiles are lost (review M5), for the controller's security
   * event path; null when none are.
   */
  problem(): string | null {
    if (this.#lost === null && this.#capsLost !== null) {
      return this.#capsLost.all
        ? 'CSMS station caps unreadable; every member held at a 0 kW cap'
        : `CSMS station caps unreadable; held at a 0 kW cap: ${[...this.#capsLost.members].join(', ')}`;
    }
    if (this.#lost === null) return null;
    return this.#lost.all
      ? 'held CSMS transaction profiles unreadable; every member held at 0 kW'
      : `held CSMS transaction profiles unreadable; held at 0 kW: ${[...this.#lost.members].join(', ')}`;
  }

  /** True while the member's held profiles are lost (fail closed). */
  #isLost(stationId: string): boolean {
    const lost = this.#lost;
    if (lost === null) return false;
    return lost.all ? !lost.released.has(stationId) : lost.members.has(stationId);
  }

  /** The CSMS wrote the member's profiles again: its lost marker ends. */
  #release(stationId: string): void {
    const lost = this.#lost;
    if (lost === null) return;
    lost.members.delete(stationId);
    lost.released.add(stationId);
    if (!lost.all && lost.members.size === 0) this.#lost = null;
  }

  /** Every profile held for the member (a copy). */
  of(stationId: string): StoredTxProfile[] {
    return this.#profiles.filter((p) => p.stationId === stationId);
  }

  stationIds(): string[] {
    return [...new Set(this.#profiles.map((p) => p.stationId))];
  }

  /**
   * Writes the list as it stands when the write runs (writes run one after another, so the last
   * write holds the latest list).
   */
  #write(): Promise<void> {
    const write = this.#writes.then(() =>
      this.#o.store.setConfig({
        [CSMS_TX_PROFILES_KEY]: JSON.stringify(this.#profiles),
        [CSMS_TX_STARTS_KEY]: JSON.stringify(Object.fromEntries(this.#starts)),
        [CSMS_STATION_CAPS_KEY]: JSON.stringify({
          caps: this.#caps,
          ...(this.#capsLost === null
            ? {}
            : {
                lost: {
                  all: this.#capsLost.all,
                  members: [...this.#capsLost.members],
                  released: [...this.#capsLost.released],
                },
              }),
        }),
        [CSMS_STATION_CAP_MEMBERS_KEY]:
          this.#capsLost?.all === true
            ? '"*"'
            : JSON.stringify([
                ...new Set([
                  ...this.#caps.map((c) => c.stationId),
                  ...(this.#capsLost?.members ?? []),
                ]),
              ]),
        // The lost members stay marked until the CSMS writes each again.
        [CSMS_TX_MEMBERS_KEY]:
          this.#lost?.all === true
            ? '"*"'
            : JSON.stringify([...new Set([...this.stationIds(), ...(this.#lost?.members ?? [])])]),
      }),
    );
    this.#writes = write.catch(() => undefined);
    return write;
  }

  /** Removes profiles; the list is written in the background (a lost write keeps them: safe). */
  #remove(match: (p: StoredTxProfile) => boolean): number {
    const next = this.#profiles.filter((p) => !match(p));
    const removed = this.#profiles.length - next.length;
    if (removed === 0) return 0;
    this.#profiles = next;
    this.#o.onChange();
    this.#write().catch((err: unknown) => {
      this.#o.logger.error({ err }, 'held CSMS transaction profiles not written after a removal');
    });
    return removed;
  }

  /**
   * Keeps the start of every transaction of the member whose start the zone state saw, so a
   * relative schedule counts from it after a restart. Written in the background; a lost write
   * leaves the start unknown (the safe side).
   */
  #rememberStarts(stationId: string, sessions: readonly MemberSession[]): void {
    let added = false;
    for (const s of sessions) {
      const key = `${stationId}\u0000${s.transactionId}`;
      if (
        s.startSeen === false ||
        this.#starts.has(key) ||
        s.transactionId.startsWith('pending:')
      ) {
        continue;
      }
      this.#starts.set(key, s.startedAtMs);
      added = true;
    }
    if (!added) return;
    this.#write().catch((err: unknown) => {
      this.#o.logger.error({ err }, 'held transaction starts not written');
    });
  }

  /**
   * A CSMS SetChargingProfile (TxProfile or TxDefaultProfile) to a member the controller limits:
   * stored before Accepted is answered, or Rejected by the OCPP rules (K01, 1.6 SetChargingProfile).
   * Never forwarded (LC01.FR.030). `circuit` null: the zone is held and the controller has no
   * EVSE list to check against.
   */
  async set(
    stationId: string,
    protocol: string,
    payload: Record<string, unknown>,
    circuit: MemberCircuit | null,
    sessions: readonly MemberSession[],
  ): Promise<Reply> {
    const v16 = protocol === 'ocpp1.6';
    const reject = (reasonCode: string): Reply =>
      v16 ? { status: 'Rejected' } : { status: 'Rejected', statusInfo: { reasonCode } };
    const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
    const evseId = payload[v16 ? 'connectorId' : 'evseId'];
    if (profile === undefined || !Number.isInteger(evseId)) return reject('InvalidProfile');
    // Held zone (U4): no EVSE list to check against; every member is at 0 kW anyway.
    if (circuit === null) return v16 ? { status: 'Rejected' } : { status: 'Rejected' };
    const purpose = profile['chargingProfilePurpose'] as TxPurpose;
    const id = profile[v16 ? 'chargingProfileId' : 'id'] as number;
    const stackLevel = profile['stackLevel'] as number;
    const evse = evseId as number;
    // K01.FR.28.
    const applies = evse === 0 ? circuit.evses : circuit.evses.filter((e) => e.evseNumber === evse);
    if (applies.length === 0) return reject('UnknownEVSE');
    let transactionId: string | undefined;
    if (purpose === 'TxProfile') {
      // K01.FR.16, FR.09, FR.33; 1.6: a TxProfile needs a running transaction on the connector.
      if (evse === 0) return reject('InvalidProfile');
      const session = sessions.find((s) => s.evseNumber === evse);
      const given = profile['transactionId'];
      if (session === undefined || session.transactionId.startsWith('pending:')) {
        return reject('TxNotFound');
      }
      if (!v16 && given === undefined) return reject('TxNotFound');
      // 2.x: a string, 1.6: an integer (both schema checked).
      const givenId =
        typeof given === 'string' || typeof given === 'number' ? String(given) : undefined;
      if (given !== undefined && givenId !== session.transactionId) {
        return reject('TxNotFound');
      }
      transactionId = session.transactionId;
    }
    const normalized = normalizeProfile(profile, v16, circuit, applies);
    if ('reason' in normalized) return reject(normalized.reason);
    const mine = this.of(stationId);
    // 2.x K01.FR.52, FR.53 and K01.FR.06, FR.39: another id at the same stack level on the same
    // or the overlapping EVSE (or the same transaction) is refused. 1.6 replaces it instead.
    const clash = (p: StoredTxProfile): boolean =>
      p.purpose === purpose &&
      p.stackLevel === stackLevel &&
      (purpose === 'TxProfile'
        ? p.transactionId === transactionId
        : v16
          ? p.evseId === evse
          : p.evseId === evse || p.evseId === 0 || evse === 0);
    // K01.FR.06, FR.39: only profiles valid at the same time clash (validFrom, validTo).
    const window = (q: Record<string, unknown>): [number, number] => [
      parseTime(q['validFrom']) ?? Number.NEGATIVE_INFINITY,
      parseTime(q['validTo']) ?? Number.POSITIVE_INFINITY,
    ];
    const [from, to] = window(profile);
    const overlaps = (p: StoredTxProfile): boolean => {
      const [pFrom, pTo] = window(p.profile);
      return from < pTo && pFrom < to;
    };
    if (!v16 && mine.some((p) => p.id !== id && clash(p) && overlaps(p))) {
      return reject('DuplicateProfile');
    }
    const replaced = (p: StoredTxProfile): boolean =>
      p.stationId === stationId && (p.id === id || (v16 && clash(p)));
    if (mine.filter((p) => !replaced(p)).length >= MAX_PROFILES_PER_MEMBER) {
      return reject('TooManyProfiles');
    }
    const entry: StoredTxProfile = {
      stationId,
      v16,
      evseId: evse,
      id,
      purpose,
      stackLevel,
      profile,
    };
    if (transactionId !== undefined) entry.transactionId = transactionId;
    // K01.FR.05: the same id replaces the held one. It counts from now (a lower count is the
    // safe side) and the answer waits for the store (U12); a failed write takes it out again.
    const before = this.#profiles.filter(replaced);
    this.#profiles = [...this.#profiles.filter((p) => !replaced(p)), entry];
    for (const s of sessions) {
      const key = `${stationId}\u0000${s.transactionId}`;
      if (
        s.startSeen !== false &&
        !s.transactionId.startsWith('pending:') &&
        !this.#starts.has(key)
      ) {
        this.#starts.set(key, s.startedAtMs);
      }
    }
    this.#o.onChange();
    try {
      await this.#write();
    } catch (err) {
      this.#profiles = [...this.#profiles.filter((p) => p !== entry), ...before];
      throw err;
    }
    if (this.#isLost(stationId)) {
      this.#release(stationId);
      this.#write().catch((err: unknown) => {
        this.#o.logger.error({ err }, 'held CSMS member marker not written');
      });
    }
    // K01.FR.05: the same id replaces a profile the station holds; that copy goes.
    if (this.#stationHeld.get(stationId)?.delete(id) === true) {
      this.#o.clearStationCopy?.(stationId, id);
    }
    return { status: 'Accepted' };
  }

  /**
   * A CSMS ClearChargingProfile to a member the controller limits, by the clear effect of
   * OCPP 2.1 K10 and 1.6 (`clearedBy`) over the held profiles. A clear whose id the controller
   * holds removes that profile and is answered locally (K10.FR.03). Any other clear goes to the
   * station as the guard decides; once the station answered, `afterStation` removes the held
   * profiles its criteria match (no id), or, with an id no profile holds on either side (the
   * station answered Unknown), the profiles its criteria match (K10.FR.04).
   */
  clearPlan(stationId: string, req: ClearRequest): ClearPlan {
    // A clear from the CSMS rewrites the member's profiles: a lost marker ends.
    if (this.#isLost(stationId)) {
      this.#release(stationId);
      this.#o.onChange();
      this.#write().catch((err: unknown) => {
        this.#o.logger.error({ err }, 'held CSMS member marker not written');
      });
    }
    const mine = (): StationProfile[] =>
      this.of(stationId).map((p) => ({
        id: p.id,
        purpose: p.purpose,
        stackLevel: p.stackLevel,
        evse: p.evseId,
      }));
    const removeListed = (list: StationProfile[]): number => {
      const ids = new Set(list.map((p) => p.id));
      return this.#remove((p) => p.stationId === stationId && ids.has(p.id));
    };
    // A held id: the station never got it, the store removes it whatever the station says.
    if (req.id !== undefined && mine().some((p) => p.id === req.id)) {
      return {
        heldId: true,
        afterStation: () => removeListed(mine().filter((p) => p.id === req.id)),
      };
    }
    // A clear by the Tx purposes names the held profiles in the store (the station holds no CSMS
    // transaction profile of a limited member).
    if (
      req.id === undefined &&
      (req.purpose === 'TxProfile' || req.purpose === 'TxDefaultProfile')
    ) {
      return {
        heldId: false,
        afterStation: () => removeListed(clearedBy({ ...req, id: undefined }, mine())),
      };
    }
    const criteria =
      req.purpose !== undefined || req.stackLevel !== undefined || req.evse !== undefined;
    return {
      heldId: false,
      afterStation: (status) => {
        if (req.id === undefined) return removeListed(clearedBy(req, mine()));
        if (status === 'Unknown' && criteria) {
          return removeListed(clearedBy({ ...req, id: undefined }, mine()));
        }
        return 0;
      },
    };
  }

  /** A profile the CSMS sent the station with this id replaced the held one (K01.FR.05). */
  forget(stationId: string, id: number): void {
    this.#remove((p) => p.stationId === stationId && p.id === id);
  }

  /** The station accepted a forwarded CSMS PriorityCharging profile with this id (review L3). */
  stationAccepted(stationId: string, id: number): void {
    const ids = this.#stationHeld.get(stationId) ?? new Set<number>();
    ids.add(id);
    this.#stationHeld.set(stationId, ids);
  }

  /**
   * The ReportChargingProfiles payloads (without requestId and tbc) a CSMS GetChargingProfiles
   * gets for the held profiles (OCPP 2.x K09), one per EVSE. Their source is the CSO, as the CSMS
   * set them.
   */
  reports(stationId: string, request: Record<string, unknown>): Reply[] {
    const criteria = obj(request['chargingProfile']) ?? {};
    const ids = criteria['chargingProfileId'];
    const sources = criteria['chargingLimitSource'];
    const matching = this.of(stationId).filter(
      (p) =>
        !p.v16 &&
        (request['evseId'] === undefined || request['evseId'] === p.evseId) &&
        (criteria['chargingProfilePurpose'] === undefined ||
          criteria['chargingProfilePurpose'] === p.purpose) &&
        (criteria['stackLevel'] === undefined || criteria['stackLevel'] === p.stackLevel) &&
        (!Array.isArray(ids) || ids.includes(p.id)) &&
        (!Array.isArray(sources) || sources.includes('CSO')),
    );
    const byEvse = new Map<number, Record<string, unknown>[]>();
    for (const p of matching) byEvse.set(p.evseId, [...(byEvse.get(p.evseId) ?? []), p.profile]);
    return [...byEvse].map(([evseId, chargingProfile]) => ({
      chargingLimitSource: 'CSO',
      evseId,
      chargingProfile,
    }));
  }

  /**
   * The station accepted a forwarded RequestStartTransaction or RemoteStartTransaction with a
   * charging profile (review M1): it becomes a held TxProfile once its transaction starts.
   */
  startAccepted(stationId: string, protocol: string, payload: Record<string, unknown>): void {
    const profile = obj(payload['chargingProfile']);
    if (profile === undefined) return;
    const v16 = protocol === 'ocpp1.6';
    const entry: StartProfile = { stationId, v16, profile };
    const evse = payload[v16 ? 'connectorId' : 'evseId'];
    if (Number.isInteger(evse)) entry.evseId = evse as number;
    if (!v16 && Number.isInteger(payload['remoteStartId'])) {
      entry.remoteStartId = payload['remoteStartId'] as number;
    }
    if (v16 && typeof payload['idTag'] === 'string') entry.idTag = payload['idTag'];
    this.#startProfiles.push(entry);
    // Bounded: a start that never came is dropped with the oldest.
    if (this.#startProfiles.length > 64) this.#startProfiles.shift();
  }

  /** Holds a started transaction's start profile as a TxProfile of that transaction. */
  #holdStartProfile(index: number, evseId: number, transactionId: string): void {
    const start = this.#startProfiles[index];
    if (start === undefined) return;
    this.#startProfiles.splice(index, 1);
    const id = start.profile[start.v16 ? 'chargingProfileId' : 'id'];
    const stackLevel = start.profile['stackLevel'];
    if (!Number.isInteger(id) || !Number.isInteger(stackLevel)) return;
    const profile = {
      ...start.profile,
      chargingProfilePurpose: 'TxProfile',
      transactionId: start.v16 ? Number(transactionId) : transactionId,
    };
    this.#profiles = [
      ...this.#profiles.filter((p) => !(p.stationId === start.stationId && p.id === id)),
      {
        stationId: start.stationId,
        v16: start.v16,
        evseId,
        id: id as number,
        purpose: 'TxProfile',
        stackLevel: stackLevel as number,
        transactionId,
        profile,
      },
    ];
    this.#o.onChange();
    this.#write().catch((err: unknown) => {
      this.#o.logger.error({ err }, 'held start profile not written');
    });
  }

  /** A CALL the member sent: a transaction end removes its TxProfiles (K01), priority charging. */
  observeCall(stationId: string, action: string, payload: Record<string, unknown>): void {
    const key = (tx: string): string => `${stationId}\u0000${tx}`;
    if (action === 'StartTransaction') {
      // 1.6: the start of a remote start's transaction; its id follows with the CSMS reply.
      const connector = payload['connectorId'];
      const index = this.#startProfiles.findIndex(
        (p) =>
          p.stationId === stationId &&
          p.v16 &&
          p.connector === undefined &&
          (p.evseId === undefined || p.evseId === 0 || p.evseId === connector) &&
          (p.idTag === undefined || p.idTag === payload['idTag']),
      );
      const start = this.#startProfiles[index];
      if (start !== undefined && Number.isInteger(connector)) start.connector = connector as number;
      return;
    }
    if (action === 'TransactionEvent') {
      const tx = obj(payload['transactionInfo'])?.['transactionId'];
      if (typeof tx !== 'string') return;
      const remoteStartId = obj(payload['transactionInfo'])?.['remoteStartId'];
      const startEvse = obj(payload['evse'])?.['id'];
      if (Number.isInteger(remoteStartId) && Number.isInteger(startEvse)) {
        const index = this.#startProfiles.findIndex(
          (p) => p.stationId === stationId && !p.v16 && p.remoteStartId === remoteStartId,
        );
        if (index >= 0) this.#holdStartProfile(index, startEvse as number, tx);
      }
      if (payload['eventType'] === 'Ended') {
        this.#priority.get(stationId)?.delete(tx);
        this.#starts.delete(key(tx));
        this.#remove((p) => p.stationId === stationId && p.transactionId === tx);
        return;
      }
      // Another transaction on the EVSE: the held TxProfile of the earlier one ended with it.
      const evse = obj(payload['evse'])?.['id'];
      if (Number.isInteger(evse)) {
        this.#remove(
          (p) =>
            p.stationId === stationId &&
            p.purpose === 'TxProfile' &&
            p.evseId === evse &&
            p.transactionId !== tx,
        );
      }
      return;
    }
    if (action === 'StopTransaction') {
      const tx = String(payload['transactionId']);
      this.#priority.get(stationId)?.delete(tx);
      this.#starts.delete(key(tx));
      this.#remove((p) => p.stationId === stationId && p.transactionId === tx);
      return;
    }
    if (action === 'NotifyPriorityCharging') {
      const tx = payload['transactionId'];
      if (typeof tx === 'string')
        this.priorityCharging(stationId, tx, payload['activated'] === true);
    }
  }

  /**
   * The station runs (or stops running) the transaction with PriorityCharging: from its
   * NotifyPriorityCharging, or its Accepted answer to a CSMS UsePriorityCharging (review L4).
   * Bounded per member: an id longer than OCPP allows is ignored, the oldest makes room.
   */
  priorityCharging(stationId: string, transactionId: string, on: boolean): void {
    if (transactionId.length > MAX_TRANSACTION_ID) return;
    const mine = this.#priority.get(stationId) ?? new Set<string>();
    this.#priority.set(stationId, mine);
    mine.delete(transactionId);
    if (on) mine.add(transactionId);
    const [oldest] = mine;
    if (mine.size > MAX_PROFILES_PER_MEMBER && oldest !== undefined) mine.delete(oldest);
    this.#o.onChange();
  }

  /**
   * A CSMS station maximum goes to the member now (redesign U14, F12): recorded and stored before
   * the forward. An accepted cap with the same id counts beside it until the station accepts the
   * new one (K01.FR.05): refused, the station still holds it. A failed write, or one cap more than
   * a member may have, throws and records nothing (F24). A CSMS write ends a lost marker of the member.
   */
  async stationMaxSent(
    stationId: string,
    protocol: string,
    payload: Record<string, unknown>,
  ): Promise<void> {
    const v16 = protocol === 'ocpp1.6';
    const profile = obj(v16 ? payload['csChargingProfiles'] : payload['chargingProfile']);
    const id = profile?.[v16 ? 'chargingProfileId' : 'id'];
    const stackLevel = profile?.['stackLevel'];
    if (profile === undefined || !Number.isInteger(id) || !Number.isInteger(stackLevel)) {
      throw new Error('not a station maximum');
    }
    const entry: StoredStationCap = {
      stationId,
      id: id as number,
      v16,
      stackLevel: stackLevel as number,
      profile,
      state: 'sent',
      atMs: (this.#o.now ?? systemScheduler.now)(),
    };
    const before = this.#caps;
    const lostBefore = this.#capsLost;
    if (
      before.filter((c) => c.stationId === stationId && c.id !== entry.id).length >=
      MAX_PROFILES_PER_MEMBER
    ) {
      throw new Error('too many station maximums');
    }
    this.#caps = [
      ...before.filter(
        (c) => c.stationId !== stationId || c.id !== entry.id || c.state === 'accepted',
      ),
      entry,
    ];
    // The new station maximum ends the member's lost caps, but only once it is stored (M1).
    if (lostBefore !== null && this.#isCapsLost(stationId)) {
      const members = new Set(lostBefore.members);
      members.delete(stationId);
      const released = new Set(lostBefore.released);
      released.add(stationId);
      this.#capsLost =
        !lostBefore.all && members.size === 0 ? null : { all: lostBefore.all, members, released };
    }
    try {
      await this.#write();
    } catch (err) {
      this.#caps = before;
      this.#capsLost = lostBefore;
      throw err;
    }
    this.#o.onChange();
  }

  /**
   * The station's answer to a forwarded station maximum. Accepted: it replaced the earlier one with
   * its id. A refusal or an error removes it and leaves the earlier one. No answer: both count.
   */
  stationMaxReply(
    stationId: string,
    id: number,
    status: 'Accepted' | 'Rejected' | 'error' | 'timeout',
  ): void {
    const mine = (c: StoredStationCap): boolean => c.stationId === stationId && c.id === id;
    const answered = this.#caps.findLast((c) => mine(c) && c.state !== 'accepted');
    if (status === 'Rejected' || status === 'error') {
      this.#caps = this.#caps.filter((c) => c !== answered);
    } else if (answered !== undefined) {
      const kept =
        status === 'Accepted' ? this.#caps.filter((c) => c === answered || !mine(c)) : this.#caps;
      this.#caps = kept.map((c) =>
        c === answered ? { ...c, state: status === 'Accepted' ? 'accepted' : 'unknown' } : c,
      );
    }
    this.#o.onChange();
    this.#write().catch((err: unknown) => {
      this.#o.logger.error({ err }, 'CSMS station caps not written after a reply');
    });
  }

  /** A forwarded clear the station answered: an Accepted one removes the caps it matches (K10). */
  stationClearReply(stationId: string, req: ClearRequest, status: unknown): void {
    if (status !== 'Accepted') return;
    const mine = this.#caps.filter((c) => c.stationId === stationId);
    const gone = new Set(
      clearedBy(
        req,
        mine.map((c) => ({
          id: c.id,
          purpose: c.v16 ? 'ChargePointMaxProfile' : 'ChargingStationMaxProfile',
          stackLevel: c.stackLevel,
          evse: 0,
        })),
      ).map((p) => p.id),
    );
    if (gone.size === 0) return;
    this.#caps = this.#caps.filter((c) => c.stationId !== stationId || !gone.has(c.id));
    this.#o.onChange();
    this.#write().catch((err: unknown) => {
      this.#o.logger.error({ err }, 'CSMS station caps not written after a clear');
    });
  }

  /**
   * The lowest kW any forwarded CSMS station maximum allows the whole member over the next
   * CAP_LOOKAHEAD_MS (U14); null: no cap. A schedule the controller cannot evaluate caps it at
   * 0 kW (F33), and so does a lost cap list (F22).
   */
  stationCapKw(stationId: string, circuit: MemberCircuit, nowMs: number): number | null {
    if (this.#isCapsLost(stationId)) return 0;
    const mine = this.#caps.filter((c) => c.stationId === stationId);
    if (mine.length === 0) return null;
    const kind = circuit.evses.some((e) => e.kind === 'dc') ? 'dc' : 'ac';
    const until = nowMs + CAP_LOOKAHEAD_MS;
    let cap: number | null = null;
    // By entry, not by id: a cap may wait beside the one it replaces.
    const ended = new Set<StoredStationCap>();
    for (const c of mine) {
      const n = normalizeProfile(c.profile, c.v16, circuit, circuit.evses);
      if ('reason' in n) return 0;
      if (expired(n, nowMs)) {
        ended.add(c);
        continue;
      }
      for (const t of [nowMs, ...changesIn(n, nowMs, until, c.atMs)]) {
        const kw = profileKwAt(n, t, kind, circuit, c.atMs);
        if (kw !== null) cap = cap === null ? kw : Math.min(cap, kw);
      }
    }
    if (ended.size > 0) {
      this.#caps = this.#caps.filter((c) => !ended.has(c));
      this.#write().catch((err: unknown) => {
        this.#o.logger.error({ err }, 'CSMS station caps not written after an expiry');
      });
    }
    return cap;
  }

  /** Drops the member's caps: it is no longer limited, the station holds them (F28). */
  dropStationCaps(stationId: string): void {
    if (!this.#caps.some((c) => c.stationId === stationId)) return;
    this.#caps = this.#caps.filter((c) => c.stationId !== stationId);
    this.#write().catch((err: unknown) => {
      this.#o.logger.error({ err }, 'CSMS station caps not written after a hand-back');
    });
  }

  /**
   * The most each charging EVSE of the member may draw by the held profiles, kW: the lowest
   * leading value over the next CAP_LOOKAHEAD_MS, so a limit that goes down counts before it
   * applies. TxProfile overrules TxDefaultProfile (OCPP 2.1 3.x); a transaction the station runs
   * with PriorityCharging takes neither (K21). Only EVSEs with a session and a held limit are
   * listed. While the stored list is unreadable, or a held profile no longer reads against the
   * configuration, every charging EVSE counts at 0 kW (fail closed).
   */
  evseCaps(
    stationId: string,
    circuit: MemberCircuit,
    sessions: readonly MemberSession[],
    nowMs: number,
    offlineSinceMs: number | null = null,
  ): Map<number, number> {
    const caps = new Map<number, number>();
    // 1.6 remote starts: their transaction id is known once the session carries it.
    for (const session of sessions) {
      if (session.transactionId.startsWith('pending:')) continue;
      const index = this.#startProfiles.findIndex(
        (p) => p.stationId === stationId && p.connector === session.evseNumber,
      );
      if (index >= 0) this.#holdStartProfile(index, session.evseNumber, session.transactionId);
    }
    const held = this.of(stationId);
    const lost = this.#isLost(stationId);
    if (!lost && held.length === 0) return caps;
    this.#rememberStarts(stationId, sessions);
    // Each profile reads against the EVSEs it applies to, as `set` checked it (EVSE 0: every
    // EVSE). One that no longer reads (the configuration changed its EVSE kinds or phases)
    // holds its own EVSEs at 0 kW: it limited them when it was accepted.
    const appliesTo = (p: StoredTxProfile) =>
      p.evseId === 0 ? circuit.evses : circuit.evses.filter((e) => e.evseNumber === p.evseId);
    const unreadableEvses = new Set<number>();
    /** An EVSE 0 profile no longer reads: every EVSE of the member, listed or not, is held. */
    const hold = { all: false };
    const expiredIds = new Set<number>();
    const normalized = held.flatMap((p) => {
      const evses = appliesTo(p);
      // An EVSE that left the configuration gives no kind to check against: unreadable.
      const n =
        evses.length === 0
          ? { reason: 'UnknownEVSE' }
          : normalizeProfile(p.profile, p.v16, circuit, evses);
      if (!('reason' in n)) {
        // Purged once it can never apply again (review Info): past validTo, or an Absolute
        // schedule past its duration.
        if (expired(n, nowMs)) {
          expiredIds.add(p.id);
          return [];
        }
        // OCPP 2.1 maxOfflineDuration: while the member's CSMS link is away longer than that,
        // the profile does not apply; with invalidAfterOfflineDuration it never applies again.
        const maxOffline = p.profile['maxOfflineDuration'];
        if (
          offlineSinceMs !== null &&
          finite(maxOffline) &&
          nowMs - offlineSinceMs > maxOffline * 1000
        ) {
          if (p.profile['invalidAfterOfflineDuration'] === true) expiredIds.add(p.id);
          return [];
        }
        return [{ p, n }];
      }
      if (p.evseId === 0) hold.all = true;
      else unreadableEvses.add(p.evseId);
      return [];
    });
    if (expiredIds.size > 0) {
      this.#remove((p) => p.stationId === stationId && expiredIds.has(p.id));
    }
    const kinds = new Map(circuit.evses.map((e) => [e.evseNumber, e.kind]));
    for (const session of sessions) {
      const evse = session.evseNumber;
      if (lost || hold.all || unreadableEvses.has(evse)) {
        caps.set(evse, 0);
        continue;
      }
      if (this.#priority.get(stationId)?.has(session.transactionId) === true) continue;
      const kind = kinds.get(evse) ?? 'ac';
      const txProfiles = normalized.filter(
        ({ p }) =>
          p.purpose === 'TxProfile' &&
          p.evseId === evse &&
          p.transactionId === session.transactionId,
      );
      const defaults = normalized.filter(
        ({ p }) => p.purpose === 'TxDefaultProfile' && (p.evseId === 0 || p.evseId === evse),
      );
      if (txProfiles.length === 0 && defaults.length === 0) continue;
      const until = nowMs + CAP_LOOKAHEAD_MS;
      const known =
        this.#starts.get(`${stationId}\u0000${session.transactionId}`) ??
        (session.startSeen === false ? null : session.startedAtMs);
      // Review M3: an unknown start (first seen mid-way after a restart) is no later than
      // `startedAtMs`, so a relative schedule may be at any period from that offset on: each
      // possible start counts, and the lowest remaining period leads.
      const starts =
        known !== null
          ? [known]
          : [
              session.startedAtMs,
              ...[...txProfiles, ...defaults].flatMap(({ n }) =>
                n.schedules.flatMap((sc) =>
                  sc.periods
                    .filter(
                      (p) =>
                        p.startS * 1000 > nowMs - session.startedAtMs &&
                        (sc.durationS === undefined || p.startS < sc.durationS),
                    )
                    .map((p) => nowMs - p.startS * 1000),
                ),
              ),
            ];
      let cap: number | null = null;
      for (const start of starts) {
        const times = [
          nowMs,
          ...[...txProfiles, ...defaults].flatMap(({ n }) => changesIn(n, nowMs, until, start)),
        ];
        for (const t of times) {
          const kw =
            leadingKw(txProfiles, t, kind, circuit, start) ??
            leadingKw(defaults, t, kind, circuit, start);
          if (kw !== null) cap = cap === null ? kw : Math.min(cap, kw);
        }
      }
      if (cap !== null) caps.set(evse, cap);
    }
    return caps;
  }

  /**
   * The member is no longer limited (power sharing off, it left the zone): the station takes its
   * transaction limits again. Each held profile goes to it as the CSMS sent it, a TxProfile only
   * while its transaction runs, and leaves the store once the station accepted it. A refusal or
   * no answer keeps it for another try, up to HAND_BACK_ATTEMPTS, then it is dropped and logged
   * as an error (review L5). Returns true when profiles are left to try again.
   *
   * A member the controller limits again later keeps what the station accepted: the controller's
   * own TxProfile overrules such a profile only on an EVSE it holds a CSMS limit for (a TxProfile
   * overrules a TxDefaultProfile), and its station maximum bounds the rest.
   */
  async handBack(
    stationId: string,
    protocol: string,
    sessions: readonly MemberSession[],
    call: (action: string, payload: Record<string, unknown>) => Promise<Reply>,
  ): Promise<boolean> {
    const v16 = protocol === 'ocpp1.6';
    for (const p of this.of(stationId)) {
      const running =
        p.purpose !== 'TxProfile' || sessions.some((s) => s.transactionId === p.transactionId);
      if (running) {
        const payload = v16
          ? { connectorId: p.evseId, csChargingProfiles: p.profile }
          : { evseId: p.evseId, chargingProfile: p.profile };
        const reply = await call('SetChargingProfile', payload).catch((err: unknown) => {
          this.#o.logger.warn({ err, stationId, id: p.id }, 'held CSMS profile not handed back');
          return null;
        });
        if (reply?.['status'] !== 'Accepted') {
          const key = `${stationId}\u0000${String(p.id)}`;
          const attempts = (this.#handBackAttempts.get(key) ?? 0) + 1;
          if (attempts < HAND_BACK_ATTEMPTS) {
            this.#handBackAttempts.set(key, attempts);
            this.#o.logger.warn(
              { stationId, id: p.id, attempts },
              'handed back CSMS profile refused; tried again',
            );
            continue;
          }
          this.#handBackAttempts.delete(key);
          this.#o.logger.error(
            { stationId, id: p.id, attempts },
            'handed back CSMS profile refused; dropped',
          );
        }
      }
      this.#handBackAttempts.delete(`${stationId}\u0000${String(p.id)}`);
      this.#remove((q) => q.stationId === stationId && q.id === p.id);
    }
    return this.of(stationId).length > 0;
  }
}
