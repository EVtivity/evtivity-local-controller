// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The drain against the real store: a reply to a delivery acknowledges that message only, also
// when the message was dropped at the quota meanwhile.

import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { LocalAuthorizer } from '../auth/index.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { OfflineQueue, type QueueStore } from '../offline-queue/index.js';
import { StoreCore } from '../store/core.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import { MemoryAuthStore, MemoryStatusStore } from '../testing/offline.js';
import { createBridgeSession } from './session.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: Buffer | string): void {
    this.sent.push(data.toString());
  }
  receive(text: string): void {
    this.emit('message', Buffer.from(text), false);
  }
}

let dir: string;
let core: StoreCore;
const scheduler = new ManualScheduler(0);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-seq-'));
  core = StoreCore.open({ path: join(dir, 'lc.db'), key: randomBytes(32), scheduler });
});

afterEach(() => {
  core.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A store write with its commit. */
async function commit<T>(write: T | Promise<T>): Promise<T> {
  core.flush();
  return write;
}

const queueStore = (): QueueStore => ({
  enqueue: (...a) => commit(core.enqueue(...a)),
  peekQueue: (...a) => commit(core.peekQueue(...a)),
  markAttempt: (...a) => commit(core.markAttempt(...a)),
  holdQueued: (...a) => commit(core.holdQueued(...a)),
  heldSummary: () => commit(core.heldSummary()),
  queuedSummary: () => commit(core.queuedSummary()),
  queuedCount: (...a) => commit(core.queuedCount(...a)),
  releaseHeld: (...a) => commit(core.releaseHeld(...a)),
  releaseFormer: (...a) => commit(core.releaseFormer(...a)),
  deleteQueued: (...a) => commit(core.deleteQueued(...a)),
});

const event = (eventType: string, seqNo: number): string =>
  JSON.stringify({
    eventType,
    timestamp: '2026-12-15T11:00:00Z',
    triggerReason: 'MeterValuePeriodic',
    seqNo,
    transactionInfo: { transactionId: 'T1' },
  });

it('G4 the reply to an event thinned while it was delivered never acknowledges the Ended event stored after it', async () => {
  const station = new FakeSocket();
  const csms = new FakeSocket();
  const session = createBridgeSession(
    { stationId: 'CS01', protocol: 'ocpp2.1', station: station as unknown as WebSocket, early: [] },
    {
      functions: () => [],
      store: { putAuthCache: () => Promise.resolve() },
      scheduler,
      logger: memoryLogger().logger,
      messageTimeoutS: () => 30,
      offline: {
        queue: new OfflineQueue(queueStore()),
        statuses: new MemoryStatusStore(),
        auth: new LocalAuthorizer(new MemoryAuthStore(), {
          listActive: () => false,
          cacheActive: () => false,
          unknownAllowed: () => false,
          cacheLifetimeS: () => 0,
          localNow: () => 0,
        }),
        clock: { now: () => scheduler.now(), iso: () => '2026-12-15T12:00:00Z' },
        heartbeatIntervalS: () => 300,
        offlineThresholdS: () => 60,
        localBootResponse: () => 'Accepted',
        messageAttempts: () => 3,
        messageAttemptIntervalS: () => 60,
        notStored: () => undefined,
        securityEvent: () => undefined,
        heldChanged: () => undefined,
      },
    },
  );
  const flush = async (): Promise<void> => {
    for (let i = 0; i < 10; i++) await settle();
  };
  const answer = async (): Promise<unknown> => {
    const [, id, , payload] = JSON.parse(csms.sent.shift() ?? '[]') as [2, string, string, unknown];
    csms.receive(JSON.stringify([3, id, {}]));
    await flush();
    return payload;
  };
  // A refused copy of the transaction, so the event after it is an intermediate one.
  const refused = await commit(core.enqueue('CS01', 'TransactionEvent', event('Updated', 1)));
  await commit(core.holdQueued('CS01', refused));
  await commit(core.enqueue('CS01', 'TransactionEvent', event('Updated', 2)));
  const drained = session.csmsBack(csms as unknown as WebSocket);
  await flush();
  expect(csms.sent).toHaveLength(1);
  // The delivery is under way: the event is thinned, and the station ends the transaction.
  expect(await commit(core.thinQueue())).toEqual({ dropped: 1, end: true });
  station.receive(`[2,"m1","TransactionEvent",${event('Ended', 3)}]`);
  await flush();
  expect(await answer()).toMatchObject({ seqNo: 2 });
  expect(csms.sent).toHaveLength(1);
  expect(await answer()).toMatchObject({ eventType: 'Ended', seqNo: 3 });
  expect(await drained).toBe('online');
});
