// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ambiguousJson } from './json-strict.js';

describe('ambiguous JSON (review M3)', () => {
  it('finds a repeated key at any depth, also behind an escape', () => {
    expect(ambiguousJson('[2,"a","SetChargingProfile",{"evseId":0,"evseId":1}]')).toBe(true);
    expect(ambiguousJson('{"a":{"b":[{"id":1,"\\u0069d":2}]}}')).toBe(true);
  });

  it('passes plain JSON, the same key in sibling objects, and keys inside string values', () => {
    expect(ambiguousJson('[2,"a","X",{"a":{"id":1},"b":{"id":2},"s":"\\"id\\":3,\\"id\\""}]')).toBe(
      false,
    );
    expect(ambiguousJson('[{"id":1},{"id":1}]')).toBe(false);
    expect(ambiguousJson('{"k":[1,{"k":2}],"j":"{\\"k\\":1}"}')).toBe(false);
  });

  it('review L1: a key repeated in one object is ambiguous as JSON compares names (escapes undone, letter case kept), at any depth', () => {
    expect(ambiguousJson('{"chargingProfile":{},"chargingProfile":{}}')).toBe(true);
    expect(ambiguousJson('[2,"a","X",{"x":{"id":1,"\\u0069d":2}}]')).toBe(true);
    // Names in another letter case are other names in JSON (RFC 8259); the schema refuses a name
    // it does not know.
    expect(ambiguousJson('{"chargingProfile":{},"ChargingProfile":{}}')).toBe(false);
    expect(ambiguousJson('{"a":{"id":1},"A":{"id":1}}')).toBe(false);
  });

  it('leaves number forms in decimal fields to the re-serialization', () => {
    for (const n of ['1e1', '16.0', '0.25', '-3'])
      expect(ambiguousJson(`{"limit":${n}}`)).toBe(false);
    // Numbers inside strings are text.
    expect(ambiguousJson('{"s":"1e9 007"}')).toBe(false);
  });

  it('review L1: a key outside ASCII is left to the schema check (no schema names one)', () => {
    expect(ambiguousJson('{"\u017ftackLevel":1}')).toBe(false);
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

  it('refuses a number that overflows to Infinity (review Info)', () => {
    expect(ambiguousJson('{"limit":1e400}')).toBe(true);
    expect(ambiguousJson('{"limit":-1e400}')).toBe(true);
  });

  it('review L1: an integer field in another letter case keeps the number-form rule', () => {
    expect(ambiguousJson('[2,"a","X",{"x":{"StackLevel":1.0}}]')).toBe(true);
  });
});
