// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/** One durable queued message of a 2.x member (plan 10.2, `offline_queue`). */
export interface QueuedMessage {
  stationId: string;
  seq: number;
  action: 'TransactionEvent' | 'NotifyEvent';
  /** The station's payload, byte-identical (invariant I6). */
  payload: string;
  enqueuedAtMs: number;
}

/**
 * Durable per-station FIFO of TransactionEvents and NotifyEvents while the CSMS is
 * unreachable (LC.120 to LC.123, LC.140), drained in `seq` order with E13 retries
 * (LC.200 to LC.230).
 */
export interface OfflineQueue {
  /** Stores the message durably and resolves with its `seq` only after the commit. */
  enqueue(message: Omit<QueuedMessage, 'seq'>): Promise<number>;
  /** The oldest undelivered message of a station. */
  peek(stationId: string): Promise<QueuedMessage | undefined>;
  /** Deletes a delivered message once the CSMS answered it. */
  ack(stationId: string, seq: number): Promise<void>;
}

export const MODULE = 'offline-queue';
export const TASK = '4.2';

/** Stub until plan task 4.2: every operation throws NotImplementedError. */
export function createOfflineQueue(): OfflineQueue {
  return {
    enqueue: notImplementedAsync(MODULE, TASK, 'enqueue'),
    peek: notImplementedAsync(MODULE, TASK, 'peek'),
    ack: notImplementedAsync(MODULE, TASK, 'ack'),
  };
}
