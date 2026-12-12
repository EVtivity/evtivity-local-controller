// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/** An OCPP idToken as the station sent it. */
export interface IdToken {
  idToken: string;
  type: string;
}

export type OfflineAuthorizationStatus = 'Accepted' | 'Invalid' | 'Unknown';

/**
 * Authorization cache and local list (LC02, C12 to C14). While offline an idToken is
 * accepted only from the CSMS-pushed local list or a still valid cached Accepted reply,
 * and an unknown one only when `OfflineTxForUnknownIdEnabled` is true (invariant I7).
 */
export interface LocalAuthorizer {
  authorizeOffline(token: IdToken, nowMs: number): Promise<OfflineAuthorizationStatus>;
  /** Caches an Accepted CSMS reply when `AuthorizationCache` is on. */
  cacheAccepted(token: IdToken, expiresAtMs: number | null): Promise<void>;
}

export const MODULE = 'auth';
export const TASK = '4.4';

/** Stub until plan task 4.4: every operation throws NotImplementedError. */
export function createLocalAuthorizer(): LocalAuthorizer {
  return {
    authorizeOffline: notImplementedAsync(MODULE, TASK, 'authorizeOffline'),
    cacheAccepted: notImplementedAsync(MODULE, TASK, 'cacheAccepted'),
  };
}
