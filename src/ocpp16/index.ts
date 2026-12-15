// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';

/** Where a 1.6 station's cut-off limit stands (plan 7.8 steps 1 to 3). */
export type CutOffLimitState = 'in_force' | 'not_needed' | 'pending';

/**
 * Puts a 1.6 station's cut-off limit in force: the zone cycle computes it with the rules'
 * `withCutOffReserve`, records it before the send and sends it with the R7 backoff (plan 7.8, F12,
 * F39). 'pending' while the station has not accepted it; 'not_needed' when the LC enforces no
 * limit of its own.
 */
export interface CutOffLimits {
  putInForce(stationId: string): Promise<CutOffLimitState>;
  /** The station is back with the CSMS, or left before its limit held: its reserve ends. */
  release?(stationId: string): void;
}

/**
 * The cut-off limits of a controller that runs no power sharing: without `LocalLoadBalancing`
 * (not offered until the zone cycle of plan Phase 5, LCD-39) the LC sets no member limit, so the
 * station's own limits stay in force and it is closed at once ([P4] 6.3, LCD-47).
 */
export const NO_LOCAL_LIMITS: CutOffLimits = {
  putInForce: () => Promise.resolve('not_needed'),
};

/** How often a 1.6 station's pending cut-off limit is checked again: the cycle period. */
export const CUT_OFF_RECHECK_MS = 10_000;

export interface CutOffOptions {
  limits: CutOffLimits;
  /** True while the LC's own CSMS connection is open (the CSMS link, plan 12). */
  linkUp: () => boolean;
  scheduler: Scheduler;
  logger: Logger;
}

/**
 * The OCPP 1.6 cut-off procedure (plan 7.8, D5): a 1.6 member whose CSMS socket is gone cannot be
 * answered for its transaction messages (the CSMS assigns `transactionId`), so once its own limit
 * is in force the LC closes its socket and refuses its reconnects with 503 while the CSMS link is
 * down; the station then queues, authorizes and keeps its profiles itself ([16] 3.5, 3.7,
 * 3.13.6). It is never closed while its cut-off limit is not in force (10.3). When it connects
 * again with the CSMS back, the LC asks it for its status (`TriggerMessage(StatusNotification)`).
 */
export class CutOffProcedure {
  readonly #o: CutOffOptions;
  /** Stations waiting for their cut-off limit before they are closed. */
  readonly #waiting = new Map<string, { timer: TimerHandle | undefined }>();
  /** Stations closed by the procedure and not yet back. */
  readonly #cut = new Set<string>();

  constructor(options: CutOffOptions) {
    this.#o = options;
  }

  /** The station's CSMS socket is gone: put its limit in force, then `close` it. */
  memberLost(stationId: string, close: () => void): void {
    this.#cancel(stationId);
    const entry: { timer: TimerHandle | undefined } = { timer: undefined };
    this.#waiting.set(stationId, entry);
    const step = async (): Promise<void> => {
      entry.timer = undefined;
      let state: CutOffLimitState;
      try {
        state = await this.#o.limits.putInForce(stationId);
      } catch (err) {
        this.#o.logger.error({ err, stationId }, 'cut-off limit not sent; checked again');
        state = 'pending';
      }
      if (this.#waiting.get(stationId) !== entry) return;
      if (state === 'pending') {
        entry.timer = this.#o.scheduler.after(CUT_OFF_RECHECK_MS, () => void step());
        return;
      }
      this.#waiting.delete(stationId);
      this.#cut.add(stationId);
      this.#o.logger.info({ stationId }, '1.6 station closed until the CSMS is back (cut-off)');
      close();
    };
    void step();
  }

  /** True while a cut-off station's reconnect is refused with 503 (7.8 step 3). */
  refusesReconnect(stationId: string): boolean {
    return this.#cut.has(stationId) && !this.#o.linkUp();
  }

  /**
   * The station is relayed again. True when the procedure had closed it, so the LC asks it for
   * its status (the 1.6 counterpart of LC.150).
   */
  memberBack(stationId: string): boolean {
    this.#cancel(stationId);
    this.#o.limits.release?.(stationId);
    return this.#cut.delete(stationId);
  }

  /** The station left (its socket closed) before its limit was in force. */
  forget(stationId: string): void {
    if (this.#waiting.has(stationId)) this.#o.limits.release?.(stationId);
    this.#cancel(stationId);
  }

  stop(): void {
    for (const id of [...this.#waiting.keys()]) this.#cancel(id);
  }

  #cancel(stationId: string): void {
    this.#waiting.get(stationId)?.timer?.cancel();
    this.#waiting.delete(stationId);
  }
}

export const MODULE = 'ocpp16';
