// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { DeviceModel } from '../device-model/index.js';
import { csmsOwner } from '../lib/csms-owner.js';
import { openStore, type Store } from '../store/index.js';
import { CONTEXT, memoryLogger } from '../testing/fakes.js';
import { CSMS_STATION_CAPS_KEY, CSMS_TX_PROFILES_KEY } from '../zone/csms-tx-profiles.js';
import { forgetLearned } from './csms-change.js';

const owner = (url: string, mode: 'evtivity' | 'universal' = 'universal', identity = 'LC01') =>
  csmsOwner({ mode, identity, url });
const OLD = 'wss://old.example.com/ocpp';
const NEW = 'wss://new.example.com/ocpp';

let dir: string;
let store: Store;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'lc-csms-change-'));
  store = await openStore({
    path: join(dir, 'lc.db'),
    key: randomBytes(32),
    fullWindowMs: 5,
    normalWindowMs: 5,
  });
});
afterEach(async () => {
  await store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** One start with this owner; `noted`: the owner by the note of a version before. */
async function start(of: string, noted: string | null = null): Promise<void> {
  const model = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, store);
  await forgetLearned(store, model, of, noted, memoryLogger().logger);
}
/** What a CSMS leaves that the controller learns again. */
async function fill(): Promise<void> {
  await store.putAuthCache({ idToken: 'CARD', idTokenInfo: '{}', expiresAt: null });
  await store.writeLocalList('Full', 3, [{ idToken: 'LISTED', idTokenInfo: '{}' }]);
  await store.putCredential({ stationId: 'CS01', hash: 'hash', attemptId: 1, acceptedAt: 1 });
  await store.setConfig({ [CSMS_TX_PROFILES_KEY]: '[{"id":1}]', [CSMS_STATION_CAPS_KEY]: '{}' });
}
const state = async () => [
  (await store.getAuthCache('CARD')) !== null,
  (await store.getLocalListEntry('LISTED')) !== null,
  (await store.getCredential('CS01')) !== null,
  (await store.getConfig(CSMS_TX_PROFILES_KEY)) === '[{"id":1}]',
  (await store.getConfig(CSMS_STATION_CAPS_KEY)) === '{}',
];
const KEPT = [true, true, true, true, true];
const FORGOTTEN = [false, false, false, false, false];

it('keeps what it learned under the same owner, however the address is written', async () => {
  await fill();
  // The first start of this version, and the first one at all.
  await start(owner(OLD), owner(OLD));
  for (const same of ['wss://OLD.example.com:443/ocpp', `${OLD}/`, OLD]) await start(owner(same));
  expect(await state()).toEqual(KEPT);
});

it.each([
  ['another address', owner(NEW)],
  ['another mode', owner(OLD, 'evtivity')],
  ['another identity', owner(OLD, 'universal', 'LC02')],
])('forgets it for %s, once', async (_name, next) => {
  await start(owner(OLD));
  await fill();
  await start(next);
  expect(await state()).toEqual(FORGOTTEN);
  await fill();
  await start(next);
  expect(await state()).toEqual(KEPT);
});

it('forgets it when a version before noted another CSMS, and not without a note', async () => {
  await fill();
  await start(owner(NEW), null);
  expect(await state()).toEqual(KEPT);
  await store.setConfig({ 'lc:learnedFrom': owner(OLD) });
  await start(owner(NEW), owner(NEW));
  expect(await state()).toEqual(FORGOTTEN);
});

it('repeats the cleanup after a stop in the middle', async () => {
  await start(owner(OLD));
  await fill();
  const { writeLocalList } = store;
  store.writeLocalList = () => Promise.reject(new Error('power cut'));
  await expect(start(owner(NEW))).rejects.toThrow('power cut');
  store.writeLocalList = writeLocalList;
  await start(owner(NEW));
  expect(await state()).toEqual(FORGOTTEN);
});
