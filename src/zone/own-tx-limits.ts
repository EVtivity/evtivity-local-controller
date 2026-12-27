// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mapSetChargingProfile16 } from '@evtivity/ocpp-protocol';
import { conductorFactor } from '@evtivity/load-rules/load-allocation';
import { EPSILON_KW, type StationPowerInfo } from '@evtivity/load-rules/load-management-model';
import {
  LOAD_MANAGEMENT_REFRESH_MS,
  LOAD_MANAGEMENT_STACK_LEVEL,
} from '@evtivity/load-rules/load-management-profiles';
import type { Logger } from '../lib/logger.js';
import type { MemberCircuit, MemberSession } from './csms-tx-profiles.js';
import type { CallMember } from './limit-sender.js';

/**
 * The controller's own TxProfile per EVSE and transaction (safety spec U12, owner decision
 * 2026-12-19): how the controller applies a held CSMS TxProfile or TxDefaultProfile on a member.
 * Each charging EVSE with a held limit gets a TxProfile at the lower of that limit and the
 * member's allocation, so a member with several EVSEs is held per EVSE. The station maximum the
 * zone cycle sends still bounds the whole member (U1); these profiles only lower an EVSE.
 */

/** Profile ids of the controller's TxProfiles: this base plus the EVSE number (int32). */
export const OWN_TX_PROFILE_ID_BASE = 2_000_000_000;

/** A refused or unanswered TxProfile goes out again after this time. */
export const OWN_TX_RETRY_MS = 30_000;

/** The longest pause after calls the member did not answer. */
export const OWN_TX_SILENT_MAX_MS = 300_000;

export const ownTxProfileId = (evse: number): number => OWN_TX_PROFILE_ID_BASE + evse;

/** The id of the controller's safe minimum TxDefaultProfile on EVSE 0 (LC01.FR.040, D3). */
export const OWN_TX_DEFAULT_PROFILE_ID = OWN_TX_PROFILE_ID_BASE - 1;

/** The stack level of the controller's TxProfiles when no plan gives the top level. */
export const OWN_TX_STACK_LEVEL = LOAD_MANAGEMENT_STACK_LEVEL;

/** Where the controller's Tx profiles go on a member (`memberLimitView`'s plan, U13). */
export interface TxPlan {
  stackLevel: number;
  txId: (evse: number) => number;
  txDefaultId: number;
}

/** The longest wait before a refused TxDefaultProfile goes out again (F31). */
export const OWN_TX_DEFAULT_MAX_WAIT_MS = 3_600_000;

interface Sent {
  /** The id it was sent under (the ledger's at that time). */
  id: number;
  transactionId: string;
  kw: number;
  state: 'accepted' | 'refused' | 'stale';
  atMs: number;
}

/** The held CSMS limits of a member's running sessions at this moment, kW per EVSE. */
type CapsNow = (station: StationPowerInfo) => ReadonlyMap<number, number>;

/** What one step of a run did: nothing left to send, a call the station answered or did not. */
type Step = 'nothing' | 'answered' | 'unanswered';

/** What a cycle wants on a member; a newer one replaces it while a run waits for the station. */
interface Want {
  station: StationPowerInfo;
  protocol: string | null | undefined;
  rateUnit: 'A' | 'W';
  caps: ReadonlyMap<number, number>;
  sessions: readonly MemberSession[];
  stationKw: number;
  nowMs: number;
  plan: TxPlan;
}

/** The member's circuit and EVSEs, from its zone configuration entry. */
export function circuitOf(station: StationPowerInfo): MemberCircuit {
  return {
    voltageV: station.circuitVoltageV ?? 230,
    phases: station.circuitPhases ?? 3,
    evses: (station.stationEvses ?? []).map((e) => ({ evseNumber: e.evseNumber, kind: e.kind })),
  };
}

/** The most an EVSE may draw by its rating, kW. */
function evseRatingKw(station: StationPowerInfo, evse: number): number {
  const e = station.stationEvses?.find((x) => x.evseNumber === evse);
  if (e === undefined) return Number.POSITIVE_INFINITY;
  if (e.kind === 'dc') return e.ratingKw ?? Number.POSITIVE_INFINITY;
  const c = circuitOf(station);
  return e.ratingKw ?? (e.ratingA * c.voltageV * conductorFactor(c.phases)) / 1000;
}

