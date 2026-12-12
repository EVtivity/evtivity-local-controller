// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { isLcMessageId, newLcMessageId } from './ids.js';

describe('newLcMessageId', () => {
  it('is lc- followed by a UUID v4', () => {
    const id = newLcMessageId();
    expect(id).toMatch(/^lc-[0-9a-f-]{36}$/);
    expect(isLcMessageId(id)).toBe(true);
  });

  it('never repeats', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newLcMessageId()));
    expect(ids.size).toBe(1000);
  });

  it('does not take a bare CSMS UUID or another prefix for an LC id', () => {
    const uuid = newLcMessageId().slice(3);
    expect(isLcMessageId(uuid)).toBe(false);
    expect(isLcMessageId(`cs-${uuid}`)).toBe(false);
    expect(isLcMessageId('lc-00000000-0000-1000-8000-000000000000')).toBe(false);
  });
});
