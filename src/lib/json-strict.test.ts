// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ambiguousJson } from './json-strict.js';

describe('ambiguous JSON (review M3)', () => {
  it('finds a repeated key at any depth, also behind an escape, and a byte order mark', () => {
    expect(ambiguousJson('[2,"a","SetChargingProfile",{"evseId":0,"evseId":1}]')).toBe(true);
    expect(ambiguousJson('{"a":{"b":[{"id":1,"\\u0069d":2}]}}')).toBe(true);
    expect(ambiguousJson('﻿[2,"a","Reset",{}]')).toBe(true);
  });

  it('passes plain JSON, the same key in sibling objects, and keys inside string values', () => {
    expect(ambiguousJson('[2,"a","X",{"a":{"id":1},"b":{"id":2},"s":"\\"id\\":3,\\"id\\""}]')).toBe(
      false,
    );
    expect(ambiguousJson('[{"id":1},{"id":1}]')).toBe(false);
    expect(ambiguousJson('{"k":[1,{"k":2}],"j":"{\\"k\\":1}"}')).toBe(false);
  });
});
