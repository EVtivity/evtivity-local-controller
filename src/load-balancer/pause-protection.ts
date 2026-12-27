// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { ZoneAllocation } from '@evtivity/load-rules/load-management-allocate';
import type { AppliedAllocation } from '@evtivity/load-rules/load-limit-records';
import type { ZoneSession } from '../zone/state.js';

/**
 * Whom a pause protects (the design plan, U15, and LCD-76). The rules hold a pause for 15 minutes,
 * so that a car that charged is not switched on and off. This file keeps the cars from it that
 * never had a share: it leaves them out of the question while a budget that knows them may be on
 * its way, and marks their pause as one that does not hold.
 */

/** The longest a new session waits for a CSMS budget that knows it (LCD-76, owner 2026-12-16). */
const SESSION_BUDGET_WAIT_MS = 30_000;

/**
 * Whether the controller saw the session start less than SESSION_BUDGET_WAIT_MS ago with the CSMS
 * link up, and it had no share yet (U15). A budget that came after the start may have been sent
 * before the CSMS knew the session, so it decides no new pause while such a session is counted.
 */
function startedJustNow(session: ZoneSession, linkUp: boolean, nowMs: number): boolean {
  const seen = session.startSeenAtMs;
  return (
    linkUp &&
    session.hadShare !== true &&
    seen !== undefined &&
    nowMs - seen < SESSION_BUDGET_WAIT_MS
  );
}

/**
 * Whether a session still waits for its budget (LCD-76): the controller saw it start, the stored
 * budget was received no later than that (without a stored budget the root capacity bounds, I12,
 * and nothing waits), fewer than SESSION_BUDGET_WAIT_MS
 * passed, and the CSMS link is up (offline no budget can come, so the offline rules decide at
 * once). A waiting session stays out of the cycle's input: the rules allocate it nothing and
 * decide no pause for it, so its EVSE keeps the station limit it holds.
 */
function awaitsBudget(
  session: ZoneSession,
  budgetReceivedAtMs: number | null,
  linkUp: boolean,
  nowMs: number,
): boolean {
  if (!startedJustNow(session, linkUp, nowMs)) return false;
  return budgetReceivedAtMs != null && budgetReceivedAtMs <= (session.startSeenAtMs ?? 0);
}

/** How long after a restart a record waits for its session to be seen again. */
const RECORD_KEPT_MS = 24 * 60 * 60_000;

/** A running session of a member of the zone; `id` is its name in the rules and the records. */
export interface MemberSessionIn {
  id: string;
  stationId: string;
  stationDbId: string;
  session: ZoneSession;
}

export interface PauseQuestion<T extends { allocation: Pick<ZoneAllocation, 'pauses'> }> {
  previous: readonly AppliedAllocation[];
  sessions: readonly MemberSessionIn[];
  /** When the budget in force came; null without one. */
  budgetAtMs: number | null;
  linkUp: boolean;
  nowMs: number;
  /** Asks the rules with these records, without the sessions left out. */
  ask: (previous: AppliedAllocation[], leftOut: ReadonlySet<string>) => Promise<T>;
}

export interface PauseAnswer<T> {
  result: T;
  /** What the record of a member keeps about its sessions. */
  recordsOf: (stationDbId: string) => Pick<AppliedAllocation, 'pauses' | 'waiting'>;
  /** The sessions that have a share, once the listed members were sent more than 0. */
  served: (sentAbove0: ReadonlySet<string>) => MemberSessionIn[];
}

export class PauseProtection {
  /**
   * The sessions the records stored before this process started name, until the controller sees
   * each again, with the time from which it waits; null until the first cycle read them.
   */
  #unseen: Map<string, number> | null = null;

