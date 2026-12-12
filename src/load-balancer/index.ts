// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { notImplemented, notImplementedAsync } from '../lib/not-implemented.js';

/**
 * The zone cycle (plan 7.3, 10): builds the zone tree from the configuration, runs the
 * shared `@evtivity/load-rules` (invariant I2, no LC-only variant), records every limit
 * before sending it (I3) and sends lowered limits before raised ones (R8).
 */
export interface LoadBalancer {
  /** Runs one allocation cycle. */
  runCycle(nowMs: number): Promise<void>;
  /**
   * The lower of the last CSMS budget the LC accepted and the zone root's continuous
   * capacity, in kW (invariant I1). The only reader of the budget record.
   */
  zoneBudgetKw(): number;
}

export const MODULE = 'load-balancer';
export const TASK = '5.2';

/** Stub until plan task 5.2: every operation throws NotImplementedError. */
export function createLoadBalancer(): LoadBalancer {
  return {
    runCycle: notImplementedAsync(MODULE, TASK, 'runCycle'),
    zoneBudgetKw: notImplemented(MODULE, TASK, 'zoneBudgetKw'),
  };
}
