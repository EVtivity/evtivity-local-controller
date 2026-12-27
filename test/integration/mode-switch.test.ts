// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mode switches (Universal mode plan 4.4, U3, U6, U7, Task 23): a whole controller switched on
// its admin page and started again on the same store, both directions. The budget never rises
// across a switch, the restart waits until no member charges unless forced, and the store stamp
// and the copy of the CSMS zone carry over.

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { AdminClient } from '../../src/testing/admin-client.js';
import { CsmsStub, acceptingCsms, waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { LAYOUT } from '../../src/testing/layout.js';
import { plainTakeoverAnswer } from '../../src/testing/sim-station.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { compileLocalLayout } from '../../src/zone/local-layout.js';

const PASSWORD = 'station-password-1';
const ADMIN = 'a-long-admin-password-1';
const FUNCTIONS = {
  'dm:LocalController.Functions': 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList',
};
let pki: TestPki;
let stub: CsmsStub;
let lc: TestController | undefined;

beforeAll(async () => {
  pki = createTestPki();
  stub = new CsmsStub({
    pki,
    authorize: (identity, authorization) => {
      if (identity === 'LC01') return null;
      const expected = `Basic ${Buffer.from(`${identity}:${PASSWORD}`).toString('base64')}`;
      return authorization === expected ? null : 401;
    },
    answer: (identity, action) => {
      const own = acceptingCsms('LC01')(identity, action);
      if (own !== undefined) return own;
      if (identity === 'LC01') return action === 'DataTransfer' ? { status: 'Accepted' } : {};
      if (action === 'BootNotification') {
        return { status: 'Accepted', interval: 300, currentTime: new Date().toISOString() };
      }
      return {};
    },
  });
  await stub.start();
});

afterAll(async () => {
  await stub.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  await lc?.stop();
  lc = undefined;
});

function compiled(): Record<string, unknown> {
  const c = compileLocalLayout(LAYOUT);
  if (!c.ok) throw new Error('layout');
  return c.body as Record<string, unknown>;
}

async function signedIn(controller: TestController): Promise<AdminClient> {
  const client = new AdminClient(controller.controller.adminPort ?? 0, pki.caCert);
  const { readFileSync } = await import('node:fs');
  const code = readFileSync(`${controller.dir}/admin-first-run-code`, 'utf8').trim();
  await client.send('POST', '/setup', { code, password: ADMIN });
  await client.send('POST', '/sign-in', { user: 'admin', password: ADMIN });
  return client;
}

async function switchTo(client: AdminClient, mode: string, force: boolean): Promise<number> {
  const csrf = await client.csrf('/mode');
  const reply = await client.send('POST', '/mode', {
    csrf,
    mode,
    password: ADMIN,
    ...(force ? { force: '1' } : {}),
  });
  return reply.status;
}

/** Sends a CSMS call on the controller's own connection and resolves its reply payload. */
async function ownCall(action: string, payload: unknown): Promise<Record<string, unknown>> {
  const own = stub.connection('LC01');
  if (own === undefined) throw new Error('no own connection');
  const id = `sw-${String(Math.random()).slice(2, 10)}`;
  own.socket.send(JSON.stringify([2, id, action, payload]));
  let reply: unknown[] | undefined;
  await waitFor(() => {
    reply = own.frames
      .map((f) => JSON.parse(f) as unknown[])
      .find((m) => m[0] === 3 && m[1] === id);
    return reply !== undefined;
  }, `the reply to ${action}`);
  return (reply?.[2] ?? {}) as Record<string, unknown>;
}

const budget = (amps: number) => ({
  evseId: 0,
  chargingProfile: {
    id: 1_000_000_000,
    stackLevel: 1,
    chargingProfilePurpose: 'ChargingStationMaxProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: [
      {
        id: 1,
        chargingRateUnit: 'A',
        startSchedule: new Date().toISOString(),
        chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }],
      },
    ],
  },
});

