// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { MAX_MESSAGE_ID_LENGTH, isLcMessageId, newLcMessageId } from './ids.js';

describe('newLcMessageId', () => {
  it('is lc- followed by a UUID v4 without hyphens', () => {
    const id = newLcMessageId();
    expect(id).toMatch(/^lc-[0-9a-f]{32}$/);
    expect(isLcMessageId(id)).toBe(true);
  });

  it('fits the OCPP-J message id limit of 36 characters (LCD-43)', () => {
    for (let i = 0; i < 100; i++) {
      expect(newLcMessageId().length).toBeLessThanOrEqual(MAX_MESSAGE_ID_LENGTH);
    }
  });

  it('never repeats', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => newLcMessageId()));
    expect(ids.size).toBe(1000);
  });

  it('does not take a bare CSMS UUID or another prefix for an LC id', () => {
    const uuid = newLcMessageId().slice(3);
    expect(isLcMessageId(uuid)).toBe(false);
    expect(isLcMessageId(`cs-${uuid}`)).toBe(false);
    expect(isLcMessageId('lc-00000000000010008000000000000000')).toBe(false);
    // The hyphenated form is 39 characters, over the OCPP-J limit: never an LC id.
    expect(isLcMessageId('lc-00000000-0000-4000-8000-000000000000')).toBe(false);
  });
});
