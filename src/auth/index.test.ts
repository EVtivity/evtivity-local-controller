// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createLocalAuthorizer } from './index.js';

describe('auth stub', () => {
  it('names plan task 4.4', () => {
    expect(MODULE).toBe('auth');
    expect(TASK).toBe('4.4');
  });

  it('fails loud on every operation until task 4.4', async () => {
    const stub = createLocalAuthorizer();
    const calls: [string, () => unknown][] = [
      ['authorizeOffline', () => stub.authorizeOffline({ idToken: 'TOKEN', type: 'ISO14443' }, 0)],
      ['cacheAccepted', () => stub.cacheAccepted({ idToken: 'TOKEN', type: 'ISO14443' }, null)],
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
    const stub = createLocalAuthorizer();
    const result = stub.authorizeOffline({ idToken: 'TOKEN', type: 'ISO14443' }, 0);
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
