// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Logger } from '../lib/logger.js';
import type { OfflineQueue } from './index.js';

/** DataTransfer message id of the LC's snapshot of held TransactionEvents (LCD-49). */
export const HELD_MESSAGES_ID = 'HeldMessages';
/** DataTransfer message id of the CSMS's request to send the held TransactionEvents again. */
export const RETRY_HELD_MESSAGES_ID = 'RetryHeldMessages';

export interface HeldMessagesOptions {
  queue: Pick<OfflineQueue, 'held' | 'releaseHeld' | 'releaseFormer' | 'queued' | 'queuedCount'>;
  /** The LC's own connection. */
  link: {
    call(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>>;
  };
  /** The vendor id of the LC's DataTransfers (`com.evtivity.lc`). */
  vendorId: string;
  /** True once the own boot is Accepted: the snapshot goes only then (else after the boot). */
  canSend: () => boolean;
  /** Starts the drain of a member whose held rows were released (when its socket is open). */
  resumeDrain: (stationId: string) => void;
  logger: Logger;
}

/**
 * Reads the body of a `RetryHeldMessages` DataTransfer: `{ schemaVersion: 1, stationId?:
 * string }`. Null when it does not have that shape; `stationId` null means every member.
 */
export function parseRetryHeld(data: unknown): { stationId: string | null } | null {
  let value = data;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const { schemaVersion, stationId } = value as { schemaVersion?: unknown; stationId?: unknown };
  if (schemaVersion !== 1) return null;
  if (stationId === undefined) return { stationId: null };
  if (typeof stationId !== 'string' || stationId === '') return null;
  return { stationId };
}

/**
 * The CSMS channel of held TransactionEvents (E13, LCD-49). The LC sends the
 * full snapshot (`HeldMessages`, sorted by station id, an empty list when nothing is held) when
 * the set changes and after every Accepted own boot. The snapshot also lists the members with
 * undelivered TransactionEvents (`queued`, L3), sent again when a member enters or leaves it. Fail-open: a send that fails is retried at
 * the next change or boot. Sends run one at a time; a change during a send sends again after it,
 * so the CSMS always ends with the latest snapshot.
 */
export class HeldMessages {
  readonly #o: HeldMessagesOptions;
  #sending = false;
  /** Bumped by every report; a send loops until no report came during it. */
  #reports = 0;
  /** Members listed in the last `queued` list read (L3): a change of this set sends again. */
  readonly #queued = new Set<string>();

  constructor(options: HeldMessagesOptions) {
    this.#o = options;
  }

  /** Sends the current snapshot (a change, or an Accepted own boot). */
  report(): void {
    if (!this.#o.canSend()) return; // The Accepted own boot sends it.
    this.#reports++;
    if (this.#sending) return;
    this.#sending = true;
    void this.#send();
  }

  /**
   * A TransactionEvent of the station was queued or delivered (L3): the snapshot goes again when
   * the station starts or stops having undelivered TransactionEvents, not for every row.
   */
  queueChanged(stationId: string): void {
    void this.#o.queue.queuedCount(stationId).then(
      (count) => {
        if (count > 0 === this.#queued.has(stationId)) return;
        if (count > 0) this.#queued.add(stationId);
        else this.#queued.delete(stationId);
        this.report();
      },
      (err: unknown) => {
        this.#o.logger.warn({ err, stationId }, 'queued count not read; sent at the next change');
      },
    );
  }

  async #send(): Promise<void> {
    try {
      for (;;) {
        const reports = this.#reports;
        const held = await this.#o.queue.held();
        const queued = await this.#o.queue.queued();
        this.#queued.clear();
        for (const q of queued) this.#queued.add(q.stationId);
        await this.#o.link.call('DataTransfer', {
          vendorId: this.#o.vendorId,
          messageId: HELD_MESSAGES_ID,
          data: {
            schemaVersion: 1,
            held: held.map((h) => ({
              stationId: h.stationId,
              count: h.count,
              oldestAt: new Date(h.oldestAt).toISOString(),
            })),
            // L3: members with undelivered TransactionEvents (held ones included), so the CSMS
            // can warn before it removes a member whose records would be stranded.
            queued: queued.map((q) => ({ stationId: q.stationId, count: q.count })),
          },
        });
        if (reports === this.#reports) break;
      }
    } catch (err) {
      // fail-open: the snapshot goes again at the next change or Accepted own boot.
      this.#o.logger.warn({ err }, 'HeldMessages not sent; sent again at the next change or boot');
    } finally {
      this.#sending = false;
    }
  }

  /**
   * `RetryHeldMessages`: releases the held rows (of one member, or all), starts the drain of
   * each member they belong to, and sends the new snapshot. Rejected when the body is invalid.
   */
  async retry(
    data: unknown,
  ): Promise<{ status: 'Accepted' | 'Rejected'; data?: { released: number } }> {
    const request = parseRetryHeld(data);
    if (request === null) return { status: 'Rejected' };
    const released = this.#deliver(await this.#o.queue.releaseHeld(request.stationId));
    return { status: 'Accepted', data: { released } };
  }

  /** The operator, on the page of the controller, sends the messages of one CSMS before to this one. */
  async sendFormer(owner: string): Promise<number> {
    return this.#deliver(await this.#o.queue.releaseFormer(owner));
  }

  #deliver(released: { stationId: string; count: number }[]): number {
    let total = 0;
    for (const { stationId, count } of released) {
      total += count;
      this.#o.resumeDrain(stationId);
    }
    this.#o.logger.info({ released: total }, 'held TransactionEvents released');
    this.report();
    return total;
  }
}
