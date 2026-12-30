// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { StoreCore } from './core.js';

/** The StoreCore methods the main thread may call through the worker. */
export const STORE_METHODS = [
  'schemaVersion',
  'synchronousSettings',
  'journalModes',
  'flush',
  'pendingWrites',
  'getConfig',
  'getAllConfig',
  'setConfig',
  'readZoneRecords',
  'writeZoneRecords',
  'readBudgetRecord',
  'writeBudgetRecord',
  'getCredential',
  'putCredential',
  'deleteCredential',
  'maxCredentialAttempt',
  'deleteCredentialsAcceptedBefore',
  'enqueue',
  'peekQueue',
  'peekHeld',
  'adoptQueue',
  'markAttempt',
  'holdQueued',
  'ownQueue',
  'formerSummary',
  'releaseFormer',
  'heldSummary',
  'queuedSummary',
  'queuedCount',
  'releaseHeld',
  'deleteHeld',
  'thinQueue',
  'deleteQueued',
  'queueDepth',
  'putStatus',
  'listStatus',
  'markStatusSent',
  'sizeBytes',
  'putReading',
  'listReadings',
  'appendAllocationLog',
  'pruneAllocationLog',
  'allocationLogSize',
  'putAuthCache',
  'getAuthCache',
  'clearAuthCache',
  'writeLocalList',
  'getLocalListEntry',
  'setConnectionState',
  'connectionStates',
  'appendAudit',
  'listAudit',
] as const satisfies readonly (keyof StoreCore)[];

export type StoreMethod = (typeof STORE_METHODS)[number];

export interface WorkerRequest {
  id: number;
  method: StoreMethod | 'close';
  args: unknown[];
}

export type WorkerReply =
  | { type: 'ready' }
  | { type: 'failed'; error: { name: string; message: string } }
  | { type: 'result'; id: number; ok: true; value: unknown }
  | { type: 'result'; id: number; ok: false; error: { name: string; message: string } };
