// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Clock } from './clock.js';

/**
 * The LC's time as the CSMS sees it (plan 10.3 "Clock drift"): the local clock plus the offset
 * learned from the `currentTime` of BootNotification and Heartbeat replies on the LC's own
 * connection. Queued station messages keep their own timestamps; this clock only stamps what the
 * LC itself sends and answers.
 */
export class CsmsClock implements Clock {
  readonly #local: Clock;
  #offsetMs = 0;

  constructor(local: Clock) {
    this.#local = local;
  }

  now(): number {
    return this.#local.now() + this.#offsetMs;
  }

  iso(): string {
    return new Date(this.now()).toISOString();
  }

  offsetMs(): number {
    return this.#offsetMs;
  }

  /** Takes the CSMS time from a reply; ignores a value that is not a date. */
  sync(currentTime: unknown): void {
    if (typeof currentTime !== 'string') return;
    const ms = Date.parse(currentTime);
    if (Number.isNaN(ms)) return;
    this.#offsetMs = ms - this.#local.now();
  }
}
