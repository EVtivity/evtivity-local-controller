// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * What the controller knows of its limit on each member after the last lifting event (redesign
 * plan 2026-12-20, section 3.2, U13, W1). Held in memory: a controller restart knows no member as
 * confirmed, so each counts at its rating until its takeover read (F20).
 *
 * A read confirms only when it started in the member's current limited period and after its
 * latest lift (F2, F4). Its findings decide: the controller's station maximum leads at the top
 * level, no foreign station maximum or LocalGeneration sits at or above it, the controller's
 * LocalGeneration leads (2.1), and smart charging reads true.
 *
 * W1: after the first lift of an hour the controller re-sends its persistent profiles at once;
 * after each further one it waits `REESTABLISH_BASE_MS` doubled per lift in the last hour, up to
 * `REESTABLISH_MAX_WAIT_MS`, and it re-sends at most `REESTABLISH_MAX_PER_HOUR` times per rolling
 * hour. `memberLimitView` is the only reader of
 * `state` and `waitingUntil`.
 */

export const REESTABLISH_BASE_MS = 30_000;
export const REESTABLISH_MAX_WAIT_MS = 3_600_000;
export const REESTABLISH_MAX_PER_HOUR = 6;
const HOUR_MS = 3_600_000;

export interface ReadFindings {
  /** The controller's station maximum is on the station at the top level (1.6: accepted there). */
  ownLeads: boolean;
  /** A foreign station maximum or LocalGeneration sits at or above the top level (D1). */
  foreignTop: boolean;
  /** No LocalGeneration can add capacity (2.1), or the station has none. */
  generationLeads: boolean;
  /**
   * The controller's own 0 kW LocalGeneration is there and leads at the top level (2.1). Without
   * it, a lower CSMS LocalGeneration would lead and add capacity (security H2).
   */
  ownGeneration?: boolean;
  /** SmartChargingCtrlr.Enabled reads true (or the station has no such variable). */
  enabled: boolean;
}

export interface ReadToken {
  stationId: string;
  epoch: number;
  seq: number;
}

interface Member {
  epoch: number;
  seq: number;
  /** A lift happened and the controller has not sent its limit again since (W1). */
  pending: boolean;
  confirmedSeq: number;
  foreignTop: boolean;
  ownGeneration: boolean;
  lifts: number[];
  sends: number[];
}

export class LimitConfirmations {
  readonly #members = new Map<string, Member>();
  readonly #epochs = new Map<string, number>();

