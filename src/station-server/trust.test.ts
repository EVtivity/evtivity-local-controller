// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import { CachedPasswordCheck } from './trust.js';

function setup(o: { hold?: boolean; maxConcurrent?: number } = {}) {
  const clock = new ManualClock(1_000);
  const calls: string[] = [];
  const holds: (() => void)[] = [];
  const check = new CachedPasswordCheck({
    clock,
    lifetimeMs: () => 60_000,
    addressKey: (a) => a,
    ...(o.maxConcurrent === undefined ? {} : { maxConcurrent: o.maxConcurrent }),
    verify: (id, password) => {
      calls.push(id);
      const result = password === 'real' ? clock.now() : null;
      if (o.hold !== true) return Promise.resolve(result);
      return new Promise((resolve) => {
        holds.push(() => {
          resolve(result);
        });
      });
    },
  });
  return { clock, calls, holds, check };
}

describe('the cached password check (H2, LCD-28)', () => {
  it('runs the KDF once, then answers from the in-memory HMAC without it', async () => {
    const { calls, check } = setup();
    expect(await check.matches('10.0.0.1', 'CS01', 'real')).toBe(true);
    expect(await check.matches('10.0.0.1', 'CS01', 'real')).toBe(true);
    expect(await check.matches('10.0.0.2', 'CS01', 'guess')).toBe(false);
    expect(calls).toEqual(['CS01']);
  });

  it('remembers a password the CSMS accepted, and forgets it after a refusal', async () => {
    const { calls, check } = setup();
    check.remember('CS01', 'real');
    expect(await check.matches('10.0.0.1', 'CS01', 'real')).toBe(true);
    expect(calls).toEqual([]);
    check.forget('CS01');
    expect(await check.matches('10.0.0.1', 'CS01', 'guess')).toBe(false);
    expect(calls).toEqual(['CS01']);
  });

  it('never keeps an entry longer than the cache lifetime', async () => {
    const { clock, calls, check } = setup();
    check.remember('CS01', 'real');
    clock.advance(60_000);
    await check.matches('10.0.0.1', 'CS01', 'real');
    expect(calls).toEqual(['CS01']);
  });

  it('caps concurrent KDF runs in all (2) and per address (1)', async () => {
    const { calls, holds, check } = setup({ hold: true });
    const sameAddress = [
      check.matches('10.0.0.1', 'CS01', 'guess'),
      check.matches('10.0.0.1', 'CS02', 'guess'),
    ];
    const others = [
      check.matches('10.0.0.2', 'CS03', 'guess'),
      check.matches('10.0.0.3', 'CS04', 'guess'),
    ];
    expect(calls).toEqual(['CS01', 'CS03']);
    expect(check.skipped).toBe(2);
    for (const release of holds) release();
    expect(await Promise.all([...sameAddress, ...others])).toEqual([false, false, false, false]);
    // The caps free up once the runs end.
    holds.length = 0;
    const next = check.matches('10.0.0.1', 'CS05', 'guess');
    expect(calls).toEqual(['CS01', 'CS03', 'CS05']);
    for (const release of holds) release();
    expect(await next).toBe(false);
  });
});
