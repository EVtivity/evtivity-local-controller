// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import {
  CUT_OFF_RECHECK_MS,
  CutOffProcedure,
  NO_LOCAL_LIMITS,
  type CutOffLimitState,
} from './index.js';

function procedure(
  states: CutOffLimitState[] | 'throw',
  linkUp = false,
): {
  cutOff: CutOffProcedure;
  scheduler: ManualScheduler;
} {
  const scheduler = new ManualScheduler();
  const cutOff = new CutOffProcedure({
    limits: {
      putInForce: () =>
        states === 'throw'
          ? Promise.reject(new Error('store down'))
          : Promise.resolve(states.shift() ?? 'pending'),
    },
    linkUp: () => linkUp,
    scheduler,
    logger: memoryLogger().logger,
  });
  return { cutOff, scheduler };
}

describe('1.6 cut-off procedure (plan 7.8)', () => {
  it('closes at once when the LC enforces no limit of its own', async () => {
    const scheduler = new ManualScheduler();
    const cutOff = new CutOffProcedure({
      limits: NO_LOCAL_LIMITS,
      linkUp: () => false,
      scheduler,
      logger: memoryLogger().logger,
    });
    let closed = 0;
    cutOff.memberLost('CS16', () => closed++);
    await settle();
    expect(closed).toBe(1);
    expect(cutOff.refusesReconnect('CS16')).toBe(true);
    expect(cutOff.memberBack('CS16')).toBe(true);
    expect(cutOff.refusesReconnect('CS16')).toBe(false);
  });

  it('keeps checking a pending limit every cycle and closes only once it is in force', async () => {
    const { cutOff, scheduler } = procedure(['pending', 'pending', 'in_force']);
    let closed = 0;
    cutOff.memberLost('CS16', () => closed++);
    await settle();
    scheduler.advance(CUT_OFF_RECHECK_MS);
    await settle();
    expect(closed).toBe(0);
    expect(cutOff.refusesReconnect('CS16')).toBe(false);
    scheduler.advance(CUT_OFF_RECHECK_MS);
    await settle();
    expect(closed).toBe(1);
  });

  it('treats a failed limit send as not in force (fail closed toward I1)', async () => {
    const { cutOff } = procedure('throw');
    let closed = 0;
    cutOff.memberLost('CS16', () => closed++);
    await settle();
    expect(closed).toBe(0);
  });

  it('stops when the CSMS returns before the limit is in force', async () => {
    const { cutOff, scheduler } = procedure(['pending', 'in_force']);
    let closed = 0;
    cutOff.memberLost('CS16', () => closed++);
    await settle();
    expect(cutOff.memberBack('CS16')).toBe(false);
    scheduler.advance(CUT_OFF_RECHECK_MS);
    await settle();
    expect(closed).toBe(0);
  });

  it('refuses no reconnect while the CSMS link is up', async () => {
    const { cutOff } = procedure(['not_needed'], true);
    cutOff.memberLost('CS16', () => undefined);
    await settle();
    expect(cutOff.refusesReconnect('CS16')).toBe(false);
  });
});

describe('cut-off reserve release (plan 7.8, F12)', () => {
  it('ends the reserve when the station is back or leaves before its limit holds, not when closed', async () => {
    const scheduler = new ManualScheduler();
    const released: string[] = [];
    let state: CutOffLimitState = 'pending';
    const cutOff = new CutOffProcedure({
      limits: { putInForce: () => Promise.resolve(state), release: (id) => released.push(id) },
      linkUp: () => false,
      scheduler,
      logger: memoryLogger().logger,
    });
    let closed = 0;
    cutOff.memberLost('A', () => {
      closed++;
      cutOff.forget('A');
    });
    await settle();
    state = 'in_force';
    scheduler.advance(CUT_OFF_RECHECK_MS);
    await settle();
    expect(closed).toBe(1);
    // Closed by the procedure: the reserve stays while the station is away.
    expect(released).toEqual([]);
    expect(cutOff.memberBack('A')).toBe(true);
    expect(released).toEqual(['A']);
    state = 'pending';
    cutOff.memberLost('B', () => undefined);
    await settle();
    cutOff.forget('B');
    expect(released).toEqual(['A', 'B']);
  });
});
