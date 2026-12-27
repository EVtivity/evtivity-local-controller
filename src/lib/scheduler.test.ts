// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it, vi } from 'vitest';
import { MAX_TIMER_MS, ManualScheduler, systemScheduler } from './scheduler.js';

describe('ManualScheduler', () => {
  it('runs due timers in time order and only when advanced', () => {
    const s = new ManualScheduler(100);
    const ran: string[] = [];
    s.after(50, () => ran.push('b'));
    s.after(10, () => ran.push('a'));
    s.after(50, () => ran.push('c'));
    s.advance(9);
    expect(ran).toEqual([]);
    s.advance(41);
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(s.now()).toBe(150);
  });

  it('runs timers added by a timer when they fall due inside the same advance', () => {
    const s = new ManualScheduler();
    const ran: number[] = [];
    s.after(10, () => {
      ran.push(s.now());
      s.after(10, () => ran.push(s.now()));
    });
    s.advance(25);
    expect(ran).toEqual([10, 20]);
  });

  it('skips cancelled timers and refuses to move backwards', () => {
    const s = new ManualScheduler();
    let ran = false;
    s.after(5, () => (ran = true)).cancel();
    s.advance(10);
    expect(ran).toBe(false);
    expect(s.pending()).toBe(0);
    expect(() => {
      s.advance(-1);
    }).toThrow(RangeError);
  });
});

describe('systemScheduler', () => {
  it('fires a real timer and can cancel one', async () => {
    let cancelled = false;
    systemScheduler.after(1, () => (cancelled = true)).cancel();
    await new Promise<void>((resolve) => systemScheduler.after(1, resolve));
    expect(cancelled).toBe(false);
  });
});

describe('systemScheduler delays (L2)', () => {
  it('clamps a delay Node would turn into 1 ms to the longest one it keeps', () => {
    const spy = vi.spyOn(globalThis, 'setTimeout');
    try {
      const timer = systemScheduler.after(10 ** 13, () => undefined);
      timer.cancel();
      const negative = systemScheduler.after(-5, () => undefined);
      negative.cancel();
      expect(spy.mock.calls.map((c) => c[1])).toEqual([MAX_TIMER_MS, 0]);
    } finally {
      spy.mockRestore();
    }
  });
});
