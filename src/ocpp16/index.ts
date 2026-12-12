// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplemented, notImplementedAsync } from '../lib/not-implemented.js';

/**
 * OCPP 1.6 members (plan 7.8, D5): the cut-off procedure when the CSMS link is lost. Each
 * 1.6 station gets its cut-off limit, is closed only once that limit is accepted, and is
 * refused with 503 until the CSMS is back.
 */
export interface CutOffProcedure {
  /** Starts the procedure when the CSMS link is lost. */
  onCsmsLost(nowMs: number): Promise<void>;
  /** Ends it when the CSMS link is back. */
  onCsmsBack(nowMs: number): Promise<void>;
  /** True while reconnects of this 1.6 station are refused with 503. */
  refusesReconnect(stationId: string): boolean;
}

export const MODULE = 'ocpp16';
export const TASK = '4.7';

/** Stub until plan task 4.7: every operation throws NotImplementedError. */
export function createCutOffProcedure(): CutOffProcedure {
  return {
    onCsmsLost: notImplementedAsync(MODULE, TASK, 'onCsmsLost'),
    onCsmsBack: notImplementedAsync(MODULE, TASK, 'onCsmsBack'),
    refusesReconnect: notImplemented(MODULE, TASK, 'refusesReconnect'),
  };
}
