// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createOwnHandlers } from './index.js';

describe('own-handlers stub', () => {
  it('names plan task 2.2', () => {
    expect(MODULE).toBe('own-handlers');
    expect(TASK).toBe('2.2');
  });

  it('fails loud on every operation until task 2.2', async () => {
    const stub = createOwnHandlers();
    const calls: [string, () => unknown][] = [
      ['handle', () => stub.handle('Reset', { type: 'Immediate' })],
      ['boot', () => stub.boot()],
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
    const stub = createOwnHandlers();
    const result = stub.handle('Reset', { type: 'Immediate' });
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
