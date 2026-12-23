// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CsmsStub, waitFor } from '../testing/csms-stub.js';
import { memoryLogger } from '../testing/fakes.js';
import { createTestPki, type TestPki } from '../testing/pki.js';
import { isLcMessageId } from '../lib/ids.js';
import { ManualScheduler } from '../lib/scheduler.js';
import {
  BACKOFF_MAX_MS,
  BACKOFF_MIN_MS,
  NotConnectedError,
  OwnConnection,
  backoffMs,
} from './own-connection.js';

let pki: TestPki;
let stub: CsmsStub;

beforeAll(async () => {
  pki = createTestPki();
  stub = new CsmsStub({
    pki,
    answer: (_identity, action) =>
      action === 'Heartbeat' ? { currentTime: '2026-12-12T00:00:00.000Z' } : undefined,
  });
  await stub.start();
});

afterAll(async () => {
  await stub.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

describe('backoffMs', () => {
  it('doubles from the minimum to the maximum with up to half of it random', () => {
    expect(backoffMs(0, () => 0)).toBe(BACKOFF_MIN_MS / 2);
    expect(backoffMs(0, () => 1)).toBe(BACKOFF_MIN_MS);
    expect(backoffMs(3, () => 1)).toBe(BACKOFF_MIN_MS * 8);
    expect(backoffMs(40, () => 1)).toBe(BACKOFF_MAX_MS);
    expect(backoffMs(40, () => 0)).toBe(BACKOFF_MAX_MS / 2);
  });
});

function own(scheduler: ManualScheduler, events: string[], calls: string[] = []): OwnConnection {
  return new OwnConnection({
    baseUrl: stub.url,
    identity: 'LC01',
    ca: pki.caCert,
    auth: () => ({ kind: 'basic', header: 'Basic x' }),
    onAuth: () => undefined,
    scheduler,
    logger: memoryLogger().logger,
    messageTimeoutS: () => 30,
    pingIntervalS: () => 0,
    onCall: (action) => {
      calls.push(action);
      return Promise.resolve(
        action === 'GetVariables'
          ? { payload: { getVariableResult: [] } }
          : { error: { code: 'NotSupported', description: 'no' } },
      );
    },
    onConnected: () => events.push('up'),
    onDisconnected: () => events.push('down'),
    random: () => 1,
  });
}

describe('OwnConnection', () => {
  it('sends LC calls with lc- ids, keeps their replies, and answers CSMS calls', async () => {
    const scheduler = new ManualScheduler();
    const events: string[] = [];
    const calls: string[] = [];
    const link = own(scheduler, events, calls);
    link.connect();
    await waitFor(() => events.includes('up'), 'the connection');
    const conn = await stub.waitForConnection('LC01');
    expect(conn.protocol).toBe('ocpp2.1');
    const reply = await link.call('Heartbeat', {});
    expect(reply).toEqual({ currentTime: '2026-12-12T00:00:00.000Z' });
    const sent = JSON.parse(conn.frames[0] ?? '') as unknown[];
    expect(isLcMessageId(String(sent[1]))).toBe(true);
    conn.socket.send('[2,"c-1","GetVariables",{"getVariableData":[]}]');
    conn.socket.send('[2,"c-2","ClearCache",{}]');
    await waitFor(() => conn.frames.length === 3, 'the answers');
    expect(JSON.parse(conn.frames[1] ?? '')).toEqual([3, 'c-1', { getVariableResult: [] }]);
    expect(JSON.parse(conn.frames[2] ?? '')).toEqual([4, 'c-2', 'NotSupported', 'no', {}]);
    expect(calls).toEqual(['GetVariables', 'ClearCache']);
    link.disconnect('done');
  });

  it('times out a call nobody answers and refuses calls while closed', async () => {
    const scheduler = new ManualScheduler();
    const events: string[] = [];
    const link = own(scheduler, events);
    await expect(link.call('Heartbeat', {})).rejects.toBeInstanceOf(NotConnectedError);
    link.connect();
    await waitFor(() => events.includes('up'), 'the connection');
    const pending = link.call('StatusNotification', {});
    scheduler.advance(30_000);
    await expect(pending).rejects.toThrow(/no answer to StatusNotification/);
    link.disconnect('done');
  });

  it('reconnects with backoff after the CSMS closes it, and stays closed after disconnect', async () => {
    const scheduler = new ManualScheduler();
    const events: string[] = [];
    const link = own(scheduler, events);
    link.connect();
    await waitFor(() => events.includes('up'), 'the connection');
    const first = await stub.waitForConnection('LC01');
    const pending = link.call('StatusNotification', {});
    first.socket.close(1001, 'restart');
    await expect(pending).rejects.toBeInstanceOf(NotConnectedError);
    await waitFor(() => events.includes('down'), 'the close');
    scheduler.advance(BACKOFF_MIN_MS - 1);
    expect(link.isOpen()).toBe(false);
    scheduler.advance(1);
    await waitFor(() => events.filter((e) => e === 'up').length === 2, 'the reconnect');
    link.disconnect('done');
    await waitFor(() => events.filter((e) => e === 'down').length === 2, 'the final close');
    scheduler.advance(BACKOFF_MAX_MS);
    expect(link.isOpen()).toBe(false);
  });
});
