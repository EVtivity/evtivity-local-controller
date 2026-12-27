// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { LOAD_MANAGEMENT_PROFILE_ID } from '@evtivity/load-rules/load-management-profiles';
import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';
import { clearedBy, type StationProfile } from './clear-effect.js';
import type { ReadPurpose } from './profile-reports.js';
import type { LimitConfirmations, ReadFindings, ReadToken } from './limit-confirmation.js';
import type { MarkerKind } from './member-markers.js';
import { MemberLanes } from './member-lanes.js';

/** What the takeover needs from `memberLimitView` (redesign U11, U13), read through it only. */
export interface TakeoverPlan {
  /** The level the controller's profiles sit at (the top level). */
  stackLevel: number;
  /** The id of the controller's 0 kW LocalGeneration profile (the ledger's). */
  generationId: number;
  /** True for a controller station maximum left from earlier (F21). */
  isLeftover: (id: number) => boolean;
  /** The CSMS turned smart charging off (F15): never written back while it stands. */
  smartChargingOffByCsms: boolean;
  /** A CSMS network change waits for a reconnect and a passed takeover (F17). */
  networkChange: boolean;
  /** W1: no re-establish before this time (epoch ms; 0: none). */
  waitUntilMs: number;
}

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
    /**
     * Info (review): the clear goes out, in the member's lane, only while its generation is still
     * the one the takeover's reads started at and `stillLeftover` holds there: a profile the CSMS
     * sent under that id after the reads is never removed.
     */
    fence?: { generation: number; stillLeftover: () => boolean },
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
  /**
   * Reads and records the member's top stack level for this connection (redesign U13, F8): null
   * when it cannot be read, and the member stays at its rating.
   */
  readStackLevel(stationId: string): Promise<number | null>;
  /**
   * The read-back record of `memberLimitView` (redesign U13): a passed takeover confirms the
   * controller's limit there, for the period and lift it read in.
   */
  confirmations?: LimitConfirmations;
  /** The member's plan from `memberLimitView`; null when it has none (not limited). */
  plan?: (stationId: string) => TakeoverPlan | null;
  /**
   * A foreign station maximum the takeover leaves below the top level: its limit becomes a cap of
   * the member (U14). Rejects when it is not stored (the run fails and tries again).
   */
  foundStationMax?: (stationId: string, profile: StationProfile) => Promise<void>;
  /** Releases a marker a passed read proves gone (F15, F17), inside the member's lane. */
  releaseMarker?: (stationId: string, kind: MarkerKind) => Promise<void>;
  /**
   * The members' lanes (redesign per-member lane): a run takes the generation when its reads
   * start and decides its confirmation and its releases in one lane operation that runs only
   * while no later operation (a lift, a marker set, a new connection) superseded them.
   */
  lanes?: MemberLanes;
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
 *    through the one limit path (U9). OCPP 1.6 has no such read: the member is confirmed once the
 *    station accepted the controller's charge point maximum at its top stack level after the
 *    reads started (1.6 3.13.2: the highest level prevails, the same level and purpose replaces),
 *    with no clear (plan 2026-12-21-conformance-fixes.md, 2.7).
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
  /** The lane generation the current run's reads started at (the leftover clear's fence). */
  readonly #readGeneration = new Map<string, number>();
  /** The lane generation each member connected at (F17, M3). */
  readonly #reconnected = new Map<string, number>();
  /** The lane generation the CSMS last set each member's network marker at (F17, M3). */
  readonly #networkSetAt = new Map<string, number>();
  readonly #lanes: MemberLanes;
  /** Members whose top stack level was read in this limited period. */
  readonly #levelRead = new Set<string>();
  /** Runs that failed and wait for their retry: a change of what is limited starts them now. */
  readonly #retry = new Map<string, TimerHandle>();

  constructor(options: TakeoverOptions) {
    this.#o = options;
    this.#lanes = options.lanes ?? new MemberLanes();
  }

  /** The member is taken over (both confirmed) since it last connected. */
  confirmed(stationId: string): boolean {
    return this.#done.has(stationId);
  }

  disconnected(stationId: string): void {
    this.#endPeriod(stationId);
    this.#reconnected.delete(stationId);
  }

  /** The member connected to the controller (F17: a network change may end after its takeover). */
  connected(stationId: string): void {
    // A new connection supersedes what earlier reads learned; it is recorded in the lane.
    void this.#lanes.run(stationId, (lane) => {
      lane.bump();
      this.#reconnected.set(stationId, this.#lanes.generation(stationId));
      return Promise.resolve();
    });
  }

  /** The CSMS set the member's network marker in the lane operation at `generation` (M3). */
  networkMarkerSet(stationId: string, generation: number): void {
    this.#networkSetAt.set(stationId, generation);
  }

  /** The member's limited period ended: its takeover and any run in flight no longer count. */
  #endPeriod(stationId: string): void {
    this.#retry.get(stationId)?.cancel();
    this.#retry.delete(stationId);
    this.#done.delete(stationId);
    this.#since.delete(stationId);
    this.#levelRead.delete(stationId);
    this.#o.confirmations?.end(stationId);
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

  /**
   * A lifting CSMS call went to the member (redesign U13, W1): the limit counts as gone until a
   * new read confirms it. The member is pinned at its rating and read again once the W1 wait is
   * over. A run already in flight read before the lift: its confirmation fails and it retries.
   */
  reestablish(stationId: string): void {
    if (!this.#o.connected(stationId) || !this.#o.limits(stationId)) return;
    this.#done.delete(stationId);
    // The read waits for the controller's limit accepted after the lift (it goes out again on
    // the next cycle), not one from before it.
    this.#since.set(stationId, this.#o.now());
    if (this.#running.has(stationId)) return;
    const token = this.#o.pin(stationId);
    this.#running.set(stationId, token);
    const epoch = this.#epoch.get(stationId) ?? 0;
    const wait = Math.max(0, (this.#o.plan?.(stationId)?.waitUntilMs ?? 0) - this.#o.now());
    this.#retry.get(stationId)?.cancel();
    this.#retry.set(
      stationId,
      this.#o.scheduler.after(wait, () => {
        this.#retry.delete(stationId);
        if (this.#current(stationId, token, epoch)) void this.#run(stationId, token, epoch);
      }),
    );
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
    if (!this.#since.has(stationId)) {
      this.#since.set(stationId, this.#o.now());
      this.#o.confirmations?.begin(stationId);
    }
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

  /** One run; a passed run confirms the limit only for the period and lift it read in (U13). */
  async #takeOver(stationId: string): Promise<boolean | 'wait'> {
    let token: ReadToken | undefined;
    let generation = 0;
    const result = await this.#steps(stationId, async () => {
      // The reads that prove the limit start now, in the lane: a later operation voids them.
      generation = await this.#lanes.run(
        stationId,
        (lane) => Promise.resolve(lane.generation),
        'high',
      );
      this.#readGeneration.set(stationId, generation);
      token = this.#o.confirmations?.readStarted(stationId);
    });
    if (result === 'wait') return 'wait';
    if (result === false) return false;
    // One lane operation decides the confirmation and every release, only while nothing since
    // the reads started superseded them (a lift, a marker set, a new connection).
    const decided = await this.#lanes.runIf(stationId, generation, async () => {
      const ok =
        this.#o.confirmations !== undefined && token !== undefined
          ? this.#o.confirmations.confirm(token, result.findings)
          : result.findings.ownLeads &&
            !result.findings.foreignTop &&
            result.findings.generationLeads &&
            result.findings.enabled;
      if (!ok) return false;
      const plan = this.#o.plan?.(stationId) ?? null;
      if (result.enabledRead && plan?.smartChargingOffByCsms === true) {
        await this.#o.releaseMarker?.(stationId, 'smartChargingOff');
      }
      // F17: a network change ends once the member came back to the controller after it was set.
      const connectedAt = this.#reconnected.get(stationId);
      if (
        plan?.networkChange === true &&
        connectedAt !== undefined &&
        connectedAt > (this.#networkSetAt.get(stationId) ?? -1)
      ) {
        await this.#o.releaseMarker?.(stationId, 'networkChange');
      }
      return true;
    });
    return decided.ran && decided.value;
  }

  async #steps(
    stationId: string,
    reading: () => Promise<void>,
  ): Promise<{ findings: ReadFindings; enabledRead: boolean } | false | 'wait'> {
    const protocol = this.#o.protocolOf(stationId);
    // Redesign F8: nothing is placed or cleared before the top stack level is known. It is read
    // once per limited period (the connection's); an unreadable one is read again next run.
    if (!this.#levelRead.has(stationId)) {
      if ((await this.#o.readStackLevel(stationId)) === null) return false;
      this.#levelRead.add(stationId);
    }
    // The reads that prove the limit start now: a lift after this point voids them (F2).
    await reading();
    if (protocol === 'ocpp1.6') {
      // Plan 2026-12-21-conformance-fixes.md, 2.7 (S1, S2): OCPP 1.6 has no profile read, and
      // its rules make the controller's charge point maximum lead once the station accepted it
      // at the top level: the highest stack level prevails, nothing goes above
      // ChargeProfileMaxStackLevel, and a profile of the same level and purpose is replaced
      // (1.6 3.13.2, 5.16.4). So the member is confirmed by that acceptance after these reads
      // started, never by a clear: a clear by purpose would remove the controller's maximum too
      // and wait for room only the other members' confirmation could make.
      const since = this.#since.get(stationId) ?? this.#o.now();
      if (!this.#o.limitAccepted(stationId, since)) return 'wait';
      return {
        findings: { ownLeads: true, foreignTop: false, generationLeads: true, enabled: true },
        enabledRead: false,
      };
    }
    const v21 = protocol === 'ocpp2.1';
    const plan = this.#o.plan?.(stationId) ?? null;
    const top = plan?.stackLevel ?? 1;
    const leftover = (p: StationProfile): boolean => plan?.isLeftover(p.id) === true;
    const since = this.#since.get(stationId) ?? this.#o.now();
    if (!this.#o.limitAccepted(stationId, since)) return 'wait';
    const ours = (p: StationProfile): boolean => this.#o.ownsLimit(stationId, p, since);
    // D1: a foreign station maximum at or above the top level, or on another EVSE, stays on the
    // station; the member counts at its rating until a read shows it gone.
    const atTop = (p: StationProfile): boolean => p.evse !== 0 || p.stackLevel >= top;
    const maxes = await this.#o.readProfiles(stationId, 'ChargingStationMaxProfile');
    for (const foreign of maxes.filter((p) => !ours(p))) {
      if (leftover(foreign)) {
        // A controller leftover (F21): cleared by its id through the one limit path (U9), the
        // member at its rating meanwhile.
        const removes = clearedBy(
          { id: foreign.id, purpose: undefined, stackLevel: undefined, evse: undefined },
          maxes,
        );
        if (removes.length !== 1 || removes[0]?.id !== foreign.id) return false;
        const cleared = await this.#o.clear(
          stationId,
          { chargingProfileId: foreign.id },
          {
            generation: this.#readGeneration.get(stationId) ?? -1,
            stillLeftover: () => this.#o.plan?.(stationId)?.isLeftover(foreign.id) === true,
          },
        );
        if (cleared?.['status'] !== 'Accepted' && cleared?.['status'] !== 'Unknown') return false;
      } else if (!atTop(foreign)) {
        // A lower CSMS limit stays on the station and caps the member (U14).
        await this.#o.foundStationMax?.(stationId, foreign);
      }
    }
    const localGeneration = v21
      ? await this.#placeGeneration(stationId, plan, top)
      : { leads: true, foreignTop: false, own: false };
    // Confirmed only by a read after the cleanup.
    const after = await this.#o.readProfiles(stationId, 'ChargingStationMaxProfile');
    if (after.some(leftover)) return false;
    const smart = await this.#smartCharging(stationId, plan);
    return {
      findings: {
        ownLeads: after.some(ours),
        foreignTop: after.some((p) => !ours(p) && atTop(p)) || localGeneration.foreignTop,
        generationLeads: localGeneration.leads,
        ownGeneration: localGeneration.own,
        enabled: smart.enabled,
      },
      enabledRead: smart.readTrue,
    };
  }

  /**
   * SmartChargingCtrlr.Enabled (F15): true when it reads true (a CSMS marker is then released) or
   * the station has no such variable. When it is off and the CSMS turned it off, the controller
   * does not write it back; otherwise it sets it true.
   */
  async #smartCharging(
    stationId: string,
    plan: TakeoverPlan | null,
  ): Promise<{ enabled: boolean; readTrue: boolean }> {
    const ref = { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } };
    const read = await this.#o.call(stationId, 'GetVariables', { getVariableData: [ref] });
    const result = (read['getVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    const status = result?.['attributeStatus'];
    // A station without the variable cannot turn smart charging off.
    if (status === 'UnknownComponent' || status === 'UnknownVariable') {
      return { enabled: true, readTrue: true };
    }
    // A read of true releases a CSMS marker, decided with the confirmation in the lane.
    if (status === 'Accepted' && result?.['attributeValue'] === 'true') {
      return { enabled: true, readTrue: true };
    }
    if (plan?.smartChargingOffByCsms === true) return { enabled: false, readTrue: false };
    const set = await this.#o.call(stationId, 'SetVariables', {
      setVariableData: [{ ...ref, attributeValue: 'true' }],
    });
    const setResult = (set['setVariableResult'] as Record<string, unknown>[] | undefined)?.[0];
    return { enabled: setResult?.['attributeStatus'] === 'Accepted', readTrue: false };
  }

  /**
   * The controller's 0 kW LocalGeneration at the top level on EVSE 0 (redesign decision 1, U11):
   * set when it is not there, then read again. It leads when it is there and every foreign one
   * sits lower on EVSE 0; a station that refuses it and holds none has nothing that adds capacity
   * (F6). A foreign one at or above the top level is left (D1), and one on another EVSE cannot
   * be outranked from EVSE 0: either keeps the member at its rating.
   */
  async #placeGeneration(
    stationId: string,
    plan: TakeoverPlan | null,
    top: number,
  ): Promise<{ leads: boolean; foreignTop: boolean; own: boolean }> {
    const id = plan?.generationId ?? LOCAL_GENERATION_PROFILE_ID;
    const isOwn = (p: StationProfile): boolean =>
      p.id === id && p.purpose === 'LocalGeneration' && p.evse === 0 && p.stackLevel === top;
    let found = await this.#o.readProfiles(stationId, 'LocalGeneration');
    if (!found.some(isOwn)) {
      const reply = await this.#o.call(stationId, 'SetChargingProfile', {
        evseId: 0,
        chargingProfile: zeroLocalGeneration(top, this.#o.now(), id),
      });
      if (reply['status'] === 'Accepted') {
        found = await this.#o.readProfiles(stationId, 'LocalGeneration');
      }
    }
    const foreign = found.filter((p) => !isOwn(p));
    const foreignTop = foreign.some((p) => p.stackLevel >= top);
    const leads =
      foreign.length === 0 ||
      (found.some(isOwn) && foreign.every((p) => p.evse === 0 && p.stackLevel < top));
    const own = found.some(isOwn) && foreign.every((p) => p.evse === 0 && p.stackLevel < top);
    return { leads: leads && !foreignTop, foreignTop, own };
  }
}

/** The controller's 0 kW LocalGeneration profile for EVSE 0 (the whole station). */
export function zeroLocalGeneration(
  stackLevel: number,
  nowMs: number,
  id: number = LOCAL_GENERATION_PROFILE_ID,
): Record<string, unknown> {
  return {
    id,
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
