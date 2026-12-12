// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/**
 * SQLite store (plan 7.9, 10.2): schema and migrations by `user_version`, WAL mode, a
 * NORMAL connection for readings and status and a FULL connection with group commit for
 * limit records, the offline queue and the credentials cache, run in a worker thread,
 * encrypted at rest (D9).
 */
export interface StoreOptions {
  /** Path of the SQLite file on the persistent volume. */
  path: string;
}

export interface Store {
  open(): Promise<void>;
  close(): Promise<void>;
  /** The schema version the open store carries (`PRAGMA user_version`). */
  schemaVersion(): Promise<number>;
}

export const MODULE = 'store';
export const TASK = '2.1';

/** Stub until plan task 2.1: every operation throws NotImplementedError. */
export function createStore(_options: StoreOptions): Store {
  return {
    open: notImplementedAsync(MODULE, TASK, 'open'),
    close: notImplementedAsync(MODULE, TASK, 'close'),
    schemaVersion: notImplementedAsync(MODULE, TASK, 'schemaVersion'),
  };
}
