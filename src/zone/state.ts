// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** One charging session of a member EVSE, as the LC reads it from the station's messages. */
export interface ZoneSession {
  transactionId: string;
  evseNumber: number;
  startedAtMs: number;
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

/** The total active power of one meterValue list in kW, from a value without a phase. */
function powerKw(meterValue: unknown): number | null {
  if (!Array.isArray(meterValue)) return null;
  let found: number | null = null;
  for (const mv of meterValue as { sampledValue?: unknown }[]) {
    if (!Array.isArray(mv.sampledValue)) continue;
    for (const sv of mv.sampledValue as Record<string, unknown>[]) {
      if (sv['measurand'] !== POWER || sv['phase'] != null) continue;
      const value = num(sv['value']);
      if (value == null) continue;
      const unitInfo = sv['unitOfMeasure'] as { unit?: unknown; multiplier?: unknown } | undefined;
      // 2.x: unitOfMeasure, 1.6: unit beside the value; W unless kW.
      const unit = unitInfo?.unit ?? sv['unit'] ?? 'W';
      const multiplier = num(unitInfo?.multiplier) ?? 0;
      const watts = (unit === 'kW' ? value * 1000 : value) * 10 ** multiplier;
      found = watts / 1000;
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
export class ZoneState {
  readonly #online = new Set<string>();
  readonly #sessions = new Map<string, Map<number, ZoneSession>>();
  readonly #readings = new Map<string, Map<number, ZoneReading>>();
  readonly #booted = new Set<string>();
  /** 1.6 StartTransaction requests waiting for the CSMS's transactionId, by connector. */
  readonly #starting = new Map<string, Map<number, number>>();
  readonly #onEvent: (stationId: string, event: ZoneEvent) => void;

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

  sessions(stationId: string): ZoneSession[] {
    return [...(this.#sessions.get(stationId)?.values() ?? [])];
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

  #reading(stationId: string, evse: number, meterValue: unknown, nowMs: number): void {
    const kw = powerKw(meterValue);
    if (kw == null) return;
    const map = this.#readings.get(stationId) ?? new Map<number, ZoneReading>();
    map.set(evse, { kw: Math.max(0, kw), atMs: nowMs });
    this.#readings.set(stationId, map);
  }

  #start(stationId: string, session: ZoneSession): void {
    const map = this.#sessions.get(stationId) ?? new Map<number, ZoneSession>();
    const known = map.get(session.evseNumber);
    map.set(session.evseNumber, {
      ...session,
      startedAtMs:
        known?.transactionId === session.transactionId ? known.startedAtMs : session.startedAtMs,
    });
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
