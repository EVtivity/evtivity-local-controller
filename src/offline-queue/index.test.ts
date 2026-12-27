// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { MemoryQueueStore } from '../testing/offline.js';
import { OfflineQueue, droppableWhenFull } from './index.js';

describe('offline queue', () => {
  it('LC.121 keeps each station in its own seq order', async () => {
    const queue = new OfflineQueue(new MemoryQueueStore());
    await queue.enqueue('CS01', 'TransactionEvent', '{"seqNo":0}');
    await queue.enqueue('CS02', 'NotifyEvent', '{"seqNo":9}');
    await queue.enqueue('CS01', 'TransactionEvent', '{"seqNo":1}');
    expect((await queue.head('CS01'))?.payload).toBe('{"seqNo":0}');
    await queue.ack('CS01', 1);
    expect((await queue.head('CS01'))?.payload).toBe('{"seqNo":1}');
    expect((await queue.head('CS02'))?.payload).toBe('{"seqNo":9}');
    await queue.markAttempt('CS02', 1, 5000);
    expect(await queue.head('CS02')).toMatchObject({ attempts: 1, nextAttemptAt: 5000 });
  });
});

describe('LC.140 drop rule', () => {
  it('LC.140 allows dropping only Updated events without a limit trigger reason', () => {
    const updated = (triggerReason: string): Record<string, unknown> => ({
      eventType: 'Updated',
      triggerReason,
    });
    expect(droppableWhenFull('TransactionEvent', updated('MeterValuePeriodic'))).toBe(true);
    for (const reason of [
      'LimitSet',
      'CostLimitReached',
      'EnergyLimitReached',
      'TimeLimitReached',
      'SoCLimitReached',
    ]) {
      expect(droppableWhenFull('TransactionEvent', updated(reason))).toBe(false);
    }
    expect(
      droppableWhenFull('TransactionEvent', { eventType: 'Started', triggerReason: 'Authorized' }),
    ).toBe(false);
    expect(
      droppableWhenFull('TransactionEvent', {
        eventType: 'Ended',
        triggerReason: 'StopAuthorized',
      }),
    ).toBe(false);
    expect(droppableWhenFull('NotifyEvent', updated('Trigger'))).toBe(false);
  });
});
