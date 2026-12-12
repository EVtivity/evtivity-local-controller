// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createDeviceModel } from './index.js';

describe('device-model stub', () => {
  it('names plan task 2.2', () => {
    expect(MODULE).toBe('device-model');
    expect(TASK).toBe('2.2');
  });

  it('fails loud on every operation until task 2.2', async () => {
    const stub = createDeviceModel();
    const calls: [string, () => unknown][] = [
      ['get', () => stub.get('SecurityCtrlr', 'SecurityProfile')],
      ['set', () => stub.set('SecurityCtrlr', 'SecurityProfile', '3')],
    ];
    expect(Object.keys(stub).sort()).toEqual(calls.map(([operation]) => operation).sort());
    for (const [operation, call] of calls) {
      const outcome = Promise.resolve().then(call);
      await expect(outcome).rejects.toBeInstanceOf(NotImplementedError);
      await expect(outcome).rejects.toMatchObject({ module: MODULE, task: TASK });
      await expect(outcome).rejects.toThrow(`${MODULE}.${operation} is not implemented yet`);
    }
  });
});
