// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Clock } from './clock.js';

/** A pending timer. */
export interface TimerHandle {
  cancel(): void;
}

/**
 * Timer source for every module. Correctness never calls `setTimeout` directly, so tests drive
 * time with a ManualScheduler (no fixed sleeps, plan 10.4).
 */
export interface Scheduler extends Clock {
  /** Runs `fn` once after `ms` milliseconds. */
  after(ms: number, fn: () => void): TimerHandle;
}

/** The longest delay Node keeps; a longer one becomes 1 ms (Node `setTimeout`). */
export const MAX_TIMER_MS = 2_147_483_647;

export const systemScheduler: Scheduler = {
  now: () => Date.now(),
  after(ms, fn) {
    // Clamped, so an oversized delay waits as long as Node allows instead of firing at once (L2).
    const timer = setTimeout(fn, Math.min(MAX_TIMER_MS, Math.max(0, ms)));
    timer.unref();
    return {
      cancel: () => {
        clearTimeout(timer);
      },
    };
  },
};

interface ManualTimer {
  at: number;
  order: number;
  fn: () => void;
  cancelled: boolean;
}

/** A scheduler whose time moves only when the test advances it; due timers run in time order. */
export class ManualScheduler implements Scheduler {
  #now: number;
  #order = 0;
  #timers: ManualTimer[] = [];

  constructor(startMs = 0) {
    this.#now = startMs;
  }

  now(): number {
    return this.#now;
  }

  after(ms: number, fn: () => void): TimerHandle {
    const timer: ManualTimer = {
      at: this.#now + Math.max(0, ms),
      order: this.#order++,
      fn,
      cancelled: false,
    };
    this.#timers.push(timer);
    return {
      cancel: () => {
        timer.cancelled = true;
      },
    };
  }

  /** Pending timers that have not run or been cancelled. */
  pending(): number {
    return this.#timers.filter((t) => !t.cancelled).length;
  }

  /** Moves time forward by `ms`, running every timer that falls due, including ones they add. */
  advance(ms: number): void {
    if (ms < 0) throw new RangeError('a clock never moves backwards');
    const target = this.#now + ms;
    for (;;) {
      const due = this.#timers
        .filter((t) => !t.cancelled && t.at <= target)
        .sort((a, b) => a.at - b.at || a.order - b.order)[0];
      if (due === undefined) break;
      due.cancelled = true;
      this.#now = Math.max(this.#now, due.at);
      due.fn();
    }
    this.#timers = this.#timers.filter((t) => !t.cancelled);
    this.#now = target;
  }
}
