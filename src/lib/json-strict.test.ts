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

  it('treats keys that differ only in case or Unicode form as the same key, at any depth', () => {
    expect(ambiguousJson('{"chargingProfile":{},"ChargingProfile":{}}')).toBe(true);
    expect(ambiguousJson('[2,"a","X",{"x":{"Id":1,"ID":2}}]')).toBe(true);
    expect(ambiguousJson('{"a":{"id":1},"A":{"id":1}}')).toBe(true);
  });

  it('refuses numbers parsers may convert differently, and passes canonical ones', () => {
    for (const n of ['1e9', '1E9', '1e+9', '007', '-0', '-01', '1.5e1']) {
      expect(ambiguousJson(`{"limit":${n}}`)).toBe(true);
    }
    for (const n of ['0', '7', '-3', '16.5', '16.0', '1000000000', '0.25']) {
      expect(ambiguousJson(`{"limit":${n}}`)).toBe(false);
    }
    // Numbers inside strings are text.
    expect(ambiguousJson('{"s":"1e9 007"}')).toBe(false);
  });

  it('refuses any object key outside ASCII, such as U+017F or the Kelvin sign', () => {
    expect(ambiguousJson('{"\u017ftackLevel":1}')).toBe(true);
    expect(ambiguousJson('{"\u212aind":1}')).toBe(true);
    expect(ambiguousJson('{"caf\u00e9":1}')).toBe(true);
    // Text values may hold any character.
    expect(ambiguousJson('{"name":"caf\u00e9 \u212a"}')).toBe(false);
  });

  it('refuses any fraction or exponent in an integer field, keeps fractions in decimal fields', () => {
    for (const field of [
      'id',
      'chargingProfileId',
      'stackLevel',
      'evseId',
      'connectorId',
      'transactionId',
    ]) {
      for (const n of ['100.9999999999999999', '100.0', '1e2']) {
        expect(ambiguousJson(`[2,"a","X",{"x":{"${field}":${n}}}]`)).toBe(true);
      }
      expect(ambiguousJson(`[2,"a","X",{"x":{"${field}":100}}]`)).toBe(false);
    }
    // An array of ids counts as the id field.
    expect(ambiguousJson('{"chargingProfileId":[1,2.0]}')).toBe(true);
    expect(ambiguousJson('{"chargingProfileId":[1,2]}')).toBe(false);
    expect(ambiguousJson('{"chargingSchedulePeriod":[{"startPeriod":0,"limit":16.0}]}')).toBe(
      false,
    );
    expect(ambiguousJson('{"limit":16.0,"id":7}')).toBe(false);
  });
});
