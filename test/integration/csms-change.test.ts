// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Universal mode moves to another CSMS while messages wait for the old one (plan
// the design plan, A2): nothing of the old CSMS
// reaches the new one, and nothing is lost.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { AdminClient } from '../../src/testing/admin-client.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { waitFor, waitForValue, type CsmsStub } from '../../src/testing/csms-stub.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { thirdPartyCsms } from '../../src/testing/third-party-csms.js';

const PASSWORD = 'station-password-1';
const ADMIN = 'a-long-admin-password-1';

let pki: TestPki;
let oldCsms: CsmsStub;
let newCsms: CsmsStub;
let oldDown = false;
let lc: TestController | undefined;

beforeEach(async () => {
  pki = createTestPki();
  oldDown = false;
  const stations = { CS01: PASSWORD };
  oldCsms = thirdPartyCsms({ pki, stations, authorize: () => (oldDown ? 503 : undefined) });
  newCsms = thirdPartyCsms({ pki, stations });
  await oldCsms.start();
  await newCsms.start();
});
afterEach(async () => {
  await lc?.stop();
  lc = undefined;
  await oldCsms.stop();
  await newCsms.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

async function station() {
  const cs = await connectStation({
    port: lc?.controller.stationPort ?? 0,
    id: 'CS01',
    ca: pki.caCert,
    password: PASSWORD,
    protocols: ['ocpp2.1'],
  });
  if (!cs.ok) throw new Error('the station did not connect');
  const send = async (id: string, action: string, payload: unknown): Promise<unknown> => {
    cs.socket.send(JSON.stringify([2, id, action, payload]));
    const reply = (): unknown[] | undefined =>
      cs.frames.map((f) => JSON.parse(f) as unknown[]).find((f) => f[0] === 3 && f[1] === id);
    await waitFor(() => reply() !== undefined, `the reply to ${id}`);
    return reply()?.[2];
  };
  return { socket: cs.socket, send };
}

const tx = (seqNo: number, eventType: string) => ({
  eventType,
  timestamp: '2026-12-22T11:00:00.000Z',
  triggerReason: 'Authorized',
  seqNo,
  transactionInfo: { transactionId: 'OLD-TX' },
  evse: { id: 1, connectorId: 1 },
});
const received = (csms: CsmsStub): string[] =>
  csms.connections.flatMap((c) => c.frames).filter((f) => f.includes('OLD-TX'));

it('keeps the messages of the old CSMS from the new one, on the Refused Messages page', async () => {
  const first = await startTestController({
    pki,
    csmsUrl: oldCsms.url,
    mode: 'universal',
    members: ['CS01'],
  });
  lc = first;
  await first.controller.deviceModel.set([
    {
      component: { name: 'LocalController' },
      variable: { name: 'Functions' },
      attributeValue: 'AuthorizationCache',
    },
  ]);
  const cs = await station();
  const card = { idToken: { idToken: '04A1', type: 'ISO14443' } };
  await cs.send('a0', 'Authorize', card);
  await waitFor(
    () => first.controller.members.session('CS01')?.mode() === 'online',
    'the online pair',
  );
  await waitForValue(() => first.controller.store.getAuthCache('ISO14443:04A1'), 'the cached card');
  oldDown = true;
  for (const conn of oldCsms.connections) conn.socket.terminate();
  await waitFor(
    () => first.controller.members.session('CS01')?.mode() === 'offline',
    'the pair to answer locally',
  );
  // The card of the old CSMS works offline before the move.
  expect(await cs.send('a1', 'Authorize', card)).toMatchObject({
    idTokenInfo: { status: 'Accepted' },
  });
  await cs.send('t0', 'TransactionEvent', tx(0, 'Started'));
  await cs.send('t1', 'TransactionEvent', tx(1, 'Ended'));
  cs.socket.terminate();
  await first.stopKeepingStore();

  lc = await startTestController({
    pki,
    csmsUrl: newCsms.url,
    mode: 'universal',
    members: ['CS01'],
    admin: true,
    reuse: { dir: first.dir, storeKey: first.storeKey },
  });
  const again = await station();
  await waitFor(() => newCsms.connections.length > 0, 'the station at the new CSMS');
  // A new message passes, the old ones stay.
  await again.send('n0', 'Heartbeat', {});
  await new Promise((r) => setTimeout(r, 1500));
  expect(received(newCsms)).toEqual([]);
  expect(await lc.controller.store.getAuthCache('ISO14443:04A1')).toBeNull();

  const client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
  const code = readFileSync(join(lc.dir, 'admin-first-run-code'), 'utf8').trim();
  await client.send('POST', '/setup', { code, password: ADMIN });
  await client.send('POST', '/sign-in', { user: 'admin', password: ADMIN });
  const exported = await client.send('POST', '/held/export', { csrf: await client.csrf('/held') });
  const file = JSON.parse(exported.body) as {
    stations: { stationId: string; messages: { payload: string }[] }[];
  };
  expect(file.stations.map((s) => [s.stationId, s.messages.length])).toEqual([['CS01', 2]]);

  // Sent only on request, and not with the refused ones.
  await client.send('POST', '/held/retry', { csrf: await client.csrf('/held'), stationId: '' });
  const [former] = await lc.controller.store.formerSummary();
  expect(former).toMatchObject({ stationId: 'CS01', count: 2 });
  await client.send('POST', '/held/former', {
    csrf: await client.csrf('/held'),
    owner: former?.owner ?? '',
    target: newCsms.url,
    confirm: '1',
  });
  await waitFor(() => received(newCsms).length === 2, 'the released messages', 20_000);
  again.socket.terminate();
}, 60_000);
