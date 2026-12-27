// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';
import type { Scheduler, TimerHandle } from '../lib/scheduler.js';

/** How often a scheduled OnIdle reset checks the members again (plan safety spec 10.7). */
export const IDLE_CHECK_MS = 5_000;

export interface IdleResetOptions {
  /** The members that charge now (U2, `chargingMembers`). */
  charging(): Promise<string[]>;
  /** Restarts the LC (the container runtime starts it again). */
  reset(type: string): void;
  scheduler: Scheduler;
  logger: Logger;
}

/**
 * Reset on the LC's own connection (B11, B12) under U2: `Immediate` and `ImmediateAndResume` are
 * the operator's force and restart at once; `OnIdle` restarts at once when no member charges, else
 * answers `Scheduled` and restarts after the last session ends. A members' state that cannot be
 * read counts as charging (fail closed).
 */
export class IdleReset {
  readonly #o: IdleResetOptions;
  #waiting: TimerHandle | undefined;
  #scheduled = false;
  #closed = false;
  /** Bumped by every change of the schedule, so a check that awaited sees a newer decision. */
  #generation = 0;

  constructor(o: IdleResetOptions) {
    this.#o = o;
  }

  async onReset(type: string): Promise<'Accepted' | 'Scheduled'> {
    if (type !== 'OnIdle') {
      this.#cancel();
      this.#fire(type, 0);
      return 'Accepted';
    }
    const charging = await this.#chargingSafe();
    if (charging.length === 0) {
      this.#cancel();
      this.#fire(type, 0);
      return 'Accepted';
    }
    this.#o.logger.info({ charging }, 'reset OnIdle scheduled; members charge');
    this.#scheduled = true;
    this.#wait();
    return 'Scheduled';
  }

  /** A member session ended: a scheduled reset checks again now. */
  poke(): void {
    if (this.#scheduled) this.#wait(0);
  }

  close(): void {
    this.#closed = true;
    this.#cancel();
  }

  #isWaiting(generation: number): boolean {
    return this.#scheduled && !this.#closed && generation === this.#generation;
  }

  #cancel(): void {
    this.#generation++;
    this.#scheduled = false;
    this.#waiting?.cancel();
    this.#waiting = undefined;
  }

  #wait(ms = IDLE_CHECK_MS): void {
    if (this.#closed) return;
    this.#waiting?.cancel();
    this.#waiting = this.#o.scheduler.after(ms, () => {
      void this.#check();
    });
  }

  async #check(): Promise<void> {
    const generation = this.#generation;
    if (!this.#isWaiting(generation)) return;
    const charging = await this.#chargingSafe();
    if (!this.#isWaiting(generation)) return;
    if (charging.length > 0) {
      this.#wait();
      return;
    }
    this.#scheduled = false;
    this.#fire('OnIdle', 0);
  }

  async #chargingSafe(): Promise<string[]> {
    try {
      return await this.#o.charging();
    } catch (err) {
      this.#o.logger.warn({ err }, 'members not read; counted as charging');
      return ['unknown'];
    }
  }

  #fire(type: string, ms: number): void {
    if (this.#closed) return;
    // After the reply went out (the handler answers first).
    this.#o.scheduler.after(ms, () => {
      if (!this.#closed) this.#o.reset(type);
    });
  }
}
