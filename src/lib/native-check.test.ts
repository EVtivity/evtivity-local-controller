// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { runNativeCheck } from './native-check.js';

describe('native module check (plan 7.10)', () => {
  it('the encrypted SQLite build and argon2id work on this Node', () => {
    const result = runNativeCheck();
    expect(result.node.startsWith('v26.')).toBe(true);
    expect(result.cipher).toBe('sqlcipher');
    expect(result.argon2id).toBe(true);
    expect(result.sqlite).toMatch(/^3\.\d+\.\d+$/);
  });
});
