// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createCsmsLink } from './index.js';

describe('csms-link stub', () => {
  it('names plan task 2.3', () => {
    expect(MODULE).toBe('csms-link');
    expect(TASK).toBe('2.3');
  });

  it('fails loud on every operation until task 2.3', async () => {
    const stub = createCsmsLink();
    const calls: [string, () => unknown][] = [
      ['connect', () => stub.connect('CS01', 'ocpp2.1')],
      ['close', () => stub.close('CS01', 1001, 'test')],
      ['send', () => stub.send('CS01', '[2,"1","Heartbeat",{}]')],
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
    const stub = createCsmsLink();
    const result = stub.connect('CS01', 'ocpp2.1');
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
