// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError } from '../lib/not-implemented.js';
import { MODULE, TASK, createStationServer } from './index.js';

describe('station-server stub', () => {
  it('names plan task 2.3', () => {
    expect(MODULE).toBe('station-server');
    expect(TASK).toBe('2.3');
  });

  it('fails loud on every operation until task 2.3', async () => {
    const stub = createStationServer({ host: '127.0.0.1', port: 8443 });
    const calls: [string, () => unknown][] = [
      ['start', () => stub.start()],
      ['stop', () => stub.stop()],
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
    const stub = createStationServer({ host: '127.0.0.1', port: 8443 });
    const result = stub.start();
    expect(result).toBeInstanceOf(Promise);
    return expect(result).rejects.toBeInstanceOf(NotImplementedError);
  });
});
