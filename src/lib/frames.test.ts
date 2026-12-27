// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { MAX_FRAME_DEPTH, parseFrame } from './frames.js';

/** A reply whose payload nests `levels` objects; the integer-like key makes stringify recurse. */
const nested = (levels: number): string =>
  `[3,"m1",{"status":"Accepted","customData":{"vendorId":"x","1":2,"a":${'['.repeat(levels)}${']'.repeat(levels)}}}]`;

describe('parseFrame', () => {
  it('reads an OCPP message', () => {
    expect(parseFrame('[2,"m1","Heartbeat",{}]')).toEqual([2, 'm1', 'Heartbeat', {}]);
    expect(parseFrame(nested(MAX_FRAME_DEPTH - 3))).not.toBeNull();
  });

  it('refuses a frame nested so deep that sending it on would end the process', () => {
    expect(parseFrame(nested(MAX_FRAME_DEPTH))).toBeNull();
    const deep = nested(100_000);
    expect(() => JSON.stringify(JSON.parse(deep))).toThrow(RangeError);
    expect(parseFrame(deep)).toBeNull();
  });

  it('does not count brackets inside strings', () => {
    const text = `${'['.repeat(200)}\\"${'{'.repeat(200)}`;
    expect(parseFrame(JSON.stringify([2, 'm1', 'DataTransfer', { data: text }]))).not.toBeNull();
  });
});
