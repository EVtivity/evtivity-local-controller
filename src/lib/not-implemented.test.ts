// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { NotImplementedError, notImplemented, notImplementedAsync } from './not-implemented.js';

describe('notImplemented', () => {
  it('throws a NotImplementedError naming the module, operation and task', () => {
    expect(notImplemented('store', '2.1', 'open')).toThrow(
      new NotImplementedError('store', '2.1', 'open'),
    );
    expect(notImplemented('store', '2.1', 'open')).toThrow(
      'store.open is not implemented yet (plan task 2.1)',
    );
  });

  it('the async variant rejects', async () => {
    await expect(notImplementedAsync('store', '2.1', 'open')()).rejects.toMatchObject({
      name: 'NotImplementedError',
      module: 'store',
      task: '2.1',
    });
  });
});
