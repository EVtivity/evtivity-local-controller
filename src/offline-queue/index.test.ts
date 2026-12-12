// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createOfflineQueue } from './index.js';

describe('offline-queue stub', () => {
  it('names plan task 4.2', () => {
    expect(MODULE).toBe('offline-queue');
    expect(TASK).toBe('4.2');
  });

  it('fails loud on every operation until task 4.2', async () => {
    const stub = createOfflineQueue();
    const calls: [string, () => unknown][] = [
      [
        'enqueue',
        () =>
          stub.enqueue({
            stationId: 'CS01',
            action: 'TransactionEvent',
            payload: '{}',
            enqueuedAtMs: 0,
          }),
      ],
      ['peek', () => stub.peek('CS01')],
      ['ack', () => stub.ack('CS01', 1)],
    ];
    expect(Object.keys(stub).sort()).toEqual(calls.map(([operation]) => operation).sort());
    for (const [operation, call] of calls) {
      const outcome = Promise.resolve().then(call);
      await expect(outcome).rejects.toBeInstanceOf(NotImplementedError);
      await expect(outcome).rejects.toMatchObject({ module: MODULE, task: TASK });
      await expect(outcome).rejects.toThrow(`${MODULE}.${operation} is not implemented yet`);
    }
  });

  it('rejects instead of throwing synchronously for async operations', () => {
    const stub = createOfflineQueue();
    const result = stub.enqueue({
      stationId: 'CS01',
      action: 'TransactionEvent',
      payload: '{}',
      enqueuedAtMs: 0,
    });
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
