// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { StoreQuota, THIN_RETRY_MS } from './store-quota.js';

const MB = 1048576;

let size: number;
let now: number;
/** What the next thinning batches answer; then nothing is left. */
let batches: { dropped: number; end: boolean; freed: number }[];
let thinned: number;
let reports: [string, string][];
let droppedCalls: number;

function quota(): StoreQuota {
  return new StoreQuota({
    store: {
      sizeBytes: () => Promise.resolve(size),
      thinQueue: () => {
        thinned++;
        const batch = batches.shift() ?? { dropped: 0, end: true, freed: 0 };
        size -= batch.freed;
        return Promise.resolve({ dropped: batch.dropped, end: batch.end });
      },
    },
    quotaBytes: () => 100 * MB,
    now: () => now,
    report: (type, info) => reports.push([type, info]),
    dropped: () => {
      droppedCalls++;
    },
    logger: memoryLogger().logger,
  });
}

beforeEach(() => {
  size = 0;
  now = 1_000_000;
  batches = [];
  thinned = 0;
  reports = [];
  droppedCalls = 0;
});

describe('store quota (LC.140, safety spec G4)', () => {
  it('warns once at 80 percent and drops nothing below the quota', async () => {
    const q = quota();
    size = 99 * MB;
    await q.check();
    await q.check();
    expect(reports).toEqual([['StoreQuotaHigh', 'store 99 MB of 100 MB']]);
    expect(thinned).toBe(0);
    expect(q.status()).toBe('99 MB of 100 MB');
  });

  it('LC.140 thins at the quota until the store is below 95 percent, with one report per run', async () => {
    const q = quota();
    size = 100 * MB;
    batches = [
      { dropped: 150, end: false, freed: 3 * MB },
      { dropped: 100, end: false, freed: 3 * MB },
      { dropped: 9, end: false, freed: 3 * MB },
    ];
    await q.check();
    expect(thinned).toBe(2);
    expect(reports.slice(1)).toEqual([
      ['TransactionEventDropped', 'store at its quota: 250 Updated events dropped'],
    ]);
    expect(droppedCalls).toBe(1);
    expect(q.status()).toBe('94 MB of 100 MB, 250 Updated events dropped since the start');
  });

  it('stops after a whole pass that dropped nothing, and looks again only after THIN_RETRY_MS', async () => {
    const q = quota();
    size = 120 * MB;
    batches = [
      // The run starts in the middle: the end of this pass proves nothing about the rows before.
      { dropped: 0, end: true, freed: 0 },
      { dropped: 5, end: true, freed: 0 },
    ];
    await q.check();
    expect(thinned).toBe(3);
    await q.check();
    now += THIN_RETRY_MS - 1;
    await q.check();
    expect(thinned).toBe(3);
    now += 1;
    await q.check();
    expect(thinned).toBeGreaterThan(3);
  });

  it('runs once at a time', async () => {
    const q = quota();
    size = 100 * MB;
    batches = [{ dropped: 1, end: false, freed: 50 * MB }];
    await Promise.all([q.check(), q.check()]);
    expect(thinned).toBe(1);
  });
});
