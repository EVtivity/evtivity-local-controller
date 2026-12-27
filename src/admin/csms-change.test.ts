// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DeviceModel } from '../device-model/index.js';
import type { ControllerMode } from '../mode/index.js';
import { openStore, type Store } from '../store/index.js';
import { CONTEXT, memoryLogger } from '../testing/fakes.js';
import { CSMS_STATION_CAPS_KEY, CSMS_TX_PROFILES_KEY } from '../zone/csms-tx-profiles.js';
import {
  CSMS_CHANGED_KEY,
  CSMS_COMPARE,
  CSMS_IS_ANOTHER,
  DATA_CSMS_KEY,
  forgetOldCsms,
} from './csms-change.js';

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

/** One controller start with this mode and CSMS. */
async function start(mode: ControllerMode, url: string | undefined): Promise<void> {
  const model = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, store);
  await forgetOldCsms(store, model, mode, url, memoryLogger().logger);
}

/** What a CSMS leaves in the store. */
async function fill(): Promise<void> {
  await store.enqueue('CS01', 'TransactionEvent', '{"seqNo":1}');
  await store.enqueue('CS01', 'NotifyEvent', '{}');
  await store.putAuthCache({ idToken: 'CARD', idTokenInfo: '{}', expiresAt: null });
  await store.writeLocalList('Full', 3, [{ idToken: 'LISTED', idTokenInfo: '{}' }]);
  await store.putCredential({ stationId: 'CS01', hash: 'hash', attemptId: 1, acceptedAt: 1 });
  await store.setConfig({ [CSMS_TX_PROFILES_KEY]: '[{"id":1}]', [CSMS_STATION_CAPS_KEY]: '{}' });
}

async function state() {
  return {
    waiting: await store.queueDepth(),
    kept: (await store.heldSummary()).map((h) => h.count),
    card: (await store.getAuthCache('CARD')) !== null,
    listed: (await store.getLocalListEntry('LISTED')) !== null,
    password: (await store.getCredential('CS01')) !== null,
    profiles: await store.getConfig(CSMS_TX_PROFILES_KEY),
    caps: await store.getConfig(CSMS_STATION_CAPS_KEY),
  };
}
const UNTOUCHED = {
  waiting: 2,
  kept: [],
  card: true,
  listed: true,
  password: true,
  profiles: '[{"id":1}]',
  caps: '{}',
};
const FORGOTTEN = {
  waiting: 0,
  kept: [2],
  card: false,
  listed: false,
  password: false,
  profiles: '[]',
  caps: '',
};

describe('forgetOldCsms', () => {
  it('forgets the old CSMS and keeps its waiting messages as refused ones', async () => {
    await start('universal', OLD);
    await fill();
    await start('universal', NEW);
    expect(await state()).toEqual(FORGOTTEN);
    // The next start with the same address touches nothing more.
    await store.enqueue('CS01', 'TransactionEvent', '{"seqNo":2}');
    await start('universal', NEW);
    expect(await state()).toMatchObject({ waiting: 1, kept: [2] });
  });

  it('touches nothing at the first start after the update, nor with the same address', async () => {
    await fill();
    await start('universal', OLD);
    expect(await state()).toEqual(UNTOUCHED);
    for (const same of ['wss://OLD.example.com:443/ocpp', `${OLD}/`, OLD]) {
      await start('universal', same);
      expect(await state()).toEqual(UNTOUCHED);
    }
  });

  it('touches nothing while no CSMS is set up', async () => {
    await start('universal', OLD);
    await fill();
    await start('universal', undefined);
    expect(await state()).toEqual(UNTOUCHED);
  });

  it('a mode switch counts only with another address', async () => {
    await start('evtivity', OLD);
    await fill();
    await start('universal', OLD);
    expect(await state()).toEqual(UNTOUCHED);
    await start('evtivity', NEW);
    expect(await state()).toEqual(FORGOTTEN);
  });

  it('EVtivity mode alone: a new address is the same CSMS', async () => {
    await start('evtivity', OLD);
    await fill();
    await start('evtivity', NEW);
    expect(await state()).toEqual(UNTOUCHED);
  });

  it('after a new setup, another address is another CSMS in EVtivity mode too, once', async () => {
    await start('evtivity', OLD);
    await fill();
    await store.setConfig({ [CSMS_CHANGED_KEY]: CSMS_COMPARE });
    await start('evtivity', OLD);
    expect(await state()).toEqual(UNTOUCHED);
    await store.setConfig({ [CSMS_CHANGED_KEY]: CSMS_COMPARE });
    await start('evtivity', NEW);
    expect(await state()).toEqual(FORGOTTEN);
    expect(await store.getConfig(CSMS_CHANGED_KEY)).toBe('');
  });

  it('a stop in the middle repeats the cleanup at the next start', async () => {
    for (const mark of [CSMS_COMPARE, CSMS_IS_ANOTHER]) {
      await start('evtivity', OLD);
      await fill();
      // The commit of the setup, then a power cut: this start never came to the cleanup.
      await store.setConfig({ [CSMS_CHANGED_KEY]: mark });
      const { clearAuthCache } = store;
      store.clearAuthCache = () => Promise.reject(new Error('power cut'));
      await expect(start('evtivity', NEW)).rejects.toThrow('power cut');
      store.clearAuthCache = clearAuthCache;
      await start('evtivity', NEW);
      expect(await state(), mark).toEqual(FORGOTTEN);
      await store.setConfig({ [DATA_CSMS_KEY]: '' });
      await store.deleteHeld([{ stationId: 'CS01', seq: 1 }]);
      await store.deleteHeld([{ stationId: 'CS01', seq: 2 }]);
    }
  });
});