  async decide<T extends { allocation: Pick<ZoneAllocation, 'pauses'> }>(
    q: PauseQuestion<T>,
  ): Promise<PauseAnswer<T>> {
    const { previous, sessions, nowMs } = q;
    const pausesBefore = previous.flatMap((e) => e.pauses ?? []);
    const waitingBefore = previous.flatMap((e) => e.waiting ?? []);
    this.#unseen ??= new Map([
      ...waitingBefore.map((id) => [id, nowMs] as const),
      ...pausesBefore.flatMap((p) => p.rootSessionIds.map((id) => [id, p.pausedAtMs] as const)),
      ...pausesBefore.map((p) => [p.sessionId, p.pausedAtMs] as const),
    ]);
    const unseen = this.#unseen;
    for (const { id } of sessions) unseen.delete(id);
    for (const [id, atMs] of unseen) if (nowMs - atMs >= RECORD_KEPT_MS) unseen.delete(id);

    // A pause ends when a session it names ended (R3). One not seen again since the start did not
    // end, so the rules do not hear of it; the stored record keeps it.
    const rootsOf = new Map(pausesBefore.map((p) => [p.sessionId, p.rootSessionIds]));
    const asked = previous.map((e) =>
      e.pauses == null
        ? e
        : {
            ...e,
            pauses: e.pauses.map((p) => ({
              ...p,
              rootSessionIds: p.rootSessionIds.filter((id) => !unseen.has(id)),
            })),
          },
    );
    // A session without a share since it started. One the controller did not see start is known by
    // its stored record.
    const recorded = new Set([
      ...waitingBefore,
      ...pausesBefore.filter((p) => p.held === false).map((p) => p.sessionId),
    ]);
    const noShare = new Set(
      sessions
        .filter(
          ({ id, session: s }) =>
            s.hadShare !== true && (s.startSeenAtMs !== undefined || recorded.has(id)),
        )
        .map(({ id }) => id),
    );
    const leftOut = new Set(
      sessions
        .filter(({ session }) => awaitsBudget(session, q.budgetAtMs, q.linkUp, nowMs))
        .map(({ id }) => id),
    );
    let result = await q.ask(asked, leftOut);
    // A budget that may be older than a just started session pauses nobody for it, neither that
    // car nor one that charges: the just started ones are left out, then the rules asked again.
    const startedNow = sessions.filter(
      ({ id, session }) => !leftOut.has(id) && startedJustNow(session, q.linkUp, nowMs),
    );
    const pausesAnew = [...(result.allocation.pauses?.values() ?? [])]
      .flat()
      .some((p) => !rootsOf.has(p.sessionId));
    if (pausesAnew && startedNow.length > 0) {
      for (const { id } of startedNow) leftOut.add(id);
      result = await q.ask(asked, leftOut);
    }

    const decided = result.allocation.pauses ?? new Map<string, never[]>();
    const byId = new Map(previous.map((e) => [e.stationDbId, e]));
    return {
      result,
      recordsOf: (stationDbId) => {
        const before = byId.get(stationDbId);
        const pauses = [
          ...(decided.get(stationDbId) ?? []).map((p) => ({
            ...p,
            rootSessionIds: rootsOf.get(p.sessionId) ?? p.rootSessionIds,
            ...(noShare.has(p.sessionId) ? { held: false } : {}),
          })),
          ...(before?.pauses ?? []).filter((p) => unseen.has(p.sessionId)),
        ];
        const waiting = [
          ...sessions
            .filter((s) => s.stationDbId === stationDbId && leftOut.has(s.id) && noShare.has(s.id))
            .map(({ id }) => id),
          ...(before?.waiting ?? []).filter((id) => unseen.has(id)),
        ];
        return {
          ...(pauses.length > 0 ? { pauses } : {}),
          ...(waiting.length > 0 ? { waiting } : {}),
        };
      },
      served: (sentAbove0) => {
        const paused = new Set([...decided.values()].flat().map((p) => p.sessionId));
        return sessions.filter(
          ({ id, stationDbId }) =>
            sentAbove0.has(stationDbId) && !leftOut.has(id) && !paused.has(id),
        );
      },
    };
  }
}
