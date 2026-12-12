// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplementedAsync } from '../lib/not-implemented.js';

/**
 * Salted hashes of member passwords the CSMS accepted (LC.053 to LC.055, LC.094,
 * `CredentialsCacheLifeTime`). A plaintext is never persisted (invariant I8).
 */
export interface CredentialsCache {
  /** Stores a salted hash after the CSMS accepted the password; never before. */
  remember(stationId: string, password: string, acceptedAtMs: number): Promise<void>;
  /** True when the password matches a cached hash still inside its lifetime. */
  verify(stationId: string, password: string, nowMs: number): Promise<boolean>;
  /** Drops a member's cached credentials (CSMS rejection, LC.094). */
  forget(stationId: string): Promise<void>;
}

export const MODULE = 'credentials-cache';
export const TASK = '2.5';

/** Stub until plan task 2.5: every operation throws NotImplementedError. */
export function createCredentialsCache(): CredentialsCache {
  return {
    remember: notImplementedAsync(MODULE, TASK, 'remember'),
    verify: notImplementedAsync(MODULE, TASK, 'verify'),
    forget: notImplementedAsync(MODULE, TASK, 'forget'),
  };
}
