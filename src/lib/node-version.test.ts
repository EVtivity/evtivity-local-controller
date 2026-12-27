// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { satisfiesNodeRange } from './node-version.js';

describe('satisfiesNodeRange (^26.15.0)', () => {
  it.each(['v26.15.0', '26.15.1', 'v26.16.0', 'v26.20.3'])('accepts %s', (version) => {
    expect(satisfiesNodeRange(version)).toBe(true);
  });

  it.each(['v26.14.9', 'v26.0.0', 'v24.21.0', 'v27.0.0', 'v260.15.0', 'latest', ''])(
    'refuses %s',
    (version) => {
      expect(satisfiesNodeRange(version)).toBe(false);
    },
  );

  it('accepts the Node running the tests (CI and dev run Node 26)', () => {
    expect(satisfiesNodeRange(process.version)).toBe(true);
  });
});