describe('mode switches (plan 4.4, Task 23)', () => {
  it('Universal to EVtivity: the local zone runs until the CSMS sends one, its budget only lowers it', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      mode: null,
      admin: true,
      seed: { ...FUNCTIONS, 'lc:mode': 'universal', 'lc:localZone': JSON.stringify(compiled()) },
    });
    expect(lc.controller.mode.controllerMode()).toBe('universal');
    const localKw = lc.controller.zoneBudgetKw();
    const client = await signedIn(lc);
    expect(await switchTo(client, 'evtivity', true)).toBe(200);
    await waitFor(() => lc?.stops.some((s) => s.startsWith('reset')) === true, 'the restart');
    const { dir, storeKey } = lc;
    await lc.stopKeepingStore();
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      mode: null,
      admin: true,
      reuse: { dir, storeKey },
    });
    expect(lc.controller.mode.controllerMode()).toBe('evtivity');
    // U3: the local zone and its budget still bound the members before the CSMS sends a zone.
    expect(lc.controller.zoneBudgetKw()).toBeCloseTo(localKw, 6);
    await stub.waitForConnection('LC01');
    await waitFor(() => lc?.controller.bootFlow.state() === 'accepted', 'the own boot');
    expect(await ownCall('SetChargingProfile', budget(20))).toEqual({ status: 'Accepted' });
    expect(lc.controller.zoneBudgetKw()).toBeCloseTo(13.8, 6);
    expect(await ownCall('SetChargingProfile', budget(500))).toEqual({ status: 'Accepted' });
    expect(lc.controller.zoneBudgetKw()).toBeLessThanOrEqual(localKw + 1e-6);
  });

  it('EVtivity to Universal: the CSMS zone is copied, the CSMS budget stays a cap until the operator drops it', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      mode: null,
      admin: true,
      seed: { ...FUNCTIONS, 'lc:mode': 'evtivity', 'lc:memberList': '["CS01","CS02"]' },
    });
    await stub.waitForConnection('LC01');
    await waitFor(() => lc?.controller.bootFlow.state() === 'accepted', 'the own boot');
    const zone = compiled();
    expect(
      await ownCall('DataTransfer', {
        vendorId: 'com.evtivity.lc',
        messageId: 'ZoneConfig',
        data: zone,
      }),
    ).toEqual({ status: 'Accepted' });
    expect(await ownCall('SetChargingProfile', budget(20))).toEqual({ status: 'Accepted' });
    const capped = lc.controller.zoneBudgetKw();
    expect(capped).toBeCloseTo(13.8, 6);
    const client = await signedIn(lc);
    expect(await switchTo(client, 'universal', true)).toBe(200);
    expect(lc.controller.deviceModel.internal('lc:localZone')).toBe(JSON.stringify(zone));
    const { dir, storeKey } = lc;
    await lc.stopKeepingStore();
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      mode: null,
      admin: true,
      reuse: { dir, storeKey },
    });
    expect(lc.controller.mode.controllerMode()).toBe('universal');
    // U3: never above the CSMS budget across the switch.
    expect(lc.controller.zoneBudgetKw()).toBeCloseTo(capped, 6);
    const again = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    await again.send('POST', '/sign-in', { user: 'admin', password: ADMIN });
    const csrf = await again.csrf('/layout');
    expect((await again.send('POST', '/budget', { csrf })).status).toBe(200);
    expect(lc.controller.zoneBudgetKw()).toBeGreaterThan(capped);
  });

  it('restarts only once no member charges, unless forced', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      mode: null,
      admin: true,
      seed: { ...FUNCTIONS, 'lc:mode': 'universal', 'lc:memberList': '["CS01"]' },
    });
    const station = await connectStation({
      port: lc.controller.stationPort,
      id: 'CS01',
      ca: pki.caCert,
      password: PASSWORD,
      protocols: ['ocpp2.1'],
    });
    if (!station.ok) throw new Error('CS01 refused');
    const socket: WebSocket = station.socket;
    socket.on('message', (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as unknown[];
      if (msg[0] === 2) {
        const reply = plainTakeoverAnswer(String(msg[2]), msg[3] as Record<string, unknown>) ?? {
          status: 'Accepted',
        };
        socket.send(JSON.stringify([3, msg[1], reply]));
      }
    });
    await stub.waitForConnection('CS01');
    const event = (type: string, seqNo: number) =>
      JSON.stringify([
        2,
        `tx-${type}`,
        'TransactionEvent',
        {
          eventType: type,
          timestamp: new Date().toISOString(),
          triggerReason: type === 'Started' ? 'CablePluggedIn' : 'EVCommunicationLost',
          seqNo,
          transactionInfo: { transactionId: 'TX1', chargingState: 'Charging' },
          evse: { id: 1, connectorId: 1 },
        },
      ]);
    socket.send(event('Started', 0));
    await waitFor(
      () => (stub.connection('CS01')?.frames ?? []).some((f) => f.includes('"Started"')),
      'the start relayed',
    );
    const client = await signedIn(lc);
    expect(await switchTo(client, 'evtivity', false)).toBe(200);
    expect(lc.controller.mode.nextMode()).toBe('evtivity');
    // A member charges: the restart is scheduled, not done.
    expect(lc.logLines().some((l) => l['msg'] === 'reset OnIdle scheduled; members charge')).toBe(
      true,
    );
    expect(lc.stops).toEqual([]);
    // The connector is free again (a connected member with no known status counts as in use).
    socket.send(
      JSON.stringify([
        2,
        'st-1',
        'StatusNotification',
        {
          timestamp: new Date().toISOString(),
          connectorStatus: 'Available',
          evseId: 1,
          connectorId: 1,
        },
      ]),
    );
    await waitFor(
      () => (stub.connection('CS01')?.frames ?? []).some((f) => f.includes('"Available"')),
      'the status relayed',
    );
    socket.send(event('Ended', 1));
    await waitFor(
      () => lc?.stops.some((s) => s.startsWith('reset')) === true,
      'the restart once idle',
      15_000,
    );
  });
});
