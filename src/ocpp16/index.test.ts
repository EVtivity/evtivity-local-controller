// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createCutOffProcedure } from './index.js';

describe('ocpp16 stub', () => {
  it('names plan task 4.7', () => {
    expect(MODULE).toBe('ocpp16');
    expect(TASK).toBe('4.7');
  });

  it('fails loud on every operation until task 4.7', async () => {
    const stub = createCutOffProcedure();
    const calls: [string, () => unknown][] = [
      ['onCsmsLost', () => stub.onCsmsLost(0)],
      ['onCsmsBack', () => stub.onCsmsBack(0)],
      ['refusesReconnect', () => stub.refusesReconnect('CS01')],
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
    const stub = createCutOffProcedure();
    const result = stub.onCsmsLost(0);
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
