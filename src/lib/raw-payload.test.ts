// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { callFrame, rawCallPayload } from './raw-payload.js';

describe('raw CALL payload (I6)', () => {
  it('returns the payload text exactly as the station wrote it', () => {
    const payload = '{"b": 1.50, "a":"\\u0041]", "n":{"x":[1, 2]}}';
    expect(rawCallPayload(`[2, "id\\"1" ,"TransactionEvent", ${payload} ]`)).toBe(payload);
    expect(rawCallPayload(`[2,"m","Heartbeat",{}]`)).toBe('{}');
  });

  it('refuses frames that are not a CALL of that shape', () => {
    expect(rawCallPayload('[3,"m",{}]')).toBeNull();
    expect(rawCallPayload('[2,"m","A",[]]')).toBeNull();
    expect(rawCallPayload('{"x":1}')).toBeNull();
    expect(rawCallPayload('[2,"m"')).toBeNull();
  });

  it('builds a frame around a payload text without changing it', () => {
    const payload = '{"value":1.50}';
    const frame = callFrame('lc-1', 'TransactionEvent', payload);
    expect(frame).toBe('[2,"lc-1","TransactionEvent",{"value":1.50}]');
    expect(rawCallPayload(frame)).toBe(payload);
  });
});
