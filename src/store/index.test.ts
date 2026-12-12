// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createStore } from './index.js';

describe('store stub', () => {
  it('names plan task 2.1', () => {
    expect(MODULE).toBe('store');
    expect(TASK).toBe('2.1');
  });

  it('fails loud on every operation until task 2.1', async () => {
    const stub = createStore({ path: ':memory:' });
    const calls: [string, () => unknown][] = [
      ['open', () => stub.open()],
      ['close', () => stub.close()],
      ['schemaVersion', () => stub.schemaVersion()],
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
    const stub = createStore({ path: ':memory:' });
    const result = stub.open();
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
