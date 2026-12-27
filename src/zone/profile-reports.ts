// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomInt } from 'node:crypto';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import type { StationProfile } from './clear-effect.js';

/** How long a read waits for the station's last ReportChargingProfiles. */
export const PROFILE_REPORT_TIMEOUT_MS = 30_000;

/** The purposes the controller reads, each as a literal request (the purpose source guard). */
const READ_CRITERIA = {
  ChargingStationMaxProfile: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
  LocalGeneration: { chargingProfilePurpose: 'LocalGeneration' },
} as const;

export type ReadPurpose = keyof typeof READ_CRITERIA;

interface Waiter {
  stationId: string;
  profiles: StationProfile[];
  resolve: (profiles: StationProfile[]) => void;
  reject: (err: Error) => void;
  timer: TimerHandle;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * The controller's reads of a member's charging profiles (OCPP 2.x GetChargingProfiles, safety
 * spec U11). The station answers the request with a status and then sends its profiles in
 * ReportChargingProfiles calls carrying the controller's requestId; the session hands those to
 * `take`, answers them itself and never relays them to the CSMS.
 */
export class ProfileReports {
  readonly #scheduler: Scheduler;
  readonly #waiting = new Map<string, Waiter>();

  constructor(scheduler: Scheduler) {
    this.#scheduler = scheduler;
  }

  /** Reads the profiles of one purpose; rejects on a refusal, a malformed report or a timeout. */
  read(
    stationId: string,
    purpose: ReadPurpose,
    call: (action: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): Promise<StationProfile[]> {
    return this.#read(stationId, { chargingProfile: READ_CRITERIA[purpose] }, call);
  }

  /**
   * Reads the profiles at a stack level or on an EVSE, any purpose (review L1: what a CSMS clear
   * may remove besides the controller's own profiles). Rejects like `read`.
   */
  readAt(
    stationId: string,
    where: { stackLevel?: number; evseId?: number },
    call: (action: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): Promise<StationProfile[]> {
    return this.#read(
      stationId,
      {
        ...(where.evseId !== undefined ? { evseId: where.evseId } : {}),
        chargingProfile: where.stackLevel !== undefined ? { stackLevel: where.stackLevel } : {},
      },
      call,
    );
  }

  async #read(
    stationId: string,
    criteria: Record<string, unknown>,
    call: (action: string, payload: Record<string, unknown>) => Promise<Record<string, unknown>>,
  ): Promise<StationProfile[]> {
    const requestId = randomInt(1, 2_147_483_647);
    const key = `${stationId}\u0000${String(requestId)}`;
    const reports = new Promise<StationProfile[]>((resolve, reject) => {
      this.#waiting.set(key, {
        stationId,
        profiles: [],
        resolve,
        reject,
        timer: this.#scheduler.after(PROFILE_REPORT_TIMEOUT_MS, () => {
          this.#waiting.delete(key);
          reject(new Error('no ReportChargingProfiles in time'));
        }),
      });
    });
    // Rejections land in `reports` only when it is awaited.
    reports.catch(() => undefined);
    let reply: Record<string, unknown>;
    try {
      reply = await call('GetChargingProfiles', { requestId, ...criteria });
    } catch (err) {
      this.#drop(key);
      throw err;
    }
    if (reply['status'] === 'NoProfiles') {
      this.#drop(key);
      return [];
    }
    if (reply['status'] !== 'Accepted') {
      this.#drop(key);
      throw new Error(`GetChargingProfiles ${String(reply['status'])}`);
    }
    return reports;
  }

  /** A station's ReportChargingProfiles: true when it answers a read of the controller. */
  take(stationId: string, payload: Record<string, unknown>): boolean {
    const key = `${stationId}\u0000${String(payload['requestId'])}`;
    const waiter = this.#waiting.get(key);
    if (waiter === undefined) return false;
    const evse = payload['evseId'];
    const list = payload['chargingProfile'];
    const parsed = Array.isArray(list)
      ? list.map((p: unknown) =>
          isObject(p) &&
          Number.isInteger(p['id']) &&
          typeof p['chargingProfilePurpose'] === 'string' &&
          Number.isInteger(p['stackLevel']) &&
          Number.isInteger(evse)
            ? {
                id: p['id'] as number,
                purpose: p['chargingProfilePurpose'],
                stackLevel: p['stackLevel'] as number,
                evse: evse as number,
                raw: p,
              }
            : null,
        )
      : [null];
    if (parsed.some((p) => p === null)) {
      // Fail closed: a report the controller cannot read ends the read as failed.
      this.#drop(key);
      waiter.reject(new Error('a ReportChargingProfiles the controller cannot read'));
      return true;
    }
    waiter.profiles.push(...(parsed as StationProfile[]));
    if (payload['tbc'] !== true) {
      this.#drop(key);
      waiter.resolve(waiter.profiles);
    }
    return true;
  }

  #drop(key: string): void {
    const waiter = this.#waiting.get(key);
    waiter?.timer.cancel();
    this.#waiting.delete(key);
  }
}
