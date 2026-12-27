// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';
import type { OwnLink } from './boot.js';

/** Security events held while the own connection is down, at most (the oldest go first). */
export const SECURITY_EVENTS_MAX = 100;

/**
 * Security events of the LC on its own connection (plan 11: LC.140 drops, store failures, E13
 * holds). They usually happen while the CSMS is away, so each is held in memory and sent once
 * the own boot is Accepted again, oldest first; a send that fails keeps it for the next flush.
 */
export class SecurityEvents {
  readonly #link: OwnLink;
  readonly #logger: Logger;
  readonly #now: () => string;
  readonly #held: { type: string; timestamp: string; techInfo: string }[] = [];
  #flushing = false;

  constructor(link: OwnLink, logger: Logger, now: () => string) {
    this.#link = link;
    this.#logger = logger;
    this.#now = now;
  }

  report(type: string, techInfo: string): void {
    this.#logger.warn({ type, techInfo }, 'security event');
    this.#held.push({
      type: type.slice(0, 50),
      timestamp: this.#now(),
      techInfo: techInfo.slice(0, 255),
    });
    if (this.#held.length > SECURITY_EVENTS_MAX) this.#held.shift();
  }

  held(): number {
    return this.#held.length;
  }

  /** Sends the held events in order; called after an Accepted own boot or reconnect. */
  async flush(): Promise<void> {
    if (this.#flushing) return;
    this.#flushing = true;
    try {
      while (this.#held.length > 0) {
        const event = this.#held[0];
        if (event === undefined) break;
        try {
          await this.#link.call('SecurityEventNotification', event);
        } catch (err) {
          this.#logger.debug({ err }, 'security event not sent; kept');
          return;
        }
        this.#held.shift();
      }
    } finally {
      this.#flushing = false;
    }
  }
}
