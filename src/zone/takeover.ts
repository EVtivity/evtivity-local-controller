// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import { clearedBy, type StationProfile } from './clear-effect.js';
import type { ReadPurpose } from './profile-reports.js';

/**
 * The id of the controller's 0 kW LocalGeneration profile (OCPP 2.1): set above every foreign one,
 * it leads that purpose, so no foreign LocalGeneration adds capacity (U11, review R2-H3).
 */
export const LOCAL_GENERATION_PROFILE_ID = LOAD_MANAGEMENT_PROFILE_ID - 1;

/** How long a takeover waits for the period's first accepted limit before it reads again. */
export const TAKEOVER_WAIT_MS = 2_000;

/** How long a takeover that failed waits before it runs again. */
export const TAKEOVER_RETRY_MS = 30_000;

export interface TakeoverOptions {
  /** True while the controller limits the member (the guard's condition). */
  limits(stationId: string): boolean;
  connected(stationId: string): boolean;
  protocolOf(stationId: string): string | undefined;
  /**
   * An LC call to the member that cannot lift the controller's limit (reads, settings, the 0 kW
   * LocalGeneration profile); resolves its reply payload, rejects on an error or a timeout.
   */
  call(
    stationId: string,
    action: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>>;
  /**
   * A ClearChargingProfile to the member through the one limit path (U9): `null` when it never
   * went out (no room before the deadline, or the zone is held).
   */
  clear(
    stationId: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  /** The station's profiles of one purpose (GetChargingProfiles and its reports, 2.x). */
  readProfiles(stationId: string, purpose: ReadPurpose): Promise<StationProfile[]>;
  /**
   * True only for the controller's own limit profile (third review M1): its id, purpose, stack
   * level and EVSE 0, accepted by the station since `sinceMs`. A profile that only reuses an id
   * the controller uses is foreign.
   */
  ownsLimit(stationId: string, profile: StationProfile, sinceMs: number): boolean;
  /**
   * True once the member's limit was accepted since `sinceMs`: before that the controller's own
   * profile cannot be told from a foreign one, so the takeover waits (focused review L-B).
   */
  limitAccepted(stationId: string, sinceMs: number): boolean;
  /** Counts the member at its rating until `release` (the zone's pin). */
  pin(stationId: string): string;
  release(stationId: string, token: string): void;
  now(): number;
  scheduler: Scheduler;
  logger: Logger;
}

/**
 * The takeover of a member that becomes limited (review H1, safety spec U11): profiles and
 * settings from before may still win over the controller's limit, a foreign station maximum at
 * a higher stack level, a 2.1 LocalGeneration profile that adds capacity on top, or smart
 * charging turned off. The zone counts the member at its rating until a read after the cleanup
 * shows none is left:
 * 1. OCPP 2.x: GetChargingProfiles for the station maximum; each foreign one is cleared by its id
 *    through the one limit path (U9). OCPP 1.6 has no such read: the charge point maximum is
 *    cleared by purpose through U9, every such profile, the controller's own too (the cycle sends
 *    it again).
 * 2. OCPP 2.1: GetChargingProfiles for LocalGeneration. No clear removes one (K10.FR.06, FR.09):
 *    the controller sets its own 0 kW LocalGeneration profile at a stack level above every one
 *    found, the leading one for that purpose.
 * 3. A second read shows no foreign station maximum and no LocalGeneration above the controller's.
 * 4. OCPP 2.x: GetVariables SmartChargingCtrlr.Enabled, and SetVariables it to true when it is not.
 * A refusal, an error, a timeout or no room keeps the member at its rating and tries again later.
 * A member that disconnects is taken over again when it comes back.
 */
export class MemberTakeover {
  readonly #o: TakeoverOptions;
  readonly #done = new Set<string>();
  readonly #running = new Map<string, string>();
  /** The limited period of each member: a run counts only for the period it started in. */
  readonly #epoch = new Map<string, number>();
  /** When each member's limited period started (its takeover counts only from then). */
  readonly #since = new Map<string, number>();
  /** The stack level of the 0 kW LocalGeneration profile the station accepted this period. */
  readonly #ownGeneration = new Map<string, number>();
  /** Runs that failed and wait for their retry: a change of what is limited starts them now. */
  readonly #retry = new Map<string, TimerHandle>();

  constructor(options: TakeoverOptions) {
    this.#o = options;
  }

  /** The member is taken over (both confirmed) since it last connected. */
  confirmed(stationId: string): boolean {
    return this.#done.has(stationId);
  }

  disconnected(stationId: string): void {
    this.#endPeriod(stationId);
  }

  /** The member's limited period ended: its takeover and any run in flight no longer count. */
  #endPeriod(stationId: string): void {
    this.#retry.get(stationId)?.cancel();
    this.#retry.delete(stationId);
    this.#done.delete(stationId);
    this.#since.delete(stationId);
    this.#ownGeneration.delete(stationId);
    this.#epoch.set(stationId, (this.#epoch.get(stationId) ?? 0) + 1);
    const token = this.#running.get(stationId);
    this.#running.delete(stationId);
    if (token !== undefined) this.#o.release(stationId, token);
  }

  /**
   * A takeover belongs to one limited period (review High): a member the controller stops
   * limiting loses it, so the next limited period starts with clear and confirm again, the member
   * counted at its rating until then. Call on every change of what the controller limits.
   */
  sweep(stationIds: readonly string[]): void {
    for (const id of stationIds) {
      if (!this.#o.limits(id)) {
        if (this.#done.has(id) || this.#running.has(id)) this.#endPeriod(id);
      } else this.check(id);
    }
  }

  /** Starts the takeover of a connected member the controller limits and has not taken over. */
  check(stationId: string): void {
    const waiting = this.#retry.get(stationId);
    const token = this.#running.get(stationId);
    if (waiting !== undefined && token !== undefined) {
      // A change (a hold ended, a layout or a zone stored) may let the cleanup through now.
      waiting.cancel();
      this.#retry.delete(stationId);
      if (this.#o.connected(stationId) && this.#o.limits(stationId)) {
        void this.#run(stationId, token, this.#epoch.get(stationId) ?? 0);
      }
      return;
    }
    if (this.#done.has(stationId) || this.#running.has(stationId)) return;
    if (!this.#o.connected(stationId) || !this.#o.limits(stationId)) return;
    const pinToken = this.#o.pin(stationId);
    if (!this.#since.has(stationId)) this.#since.set(stationId, this.#o.now());
    this.#running.set(stationId, pinToken);
    void this.#run(stationId, pinToken, this.#epoch.get(stationId) ?? 0);
  }

  /** True while the run that started in `epoch` still belongs to the member's current period. */
  #current(stationId: string, token: string, epoch: number): boolean {
    return (this.#epoch.get(stationId) ?? 0) === epoch && this.#running.get(stationId) === token;
  }

  async #run(stationId: string, token: string, epoch: number): Promise<void> {
    let ok: boolean | 'wait' = false;
    try {
      ok = await this.#takeOver(stationId);
    } catch (err) {
      this.#o.logger.warn({ err, stationId }, 'member takeover failed; counted at its rating');
    }
    // A run from an earlier limited period never marks the current one done (review race).
    if (!this.#current(stationId, token, epoch)) {
      this.check(stationId);
      return;
    }
    if (ok === true && this.#o.limits(stationId)) {
      this.#done.add(stationId);
      this.#running.delete(stationId);
      this.#o.release(stationId, token);
      this.#o.logger.info({ stationId }, 'member taken over');
      return;
    }
    // Still pinned at its rating: try again later while it stays connected and limited.
    this.#retry.get(stationId)?.cancel();
    const timer = this.#o.scheduler.after(
      ok === 'wait' ? TAKEOVER_WAIT_MS : TAKEOVER_RETRY_MS,
      () => {
        this.#retry.delete(stationId);
        if (!this.#current(stationId, token, epoch)) return;
        if (!this.#o.connected(stationId) || !this.#o.limits(stationId)) {
          this.#running.delete(stationId);
          this.#o.release(stationId, token);
          return;
        }
        void this.#run(stationId, token, epoch);
      },
    );
    this.#retry.set(stationId, timer);
  }

  async #takeOver(stationId: string): Promise<boolean | 'wait'> {
    const protocol = this.#o.protocolOf(stationId);
    if (protocol === 'ocpp1.6') {
      const cleared = await this.#o.clear(stationId, {
        chargingProfilePurpose: 'ChargePointMaxProfile',
      });
      // Unknown: the station holds no such profile.
      return cleared?.['status'] === 'Accepted' || cleared?.['status'] === 'Unknown';
    }
    const v21 = protocol === 'ocpp2.1';
    const since = this.#since.get(stationId) ?? this.#o.now();
    if (!this.#o.limitAccepted(stationId, since)) return 'wait';
    const ours = (p: StationProfile): boolean => this.#o.ownsLimit(stationId, p, since);
    const maxes = await this.#o.readProfiles(stationId, 'ChargingStationMaxProfile');
    for (const foreign of maxes.filter((p) => !ours(p))) {
      const payload = { chargingProfileId: foreign.id };
      // A clear by an id the station holds removes exactly that profile (K10.FR.03).
      const removes = clearedBy(
        { id: foreign.id, purpose: undefined, stackLevel: undefined, evse: undefined },
        maxes,
      );
      if (removes.length !== 1 || removes[0]?.id !== foreign.id) return false;
      const cleared = await this.#o.clear(stationId, payload);
      if (cleared?.['status'] !== 'Accepted' && cleared?.['status'] !== 'Unknown') return false;
    }
    if (v21 && !(await this.#outrankLocalGeneration(stationId))) return false;
    // Confirmed only by a read after the cleanup.
    const after = await this.#o.readProfiles(stationId, 'ChargingStationMaxProfile');
    if (after.some((p) => !ours(p))) return false;
    const generation = this.#ownGeneration.get(stationId);
    if (
      v21 &&
      !leadsLocalGeneration(await this.#o.readProfiles(stationId, 'LocalGeneration'), generation)
    ) {
      return false;
    }
    const ref = { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } };
    const read = await this.#o.call(stationId, 'GetVariables', { getVariableData: [ref] });
    const result = (read['getVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    const status = result?.['attributeStatus'];
    // A station without the variable cannot turn smart charging off.
    if (status === 'UnknownComponent' || status === 'UnknownVariable') return true;
    if (status === 'Accepted' && result?.['attributeValue'] === 'true') return true;
    const set = await this.#o.call(stationId, 'SetVariables', {
      setVariableData: [{ ...ref, attributeValue: 'true' }],
    });
    const setResult = (set['setVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    return setResult?.['attributeStatus'] === 'Accepted';
  }

  /** Sets the 0 kW LocalGeneration profile above every foreign one (U11); true when it leads. */
  async #outrankLocalGeneration(stationId: string): Promise<boolean> {
    const found = await this.#o.readProfiles(stationId, 'LocalGeneration');
    const own = this.#ownGeneration.get(stationId);
    if (leadsLocalGeneration(found, own)) return true;
    // Above every other one, a profile reusing the controller's id included: the set replaces
    // that one by its id (K01.FR.05).
    const top = Math.max(...found.filter((p) => !isOwnGeneration(p, own)).map((p) => p.stackLevel));
    const reply = await this.#o.call(stationId, 'SetChargingProfile', {
      evseId: 0,
      chargingProfile: zeroLocalGeneration(top + 1, this.#o.now()),
    });
    if (reply['status'] !== 'Accepted') return false;
    this.#ownGeneration.set(stationId, top + 1);
    return true;
  }
}

/** The controller's own 0 kW LocalGeneration profile: its id, EVSE 0 and the level it set. */
function isOwnGeneration(p: StationProfile, ownLevel: number | undefined): boolean {
  return (
    ownLevel !== undefined &&
    p.id === LOCAL_GENERATION_PROFILE_ID &&
    p.purpose === 'LocalGeneration' &&
    p.evse === 0 &&
    p.stackLevel === ownLevel
  );
}

/**
 * True when no LocalGeneration profile can add capacity: none at all, or the controller's 0 kW
 * one (set this period at `ownLevel`) above every other (the leading one, Part 2 3.6). A profile
 * that only reuses the controller's id is another one (third review M1).
 */
export function leadsLocalGeneration(
  profiles: readonly StationProfile[],
  ownLevel?: number,
): boolean {
  const foreign = profiles.filter((p) => !isOwnGeneration(p, ownLevel));
  if (foreign.length === 0) return true;
  const own = profiles.find((p) => isOwnGeneration(p, ownLevel));
  return own !== undefined && foreign.every((p) => p.stackLevel < own.stackLevel);
}

/** The controller's 0 kW LocalGeneration profile for EVSE 0 (the whole station). */
export function zeroLocalGeneration(stackLevel: number, nowMs: number): Record<string, unknown> {
  return {
    id: LOCAL_GENERATION_PROFILE_ID,
    stackLevel,
    chargingProfilePurpose: 'LocalGeneration',
    chargingProfileKind: 'Absolute',
    chargingSchedule: [
      {
        id: 1,
        startSchedule: new Date(nowMs).toISOString(),
        chargingRateUnit: 'W',
        chargingSchedulePeriod: [{ startPeriod: 0, limit: 0 }],
      },
    ],
  };
}