  #member(stationId: string): Member {
    let m = this.#members.get(stationId);
    if (m === undefined) {
      m = {
        epoch: this.#epochs.get(stationId) ?? 0,
        seq: 0,
        pending: false,
        confirmedSeq: -1,
        foreignTop: false,
        ownGeneration: false,
        lifts: [],
        sends: [],
      };
      this.#members.set(stationId, m);
    }
    return m;
  }

  /** A new limited period starts (a takeover of a newly limited or reconnected member). */
  begin(stationId: string): void {
    const m = this.#member(stationId);
    m.confirmedSeq = -1;
    m.foreignTop = false;
    m.ownGeneration = false;
  }

  /** The member's limited period ended (a disconnect, it stops being limited). */
  end(stationId: string): void {
    const epoch = (this.#epochs.get(stationId) ?? 0) + 1;
    this.#epochs.set(stationId, epoch);
    const m = this.#members.get(stationId);
    this.#members.set(stationId, {
      epoch,
      seq: 0,
      pending: m?.pending ?? false,
      confirmedSeq: -1,
      foreignTop: false,
      ownGeneration: false,
      lifts: m?.lifts ?? [],
      sends: m?.sends ?? [],
    });
  }

  /** A lifting CSMS call goes to the station now: earlier reads and confirmations no longer count. */
  lifted(stationId: string, nowMs: number): void {
    const m = this.#member(stationId);
    m.seq += 1;
    m.pending = true;
    m.confirmedSeq = -1;
    m.lifts = [...m.lifts.filter((t) => nowMs - t < HOUR_MS), nowMs];
  }

  /**
   * A forward sent at once may have changed what the station holds (a lower LocalGeneration,
   * review M1): earlier reads no longer confirm, but it is no lift and does not count toward W1.
   */
  unconfirm(stationId: string): void {
    const m = this.#member(stationId);
    m.seq += 1;
    m.confirmedSeq = -1;
  }

  /** The controller re-sends its persistent profiles after a lift (W1). */
  reestablished(stationId: string, nowMs: number): void {
    const m = this.#member(stationId);
    m.sends = [...m.sends.filter((t) => nowMs - t < HOUR_MS), nowMs];
  }

  /**
   * The controller sent the member its station maximum: the first send after a lift is a
   * re-establish and counts toward W1; other sends do not.
   */
  limitSent(stationId: string, nowMs: number, lowered = false): void {
    const m = this.#members.get(stationId);
    // A lowered limit always goes out and is no re-establish (review M1).
    if (m?.pending !== true || lowered) return;
    m.pending = false;
    this.reestablished(stationId, nowMs);
  }

  /** A read-back starts: only its token can confirm. */
  readStarted(stationId: string): ReadToken {
    const m = this.#member(stationId);
    return { stationId, epoch: m.epoch, seq: m.seq };
  }

  /** Records a read's findings; true when it confirms the controller's limit (U13 a). */
  confirm(token: ReadToken, findings: ReadFindings): boolean {
    const m = this.#member(token.stationId);
    if (token.epoch !== m.epoch || token.seq !== m.seq) return false;
    m.foreignTop = findings.foreignTop;
    m.ownGeneration = findings.ownGeneration === true;
    const ok =
      findings.ownLeads && !findings.foreignTop && findings.generationLeads && findings.enabled;
    m.confirmedSeq = ok ? m.seq : -1;
    return ok;
  }

  /** The member's confirmation (read only by `memberLimitView`). */
  viewState(stationId: string): { confirmed: boolean; foreignTop: boolean } {
    const m = this.#members.get(stationId);
    return {
      confirmed: m !== undefined && m.confirmedSeq === m.seq && m.confirmedSeq >= 0,
      foreignTop: m?.foreignTop ?? false,
    };
  }

  /**
   * True when the last confirmed read of this period, after the latest lift, showed the
   * controller's 0 kW LocalGeneration leading at the top level (read only by `memberLimitView`).
   */
  viewOwnGeneration(stationId: string): boolean {
    const m = this.#members.get(stationId);
    return m !== undefined && m.confirmedSeq === m.seq && m.confirmedSeq >= 0 && m.ownGeneration;
  }

  /**
   * W1: until when the controller waits before it re-sends its profiles to the member, epoch ms
   * (0: no wait). Read only by `memberLimitView` and by the re-establish scheduling.
   */
  viewWaitingUntil(stationId: string): number {
    const m = this.#members.get(stationId);
    if (m === undefined) return 0;
    let until = 0;
    const last = m.lifts.at(-1);
    if (last !== undefined) {
      const recent = m.lifts.filter((t) => last - t < HOUR_MS).length;
      // The first lift of an hour re-sends at once; every further one waits 30 s doubled.
      const wait =
        recent <= 1
          ? 0
          : Math.min(REESTABLISH_BASE_MS * 2 ** (recent - 2), REESTABLISH_MAX_WAIT_MS);
      until = wait === 0 ? 0 : last + wait;
    }
    const oldest = m.sends[0];
    if (m.sends.length >= REESTABLISH_MAX_PER_HOUR && oldest !== undefined) {
      until = Math.max(until, oldest + HOUR_MS);
    }
    return until;
  }

  /** Lifting events of the member in the hour before `nowMs` (the admin page alarm, F14). */
  liftsInLastHour(stationId: string, nowMs: number): number {
    return (this.#members.get(stationId)?.lifts ?? []).filter((t) => nowMs - t < HOUR_MS).length;
  }
}
