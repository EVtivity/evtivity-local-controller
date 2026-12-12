// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createBridge } from './index.js';

describe('bridge stub', () => {
  it('names plan task 2.4', () => {
    expect(MODULE).toBe('bridge');
    expect(TASK).toBe('2.4');
  });

  it('fails loud on every operation until task 2.4', async () => {
    const stub = createBridge();
    const calls: [string, () => unknown][] = [
      ['onStationFrame', () => stub.onStationFrame('CS01', '[2,"1","Heartbeat",{}]')],
      ['onCsmsFrame', () => stub.onCsmsFrame('CS01', '[3,"1",{}]')],
      ['state', () => stub.state('CS01')],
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
    const stub = createBridge();
    const result = stub.onStationFrame('CS01', '[2,"1","Heartbeat",{}]');
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
