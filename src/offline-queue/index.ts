// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { QueuedMessage } from '../store/core.js';

export type { QueuedMessage } from '../store/core.js';

/** The store operations the offline queue uses (the FULL connection, plan 7.9). */
export interface QueueStore {
  enqueue(stationId: string, action: string, payload: string): Promise<number>;
  peekQueue(stationId: string, limit: number): Promise<QueuedMessage[]>;
  markAttempt(stationId: string, seq: number, nextAttemptAt: number): Promise<void>;
  deleteQueued(stationId: string, seq: number): Promise<boolean>;
}

/** The actions a 2.x member's messages are queued under while the CSMS is away (LC.121, LC.122). */
export type QueuedAction = 'TransactionEvent' | 'NotifyEvent';

/**
 * Durable per-station FIFO of TransactionEvents and NotifyEvents while the CSMS is unreachable
 * (LC.121, LC.122), drained in `seq` order (LC.200). Every operation resolves only after its
 * commit on the FULL connection, so a station is answered only for a message that survives a
 * power loss (invariant I6).
 */
export class OfflineQueue {
  readonly #store: QueueStore;

  constructor(store: QueueStore) {
    this.#store = store;
  }

  /** Stores the payload text as received; resolves with its `seq` after the commit. */
  enqueue(stationId: string, action: QueuedAction, payload: string): Promise<number> {
    return this.#store.enqueue(stationId, action, payload);
  }

  /** The oldest undelivered message of a station. */
  async head(stationId: string): Promise<QueuedMessage | undefined> {
    return (await this.#store.peekQueue(stationId, 1))[0];
  }

  /** Counts a failed delivery and when the next attempt is due (E13, kept across restarts). */
  markAttempt(stationId: string, seq: number, nextAttemptAt: number): Promise<void> {
    return this.#store.markAttempt(stationId, seq, nextAttemptAt);
  }

  /** Removes a message the CSMS answered, or one E13 or LC.230 says to drop. */
  async ack(stationId: string, seq: number): Promise<void> {
    await this.#store.deleteQueued(stationId, seq);
  }
}

/** Trigger reasons of an Updated TransactionEvent that LC.140 never allows to drop. */
export const KEPT_TRIGGER_REASONS: readonly string[] = [
  'LimitSet',
  'CostLimitReached',
  'EnergyLimitReached',
  'TimeLimitReached',
  'SoCLimitReached',
];

/**
 * True for a message LC.140 lets the LC drop when its store is full: a TransactionEvent of type
 * Updated whose trigger reason is none of the limit reasons (as E12.FR.04 for stations). Started
 * and Ended events, and every other message, are always kept (the billing data, I6).
 */
export function droppableWhenFull(action: string, payload: Record<string, unknown>): boolean {
  if (action !== 'TransactionEvent' || payload['eventType'] !== 'Updated') return false;
  const reason = payload['triggerReason'];
  return typeof reason === 'string' && !KEPT_TRIGGER_REASONS.includes(reason);
}

export const MODULE = 'offline-queue';
