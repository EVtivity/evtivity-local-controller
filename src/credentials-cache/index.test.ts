// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createCredentialsCache } from './index.js';

describe('credentials-cache stub', () => {
  it('names plan task 2.5', () => {
    expect(MODULE).toBe('credentials-cache');
    expect(TASK).toBe('2.5');
  });

  it('fails loud on every operation until task 2.5', async () => {
    const stub = createCredentialsCache();
    const calls: [string, () => unknown][] = [
      ['remember', () => stub.remember('CS01', 'secret', 0)],
      ['verify', () => stub.verify('CS01', 'secret', 0)],
      ['forget', () => stub.forget('CS01')],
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
    const stub = createCredentialsCache();
    const result = stub.remember('CS01', 'secret', 0);
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