export class OwnTxLimits {
  readonly #sent = new Map<string, Map<number, Sent>>();
  /** The safe minimum TxDefaultProfile per member (LC01.FR.040): sent, refused (with tries). */
  readonly #defaults = new Map<
    string,
    { id: number; state: 'accepted' | 'refused' | 'stale'; atMs: number; tries: number }
  >();
  /** The run in progress per member, with the newest wish of the cycles. */
  readonly #runs = new Map<string, { want: Want; done: Promise<void> }>();
  /**
   * Members that did not answer: nothing more until then. Every call holds the member's lane until
   * its timeout, and the station maximum, the limit that bounds the zone, needs that lane.
   */
  readonly #silent = new Map<string, { tries: number; untilMs: number }>();
  readonly #call: CallMember;
  readonly #logger: Logger;
  readonly #capsNow: CapsNow;

  constructor(call: CallMember, logger: Logger, capsNow: CapsNow = () => new Map()) {
    this.#call = call;
    this.#logger = logger;
    this.#capsNow = capsNow;
  }

  /** The ids of the controller's TxProfiles the member may hold. */
  ids(stationId: string): Set<number> {
    return new Set([...(this.#sent.get(stationId)?.keys() ?? [])].map(ownTxProfileId));
  }

  /** The member's TxProfiles may be gone (a clear went through, a reboot): sent again. */
  invalidate(stationId: string): void {
    this.#silent.delete(stationId);
    // New entries: the answer to a profile on its way no longer counts for them.
    const sent = this.#sent.get(stationId);
    for (const [evse, s] of sent ?? []) sent?.set(evse, { ...s, state: 'stale' });
    const d = this.#defaults.get(stationId);
    if (d !== undefined) this.#defaults.set(stationId, { ...d, state: 'stale' });
  }

  /** Members the controller holds Tx profile state for. */
  stationIds(): string[] {
    return [...new Set([...this.#sent.keys(), ...this.#defaults.keys()])];
  }

  /**
   * The member stops being limited (F28): the ids of the controller's TxDefaultProfile and
   * TxProfiles the caller clears, and the member is forgotten.
   */
  leave(stationId: string): number[] {
    const ids = this.sentIds(stationId);
    this.#sent.delete(stationId);
    this.#defaults.delete(stationId);
    this.#runs.delete(stationId);
    this.#silent.delete(stationId);
    return ids;
  }

  /** The ids the controller sent the member its Tx profiles under (recorded at send time). */
  sentIds(stationId: string): number[] {
    const d = this.#defaults.get(stationId);
    return [
      ...(d === undefined ? [] : [d.id]),
      ...[...(this.#sent.get(stationId)?.values() ?? [])].map((x) => x.id),
    ];
  }

  /** True when the EVSE holds the controller's TxProfile for this transaction at or below `kw`. */
  holds(stationId: string, evse: number, transactionId: string, kw: number): boolean {
    const sent = this.#sent.get(stationId)?.get(evse);
    return (
      sent?.state === 'accepted' &&
      sent.transactionId === transactionId &&
      sent.kw <= kw + EPSILON_KW
    );
  }

  /**
   * The most the zone counts the member at, kW, by its held CSMS limits: each charging EVSE at
   * its limit (an EVSE without one at its rating), and while an EVSE's own TxProfile at or below
   * its limit is not confirmed, the whole member at that EVSE's limit (the station maximum then
   * keeps the EVSE within it). Null: no charging EVSE has a held limit. Only ever lowers what the
   * member counts at.
   */
  demandKw(
    station: StationPowerInfo,
    caps: ReadonlyMap<number, number>,
    sessions: readonly MemberSession[],
  ): number | null {
    if (caps.size === 0) return null;
    let kw = 0;
    for (const s of sessions) kw += caps.get(s.evseNumber) ?? evseRatingKw(station, s.evseNumber);
    for (const s of sessions) {
      const cap = caps.get(s.evseNumber);
      if (cap !== undefined && !this.holds(station.stationId, s.evseNumber, s.transactionId, cap)) {
        kw = Math.min(kw, cap);
      }
    }
    return kw;
  }

  /**
   * Sends each charging EVSE with a held limit the controller's TxProfile at the lower of that
   * limit and `stationKw` (the member's allocation). An EVSE whose held limit ended while its
   * transaction runs keeps the controller's TxProfile at `stationKw` until the transaction ends
   * (the station drops it then, K01), so the controller never clears one. Never throws.
   *
   * One run per member at a time, and no caller has to wait for it: a station that answers late or
   * never delays only itself. A newer call while a run waits hands it the newest values.
   */
  apply(
    station: StationPowerInfo,
    protocol: string | null | undefined,
    rateUnit: 'A' | 'W',
    caps: ReadonlyMap<number, number>,
    sessions: readonly MemberSession[],
    stationKw: number,
    nowMs: number,
    plan: TxPlan = {
      stackLevel: OWN_TX_STACK_LEVEL,
      txId: ownTxProfileId,
      txDefaultId: OWN_TX_DEFAULT_PROFILE_ID,
    },
  ): Promise<void> {
    const stationId = station.stationId;
    const want = { station, protocol, rateUnit, caps, sessions, stationKw, nowMs, plan };
    const running = this.#runs.get(stationId);
    if (running !== undefined) {
      running.want = want;
      return running.done;
    }
    const run = { want, done: Promise.resolve() };
    this.#runs.set(stationId, run);
    run.done = this.#run(stationId, run)
      .catch((err: unknown) => {
        this.#logger.error({ err, stationId }, 'EVSE limits not sent');
      })
      .finally(() => {
        if (this.#runs.get(stationId) === run) this.#runs.delete(stationId);
      });
    return run.done;
  }

  /** Sends what is wanted, starting over with the newest wish after each answer. */
  async #run(stationId: string, run: { want: Want }): Promise<void> {
    while (this.#runs.get(stationId) === run) {
      const want = run.want;
      if (want.nowMs < (this.#silent.get(stationId)?.untilMs ?? 0)) return;
      const step = await this.#sendNext(stationId, want);
      if (step === 'unanswered') {
        const tries = (this.#silent.get(stationId)?.tries ?? 0) + 1;
        const pause = Math.min(OWN_TX_RETRY_MS * 2 ** (tries - 1), OWN_TX_SILENT_MAX_MS);
        // The newest wish carries the time of the newest cycle.
        if (this.#runs.get(stationId) === run) {
          this.#silent.set(stationId, { tries, untilMs: run.want.nowMs + pause });
        }
        return;
      }
      if (step === 'answered') this.#silent.delete(stationId);
      else if (run.want === want) return;
    }
  }

  /** Sends the first limit the member still needs and waits for its answer. */
  async #sendNext(
    stationId: string,
    { station, protocol, rateUnit, caps, sessions, stationKw, nowMs, plan }: Want,
  ): Promise<Step> {
    const v16 = protocol === 'ocpp1.6';
    // LC01.FR.040, D3: a 2.x member gets the safe minimum TxDefaultProfile (0 W on EVSE 0).
    if (!v16) {
      const step = await this.#safeMinimum(stationId, plan, nowMs);
      if (step !== 'nothing') return step;
    }
    const sent = this.#sent.get(stationId) ?? new Map<number, Sent>();
    this.#sent.set(stationId, sent);
    // A transaction that ended took the controller's TxProfile with it.
    for (const [evse, prev] of [...sent]) {
      const session = sessions.find((s) => s.evseNumber === evse);
      if (session?.transactionId !== prev.transactionId) sent.delete(evse);
    }
    const circuit = circuitOf(station);
    // The CSMS may have lowered a limit since the cycle, while a station's answer was awaited.
    const capsNow = this.#capsNow(station);
    for (const s of sessions) {
      const known = [caps.get(s.evseNumber), capsNow.get(s.evseNumber)].filter(
        (kw) => kw !== undefined,
      );
      const cap = known.length === 0 ? undefined : Math.min(...known);
      const prev = sent.get(s.evseNumber);
      // LC01.FR.020 (decision 6): every charging EVSE of a 2.x member gets its share; a 1.6
      // member only where a held CSMS limit asks for it (decision 5).
      if (v16 && cap === undefined && prev === undefined) continue;
      const want = Math.max(
        0,
        Math.min(cap ?? Number.POSITIVE_INFINITY, stationKw, evseRatingKw(station, s.evseNumber)),
      );
      const same = prev !== undefined && Math.abs(prev.kw - want) <= EPSILON_KW;
      if (same && prev.state === 'accepted' && nowMs - prev.atMs < LOAD_MANAGEMENT_REFRESH_MS)
        continue;
      if (same && prev.state === 'refused' && nowMs - prev.atMs < OWN_TX_RETRY_MS) continue;
      const dc = circuit.evses.find((e) => e.evseNumber === s.evseNumber)?.kind === 'dc';
      const unit = dc ? 'W' : rateUnit;
      const limit =
        unit === 'W'
          ? Math.floor(want * 1000)
          : Math.floor(
              ((want * 1000) / (circuit.voltageV * conductorFactor(circuit.phases))) * 10,
            ) / 10;
      const body = {
        evseId: s.evseNumber,
        chargingProfile: {
          id: plan.txId(s.evseNumber),
          stackLevel: plan.stackLevel,
          chargingProfilePurpose: 'TxProfile',
          chargingProfileKind: 'Relative',
          transactionId: s.transactionId,
          chargingSchedule: [
            { id: 1, chargingRateUnit: unit, chargingSchedulePeriod: [{ startPeriod: 0, limit }] },
          ],
        },
      };
      // Not confirmed until the station answers (fail closed in `demandKw`).
      const entry: Sent = {
        id: plan.txId(s.evseNumber),
        transactionId: s.transactionId,
        kw: want,
        state: 'stale',
        atMs: nowMs,
      };
      sent.set(s.evseNumber, entry);
      let accepted = false;
      let answered = true;
      try {
        const reply = await this.#call(
          stationId,
          'SetChargingProfile',
          v16 ? mapSetChargingProfile16(body) : body,
        );
        accepted = reply['status'] === 'Accepted';
      } catch (err) {
        this.#logger.info({ err, stationId, evse: s.evseNumber }, 'EVSE limit not answered');
        answered = false;
      }
      // Invalidated or forgotten while it was on its way: the answer proves nothing now.
      const step = answered ? 'answered' : 'unanswered';
      if (sent.get(s.evseNumber) !== entry) return step;
      sent.set(s.evseNumber, { ...entry, state: accepted ? 'accepted' : 'refused' });
      return step;
    }
    return 'nothing';
  }

  /**
   * Sends the safe minimum TxDefaultProfile once, again after a refusal or a clear (F31).
   */
  async #safeMinimum(stationId: string, plan: TxPlan, nowMs: number): Promise<Step> {
    const d = this.#defaults.get(stationId);
    if (d?.state === 'accepted') return 'nothing';
    if (d?.state === 'refused') {
      const wait = Math.min(OWN_TX_RETRY_MS * 2 ** (d.tries - 1), OWN_TX_DEFAULT_MAX_WAIT_MS);
      if (nowMs - d.atMs < wait) return 'nothing';
    }
    const body = {
      evseId: 0,
      chargingProfile: {
        id: plan.txDefaultId,
        stackLevel: plan.stackLevel,
        chargingProfilePurpose: 'TxDefaultProfile',
        chargingProfileKind: 'Relative',
        chargingSchedule: [
          { id: 1, chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: 0 }] },
        ],
      },
    };
    // Recorded before it goes out, so a member that leaves meanwhile gets it cleared.
    const entry = {
      id: plan.txDefaultId,
      state: 'stale' as const,
      atMs: nowMs,
      tries: d?.tries ?? 0,
    };
    this.#defaults.set(stationId, entry);
    let accepted = false;
    let step: Step = 'answered';
    try {
      accepted = (await this.#call(stationId, 'SetChargingProfile', body))['status'] === 'Accepted';
    } catch (err) {
      this.#logger.info({ err, stationId }, 'safe minimum TxDefaultProfile not answered');
      step = 'unanswered';
    }
    if (this.#defaults.get(stationId) !== entry) return step;
    this.#defaults.set(stationId, {
      ...entry,
      state: accepted ? 'accepted' : 'refused',
      tries: accepted ? 0 : (d?.state === 'refused' ? d.tries : 0) + 1,
    });
    return step;
  }
}
