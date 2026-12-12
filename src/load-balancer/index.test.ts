// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createLoadBalancer } from './index.js';

describe('load-balancer stub', () => {
  it('names plan task 5.2', () => {
    expect(MODULE).toBe('load-balancer');
    expect(TASK).toBe('5.2');
  });

  it('fails loud on every operation until task 5.2', async () => {
    const stub = createLoadBalancer();
    const calls: [string, () => unknown][] = [
      ['runCycle', () => stub.runCycle(0)],
      ['zoneBudgetKw', () => stub.zoneBudgetKw()],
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
    const stub = createLoadBalancer();
    const result = stub.runCycle(0);
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
