// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// A full disk (SQLITE_FULL), made with SQLite's page limit on the store's own connections.

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from 'better-sqlite3-multiple-ciphers';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { StoreCore } from './core.js';

const opened = vi.hoisted(() => [] as unknown[]);

vi.mock('better-sqlite3-multiple-ciphers', async (importOriginal) => {
  const { default: Real } = await importOriginal<{ default: new (path: string) => Database }>();
  return {
    default: function (path: string) {
      const db = new Real(path);
      opened.push(db);
      return db;
    },
  };
});

let dir: string;
let core: StoreCore;

/** The disk takes no more pages (0: again as many as SQLite wants). */
function limitDisk(full: boolean): void {
  for (const db of opened as Database[]) {
    const pages = db.pragma('page_count', { simple: true }) as number;
    db.pragma(`max_page_count = ${String(full ? pages : 1_000_000)}`);
  }
}

async function commit<T>(write: Promise<T>): Promise<T> {
  core.flush();
  return write;
}

const event = (tx: string, seqNo: number, eventType: string): string =>
  JSON.stringify({
    eventType,
    triggerReason: 'MeterValuePeriodic',
    seqNo,
    transactionInfo: { transactionId: tx },
    customData: { vendorId: 'x'.repeat(1000) },
  });

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-full-'));
  core = StoreCore.open({
    path: join(dir, 'lc.db'),
    key: randomBytes(32),
    scheduler: new ManualScheduler(0),
  });
});

afterEach(() => {
  core.close();
  opened.length = 0;
  rmSync(dir, { recursive: true, force: true });
});

it('G5 and G6 one station that fills the disk: a limit is still written, and an event of another station is refused, never lost silently', async () => {
  await commit(core.writeZoneRecords(0, '[{"limit":11}]'));
  await commit(core.enqueue('NORMAL', 'TransactionEvent', event('N', 0, 'Started')));
  limitDisk(true);
  // The flood: a new transaction id in every event, so no rule drops any of them.
  let stored = 0;
  let refused: unknown;
  for (let i = 0; i < 100 && refused === undefined; i++) {
    await commit(
      core.enqueue('FLOOD', 'TransactionEvent', event(`F${String(i)}`, 0, 'Updated')),
    ).then(
      () => stored++,
      (err: unknown) => (refused = err),
    );
  }
  expect(refused).toMatchObject({ code: 'SQLITE_FULL' });
  // The limits are overwritten in place: they need no new page.
  expect(await commit(core.writeZoneRecords(1, '[{"limit":6}]'))).toBe(2);
  // The other station's event is refused too, so the controller closes that station and it keeps
  // the event itself. What was stored before stays.
  await expect(
    commit(core.enqueue('NORMAL', 'TransactionEvent', event('N', 1, 'Ended'))),
  ).rejects.toMatchObject({ code: 'SQLITE_FULL' });
  expect(core.peekQueue('NORMAL', 10)).toHaveLength(1);
  expect(core.peekQueue('FLOOD', 1000)).toHaveLength(stored);
  // Room again: the event goes in.
  limitDisk(false);
  expect(
    await commit(core.enqueue('NORMAL', 'TransactionEvent', event('N', 1, 'Ended'))),
  ).toBeGreaterThan(1);
});

it('G6 a limit write in the same commit as an event the disk has no room for goes through', async () => {
  await commit(core.writeZoneRecords(0, '[{"limit":11}]'));
  await commit(core.enqueue('A', 'TransactionEvent', '{}'));
  limitDisk(true);
  const before = core.enqueue('A', 'TransactionEvent', '{"small":1}');
  const flood = core.enqueue('FLOOD', 'TransactionEvent', 'x'.repeat(100_000));
  const limit = core.writeZoneRecords(1, '[{"limit":6}]');
  core.flush();
  await expect(flood).rejects.toMatchObject({ code: 'SQLITE_FULL' });
  await expect(before).resolves.toBeGreaterThan(1);
  expect(await limit).toBe(2);
  expect(core.readZoneRecords()).toMatchObject({ version: 2, value: '[{"limit":6}]' });
  expect(core.peekQueue('A', 10).map((m) => m.payload)).toEqual(['{}', '{"small":1}']);
});
