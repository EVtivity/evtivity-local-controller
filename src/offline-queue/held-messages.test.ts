// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger, settle } from '../testing/fakes.js';
import { MemoryQueueStore } from '../testing/offline.js';
import { HeldMessages, parseRetryHeld } from './held-messages.js';
import { OfflineQueue } from './index.js';

const T0 = Date.parse('2026-12-15T10:00:00.000Z');

let store: MemoryQueueStore;
let calls: { action: string; payload: Record<string, unknown> }[];
let accepted: boolean;
let failSend: boolean;
let resumed: string[];

function held(): HeldMessages {
  return new HeldMessages({
    queue: new OfflineQueue(store),
    link: {
      call: (action, payload) => {
        calls.push({ action, payload });
        return failSend
          ? Promise.reject(new Error('no link'))
          : Promise.resolve({ status: 'Accepted' });
      },
    },
    vendorId: 'com.evtivity.lc',
    canSend: () => accepted,
    resumeDrain: (id) => resumed.push(id),
    logger: memoryLogger().logger,
  });
}

async function flush(): Promise<void> {
  for (let i = 0; i < 6; i++) await settle();
}

async function holdRow(stationId: string, at: number): Promise<number> {
  store.now = at;
  const seq = await store.enqueue(stationId, 'TransactionEvent', '{}');
  await store.holdQueued(stationId, seq);
  return seq;
}

beforeEach(() => {
  store = new MemoryQueueStore();
  calls = [];
  accepted = true;
  failSend = false;
  resumed = [];
});

describe('HeldMessages snapshot (LCD-49)', () => {
  it('sends the full snapshot sorted by station id with the oldest queue time', async () => {
    await holdRow('CS02', T0 + 5000);
    await holdRow('CS01', T0 + 1000);
    await holdRow('CS02', T0);
    await store.enqueue('CS03', 'TransactionEvent', '{}'); // Not held: not listed.
    held().report();
    await flush();
    expect(calls).toEqual([
      {
        action: 'DataTransfer',
        payload: {
          vendorId: 'com.evtivity.lc',
          messageId: 'HeldMessages',
          data: {
            schemaVersion: 1,
            held: [
              { stationId: 'CS01', count: 1, oldestAt: '2026-12-15T10:00:01.000Z' },
              { stationId: 'CS02', count: 2, oldestAt: '2026-12-15T10:00:00.000Z' },
            ],
            queued: [
              { stationId: 'CS01', count: 1 },
              { stationId: 'CS02', count: 2 },
              { stationId: 'CS03', count: 1 },
            ],
          },
        },
      },
    ]);
  });

  it('sends an empty list after an Accepted boot, so the CSMS clears a stale list', async () => {
    held().report();
    await flush();
    expect(calls[0]?.payload['data']).toEqual({ schemaVersion: 1, held: [], queued: [] });
  });

  it('L3 sends again when a member starts or stops having undelivered TransactionEvents, not per row', async () => {
    const h = held();
    h.report();
    await flush();
    calls = [];
    const first = await store.enqueue('CS01', 'TransactionEvent', '{}');
    h.queueChanged('CS01');
    await flush();
    expect(calls.map((c) => (c.payload['data'] as { queued: unknown }).queued)).toEqual([
      [{ stationId: 'CS01', count: 1 }],
    ]);
    const second = await store.enqueue('CS01', 'TransactionEvent', '{}');
    h.queueChanged('CS01');
    await store.deleteQueued('CS01', first);
    h.queueChanged('CS01');
    await flush();
    expect(calls).toHaveLength(1);
    await store.deleteQueued('CS01', second);
    h.queueChanged('CS01');
    await flush();
    expect(calls.map((c) => (c.payload['data'] as { queued: unknown }).queued)).toEqual([
      [{ stationId: 'CS01', count: 1 }],
      [],
    ]);
  });

  it('waits for the Accepted own boot, and a failed send goes again at the next report', async () => {
    const h = held();
    accepted = false;
    h.report();
    await flush();
    expect(calls).toEqual([]);
    accepted = true;
    failSend = true;
    h.report();
    await flush();
    expect(calls).toHaveLength(1);
    failSend = false;
    h.report();
    await flush();
    expect(calls).toHaveLength(2);
  });

  it('a change during a send sends the latest snapshot once more after it', async () => {
    let answer: (() => void) | undefined;
    const h = new HeldMessages({
      queue: new OfflineQueue(store),
      link: {
        call: (action, payload) => {
          calls.push({ action, payload });
          return new Promise((resolve) => {
            answer = () => {
              resolve({ status: 'Accepted' });
            };
          });
        },
      },
      vendorId: 'com.evtivity.lc',
      canSend: () => true,
      resumeDrain: () => undefined,
      logger: memoryLogger().logger,
    });
    h.report();
    await flush();
    expect(calls).toHaveLength(1);
    await holdRow('CS01', T0);
    h.report();
    h.report();
    await flush();
    expect(calls).toHaveLength(1); // One send at a time.
    answer?.();
    await flush();
    answer?.();
    await flush();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.payload['data']).toEqual({
      schemaVersion: 1,
      held: [{ stationId: 'CS01', count: 1, oldestAt: '2026-12-15T10:00:00.000Z' }],
      queued: [{ stationId: 'CS01', count: 1 }],
    });
  });
});

describe('RetryHeldMessages (LCD-49)', () => {
  it('releases every held row, resumes each affected drain and sends the new snapshot', async () => {
    await holdRow('CS01', T0);
    await holdRow('CS02', T0);
    await holdRow('CS02', T0);
    expect(await held().retry({ schemaVersion: 1 })).toEqual({
      status: 'Accepted',
      data: { released: 3 },
    });
    expect(resumed).toEqual(['CS01', 'CS02']);
    expect(store.rows.every((r) => r.held === false && r.attempts === 0)).toBe(true);
    await flush();
    expect(calls.at(-1)?.payload['data']).toEqual({
      schemaVersion: 1,
      held: [],
      queued: [
        { stationId: 'CS01', count: 1 },
        { stationId: 'CS02', count: 2 },
      ],
    });
  });

  it('limits the release to one member with stationId', async () => {
    await holdRow('CS01', T0);
    await holdRow('CS02', T0);
    expect(await held().retry({ schemaVersion: 1, stationId: 'CS02' })).toEqual({
      status: 'Accepted',
      data: { released: 1 },
    });
    expect(resumed).toEqual(['CS02']);
    await flush();
    expect(calls.at(-1)?.payload['data']).toEqual({
      schemaVersion: 1,
      held: [{ stationId: 'CS01', count: 1, oldestAt: '2026-12-15T10:00:00.000Z' }],
      queued: [
        { stationId: 'CS01', count: 1 },
        { stationId: 'CS02', count: 1 },
      ],
    });
  });

  it('is Rejected for a missing or wrong schemaVersion or a bad stationId, and releases nothing', async () => {
    await holdRow('CS01', T0);
    for (const bad of [
      undefined,
      null,
      {},
      { schemaVersion: 2 },
      { schemaVersion: '1' },
      { schemaVersion: 1, stationId: 7 },
      { schemaVersion: 1, stationId: '' },
      [1],
      'not json',
    ]) {
      expect(await held().retry(bad)).toEqual({ status: 'Rejected' });
    }
    expect(resumed).toEqual([]);
    expect(store.rows[0]?.held).toBe(true);
  });

  it('reads a body sent as JSON text', () => {
    expect(parseRetryHeld('{"schemaVersion":1,"stationId":"CS01"}')).toEqual({
      stationId: 'CS01',
    });
  });
});
