// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplemented, notImplementedAsync } from '../lib/not-implemented.js';

/** Per member connection state, moved only by `connectionTransition` (plan 10.2). */
export type ConnectionState = 'pending_csms' | 'bridged' | 'local_only' | 'closed';

/**
 * Per station pair (plan 7.3, 7.4): forwards calls and replies (LC.030, LC.040), intercepts
 * the actions the LC handles, tracks the ids of LC-initiated calls, and relays everything
 * unchanged in Proxy mode (LC03).
 */
export interface Bridge {
  /** A frame received from a station. */
  onStationFrame(stationId: string, frame: string): Promise<void>;
  /** A frame received from the CSMS on a station's socket. */
  onCsmsFrame(stationId: string, frame: string): Promise<void>;
  /** The current connection state of a member. */
  state(stationId: string): ConnectionState;
}

export const MODULE = 'bridge';
export const TASK = '2.4';

/** Stub until plan task 2.4: every operation throws NotImplementedError. */
export function createBridge(): Bridge {
  return {
    onStationFrame: notImplementedAsync(MODULE, TASK, 'onStationFrame'),
    onCsmsFrame: notImplementedAsync(MODULE, TASK, 'onCsmsFrame'),
    state: notImplemented(MODULE, TASK, 'state'),
  };
}
