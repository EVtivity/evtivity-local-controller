// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { HeldSummary, QueuedMessage } from '../store/core.js';

export type { HeldSummary, QueuedMessage } from '../store/core.js';

/** The store operations the offline queue uses (the FULL connection, plan 7.9). */
export interface QueueStore {
  enqueue(stationId: string, action: string, payload: string): Promise<number>;
  peekQueue(stationId: string, limit: number): Promise<QueuedMessage[]>;
  markAttempt(stationId: string, seq: number, nextAttemptAt: number): Promise<void>;
  holdQueued(stationId: string, seq: number): Promise<void>;
  heldSummary(): Promise<HeldSummary[]>;
  queuedSummary(): Promise<{ stationId: string; count: number }[]>;
  queuedCount(stationId: string): Promise<number>;
  releaseHeld(stationId: string | null): Promise<{ stationId: string; count: number }[]>;
  releaseFormer(owner: string): Promise<{ stationId: string; count: number }[]>;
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

  /** The oldest undelivered message of a station; held messages are skipped (LCD-49). */
  async head(stationId: string): Promise<QueuedMessage | undefined> {
    return (await this.#store.peekQueue(stationId, 1))[0];
  }

  /** Counts a failed delivery and when the next attempt is due (E13, kept across restarts). */
  markAttempt(stationId: string, seq: number, nextAttemptAt: number): Promise<void> {
    return this.#store.markAttempt(stationId, seq, nextAttemptAt);
  }

  /**
   * E13 (LCD-49): the CSMS refused the TransactionEvent MessageAttempts times. It is held: kept
   * across restarts, never dropped, skipped by the drain until the CSMS asks for a retry.
   */
  hold(stationId: string, seq: number): Promise<void> {
    return this.#store.holdQueued(stationId, seq);
  }

  /** The held messages per station, sorted by station id. */
  held(): Promise<HeldSummary[]> {
    return this.#store.heldSummary();
  }

  /** Members with undelivered TransactionEvents, held ones included, sorted by station id (L3). */
  queued(): Promise<{ stationId: string; count: number }[]> {
    return this.#store.queuedSummary();
  }

  /** The undelivered TransactionEvents of one station, held ones included (L3). */
  queuedCount(stationId: string): Promise<number> {
    return this.#store.queuedCount(stationId);
  }

  /** Releases the held messages of one station, or of all, for the next drain. */
  releaseHeld(stationId: string | null): Promise<{ stationId: string; count: number }[]> {
    return this.#store.releaseHeld(stationId);
  }

  /** The operator gives the messages of one CSMS before to the present one. */
  releaseFormer(owner: string): Promise<{ stationId: string; count: number }[]> {
    return this.#store.releaseFormer(owner);
  }

  /** Removes a message the CSMS answered, or one LC.230 says to drop. */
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
 * and Ended events, and every other message, are always kept (the billing data, I6). Only the
 * thinning run (`StoreCore.thinQueue`) asks.
 */
export function droppableWhenFull(action: string, payload: Record<string, unknown>): boolean {
  if (action !== 'TransactionEvent' || payload['eventType'] !== 'Updated') return false;
  const reason = payload['triggerReason'];
  return typeof reason === 'string' && !KEPT_TRIGGER_REASONS.includes(reason);
}

export * from './held-messages.js';
export * from './store-quota.js';

export const MODULE = 'offline-queue';
