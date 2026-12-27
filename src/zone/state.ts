// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** One charging session of a member EVSE, as the LC reads it from the station's messages. */
export interface ZoneSession {
  transactionId: string;
  evseNumber: number;
  startedAtMs: number;
  /**
   * When the controller first saw this session start (TransactionEvent `Started`, 1.6
   * StartTransaction), by the controller's own clock, never the station's. Absent for a session
   * first seen mid-way (after a controller restart): it started earlier, so it never waits for a
   * budget (`awaitsBudget`, LCD-76).
   */
  startSeenAtMs?: number;
  /** A cycle gave it a share since it started (U15): its pauses hold. Written by `gaveShare`. */
  hadShare?: true;
}

/** The latest power reading of a member EVSE. */
export interface ZoneReading {
  kw: number;
  atMs: number;
}

/** What changed for the cycle: a session started or ended, a boot, a connect or a disconnect. */
export type ZoneEvent = 'session' | 'boot' | 'connection';

const POWER = 'Power.Active.Import';

function num(v: unknown): number | null {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** How far ahead of the controller's clock a station's reading time may be and still count. */
export const READING_CLOCK_SKEW_MS = 60_000;

/**
 * When a power reading was taken (review Info): the meterValue's own timestamp when it is
 * plausible, so a reading the station buffered and sends late counts as old. A time more than
 * READING_CLOCK_SKEW_MS ahead of the controller, or none, counts as now; a time ahead within the
 * skew counts as now too. A station clock far behind makes its readings old: the zone then counts
 * it at its ceiling (fail closed).
 */
export function readingAtMs(meterValue: unknown, nowMs: number): number {
  if (!Array.isArray(meterValue)) return nowMs;
  let latest: number | null = null;
  for (const mv of meterValue as unknown[]) {
    if (!isObject(mv) || !Array.isArray(mv['sampledValue'])) continue;
    const hasPower = (mv['sampledValue'] as unknown[]).some(
      (sv) => isObject(sv) && sv['measurand'] === POWER && sv['phase'] == null,
    );
    const at = typeof mv['timestamp'] === 'string' ? Date.parse(mv['timestamp']) : Number.NaN;
    if (hasPower && Number.isFinite(at)) latest = latest === null ? at : Math.max(latest, at);
  }
  if (latest === null || latest > nowMs + READING_CLOCK_SKEW_MS) return nowMs;
  return Math.min(latest, nowMs);
}

/** Unit multipliers a reading may carry: an integer power of ten from 10^-3 to 10^3. */
const MULTIPLIER_MAX = 3;

/**
 * The total active power of one meterValue list in kW, from a value without a phase. Null when
 * the list holds no such value; 'invalid' when it holds one the LC cannot trust (not finite,
 * negative, an unknown unit, a multiplier that is not an integer from -3 to 3).
 */
export function powerKw(meterValue: unknown): number | 'invalid' | null {
  if (!Array.isArray(meterValue)) return null;
  let found: number | 'invalid' | null = null;
  for (const mv of meterValue as unknown[]) {
    if (!isObject(mv) || !Array.isArray(mv['sampledValue'])) continue;
    for (const sv of mv['sampledValue'] as unknown[]) {
      if (!isObject(sv) || sv['measurand'] !== POWER || sv['phase'] != null) continue;
      const value = num(sv['value']);
      const unitInfo = isObject(sv['unitOfMeasure']) ? sv['unitOfMeasure'] : {};
      // 2.x: unitOfMeasure, 1.6: unit beside the value; W unless kW.
      const unit = unitInfo['unit'] ?? sv['unit'] ?? 'W';
      const multiplier = unitInfo['multiplier'] ?? 0;
      if (
        value == null ||
        value < 0 ||
        (unit !== 'W' && unit !== 'kW') ||
        typeof multiplier !== 'number' ||
        !Number.isInteger(multiplier) ||
        Math.abs(multiplier) > MULTIPLIER_MAX
      ) {
        found = 'invalid';
        continue;
      }
      const kw = ((unit === 'kW' ? value * 1000 : value) * 10 ** multiplier) / 1000;
      found = Number.isFinite(kw) ? kw : 'invalid';
    }
  }
  return found;
}

/**
 * The live zone state the cycle reads (plan 10.2 inputs): per member the station socket, the
 * running sessions and the latest power readings, read from every message the member sends,
 * relayed or answered locally. Nothing here is persisted: after a restart a member counts by its
 * records until its next messages (unknown sessions count at the rating through the records, R7).
 */
/**
 * A 1.6 session whose StartTransaction got no transactionId from the CSMS within this time stops
 * counting as charging for the U2 checks (OnIdle resets, self installs; I11): StopTransaction
 * cannot end it without an id. The zone cycle keeps counting it (fail closed for I1).
 */
export const PENDING_START_TIMEOUT_MS = 10 * 60_000;

export class ZoneState {
  readonly #online = new Set<string>();
  readonly #sessions = new Map<string, Map<number, ZoneSession>>();
  readonly #readings = new Map<string, Map<number, ZoneReading>>();
  readonly #booted = new Set<string>();
  /** 1.6 StartTransaction requests waiting for the CSMS's transactionId, by connector. */
  readonly #starting = new Map<string, Map<number, number>>();
  readonly #onEvent: (stationId: string, event: ZoneEvent) => void;
  /** The EVSEs the zone configuration lists per member, with the most each may draw, kW. */
  #ceilings = new Map<string, Map<number, number>>();

  constructor(onEvent: (stationId: string, event: ZoneEvent) => void = () => undefined) {
    this.#onEvent = onEvent;
  }

  connected(stationId: string): void {
    this.#online.add(stationId);
    this.#onEvent(stationId, 'connection');
  }

  disconnected(stationId: string): void {
    this.#online.delete(stationId);
    this.#onEvent(stationId, 'connection');
  }

  isOnline(stationId: string): boolean {
    return this.#online.has(stationId);
  }

  /** The members connected now. */
  online(): string[] {
    return [...this.#online];
  }

  sessions(stationId: string): ZoneSession[] {
    return [...(this.#sessions.get(stationId)?.values() ?? [])];
  }

  /** The cycle gave the session a share (U15). It stays with it, over the 1.6 transactionId too. */
  gaveShare(stationId: string, transactionId: string): void {
    const map = this.#sessions.get(stationId);
    for (const [evse, s] of map ?? []) {
      if (s.transactionId === transactionId) map?.set(evse, { ...s, hadShare: true });
    }
  }

  /**
   * The sessions the U2 checks count: every session but a 1.6 start still without its
   * transactionId after PENDING_START_TIMEOUT_MS (I11). The stored status still decides then.
   */
  chargingSessions(stationId: string, nowMs: number): ZoneSession[] {
    return this.sessions(stationId).filter(
      (s) =>
        !s.transactionId.startsWith('pending:') ||
        nowMs - s.startedAtMs <= PENDING_START_TIMEOUT_MS,
    );
  }

  readings(stationId: string): Map<number, ZoneReading> {
    return new Map(this.#readings.get(stationId) ?? []);
  }

  /** Stations that booted since the last call: their records become unknown (R7). */
  takeBooted(): string[] {
    const ids = [...this.#booted];
    this.#booted.clear();
    return ids;
  }

  /**
   * The EVSEs of the zone configuration and the most each may draw, kW. Readings of EVSEs not
   * listed are dropped (a station cannot add load the zone does not know); readings left over from
   * an EVSE no longer listed go.
   */
  setCeilings(ceilings: Map<string, Map<number, number>>): void {
    this.#ceilings = ceilings;
    for (const [stationId, map] of this.#readings) {
      const allowed = ceilings.get(stationId);
      for (const evse of map.keys()) if (allowed?.has(evse) !== true) map.delete(evse);
    }
  }

  /**
   * One power reading. A reading the LC cannot trust (`powerKw` 'invalid') or above the EVSE's
   * ceiling counts at the ceiling: fail closed, the cycle never counts less draw than the EVSE
   * may take (LCD-58).
   */
  #reading(stationId: string, evse: number, meterValue: unknown, nowMs: number): void {
    const ceiling = this.#ceilings.get(stationId)?.get(evse);
    if (ceiling == null) return;
    const read = powerKw(meterValue);
    if (read == null) return;
    const kw = read === 'invalid' || read > ceiling ? ceiling : read;
    const map = this.#readings.get(stationId) ?? new Map<number, ZoneReading>();
    map.set(evse, { kw, atMs: readingAtMs(meterValue, nowMs) });
    this.#readings.set(stationId, map);
  }

  #start(stationId: string, session: ZoneSession): void {
    const map = this.#sessions.get(stationId) ?? new Map<number, ZoneSession>();
    const known = map.get(session.evseNumber);
    const same = known?.transactionId === session.transactionId;
    // The first sighting of a session keeps its start time and whether it was seen starting.
    const next: ZoneSession = {
      transactionId: session.transactionId,
      evseNumber: session.evseNumber,
      startedAtMs: same ? known.startedAtMs : session.startedAtMs,
    };
    const startSeenAtMs = same ? known.startSeenAtMs : session.startSeenAtMs;
    if (startSeenAtMs !== undefined) next.startSeenAtMs = startSeenAtMs;
    if (same && known.hadShare === true) next.hadShare = true;
    map.set(session.evseNumber, next);
    this.#sessions.set(stationId, map);
    if (known?.transactionId !== session.transactionId) this.#onEvent(stationId, 'session');
  }

  #end(stationId: string, match: (s: ZoneSession) => boolean): void {
    const map = this.#sessions.get(stationId);
    if (map == null) return;
    for (const [evse, s] of map) {
      if (match(s)) {
        map.delete(evse);
        this.#readings.get(stationId)?.delete(evse);
        this.#onEvent(stationId, 'session');
      }
    }
  }

  /** A CALL the member sent (relayed or answered locally). */
  observeCall(
    stationId: string,
    action: string,
    payload: Record<string, unknown>,
    nowMs: number,
  ): void {
    switch (action) {
      case 'BootNotification':
        this.#booted.add(stationId);
        this.#onEvent(stationId, 'boot');
        return;
      case 'TransactionEvent': {
        const info = payload['transactionInfo'] as { transactionId?: unknown } | undefined;
        const transactionId = typeof info?.transactionId === 'string' ? info.transactionId : null;
        if (transactionId == null) return;
        const evse = num((payload['evse'] as { id?: unknown } | undefined)?.id);
        const known = [...(this.#sessions.get(stationId)?.values() ?? [])].find(
          (s) => s.transactionId === transactionId,
        );
        if (payload['eventType'] === 'Ended') {
          this.#end(stationId, (s) => s.transactionId === transactionId);
          return;
        }
        const evseNumber = evse ?? known?.evseNumber;
        if (evseNumber == null) return;
        const ts = Date.parse(String(payload['timestamp']));
        this.#start(stationId, {
          transactionId,
          evseNumber,
          startedAtMs: Number.isFinite(ts) ? Math.min(ts, nowMs) : nowMs,
          ...(payload['eventType'] === 'Started' ? { startSeenAtMs: nowMs } : {}),
        });
        this.#reading(stationId, evseNumber, payload['meterValue'], nowMs);
        return;
      }
      case 'MeterValues': {
        const evse = num(payload['evseId'] ?? payload['connectorId']);
        if (evse != null) this.#reading(stationId, evse, payload['meterValue'], nowMs);
        return;
      }
      case 'StartTransaction': {
        const connector = num(payload['connectorId']);
        if (connector == null) return;
        const map = this.#starting.get(stationId) ?? new Map<number, number>();
        map.set(connector, nowMs);
        this.#starting.set(stationId, map);
        // Counted as charging at once; the transactionId follows with the CSMS reply.
        this.#start(stationId, {
          transactionId: `pending:${String(connector)}`,
          evseNumber: connector,
          startedAtMs: nowMs,
          startSeenAtMs: nowMs,
        });
        return;
      }
      case 'StopTransaction': {
        const transactionId = String(payload['transactionId']);
        this.#end(stationId, (s) => s.transactionId === transactionId);
        return;
      }
      default:
        return;
    }
  }

  /** The CSMS's reply to a member CALL: a 1.6 StartTransaction gets its transactionId. */
  observeReply(
    stationId: string,
    action: string,
    request: Record<string, unknown>,
    response: Record<string, unknown>,
  ): void {
    if (action !== 'StartTransaction') return;
    const connector = num(request['connectorId']);
    const id = num(response['transactionId']);
    if (connector == null || id == null) return;
    const map = this.#sessions.get(stationId);
    const session = map?.get(connector);
    if (map != null && session != null) {
      map.set(connector, { ...session, transactionId: String(id) });
    }
    this.#starting.get(stationId)?.delete(connector);
  }
}
