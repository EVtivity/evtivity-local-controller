// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The controller against the real EVtivity CSMS (plan 13, LCD-42, LCD-52): the CSMS OCPP server
// with its event projections runs from a CSMS development checkout (`CSMS_DIR`, required) against
// the CSMS integration database, through the CSMS's own launcher
// `packages/ocpp/src/__integration__/helpers/local-controller-csms.ts`. The CSMS registers the
// controller and its member, sends the member list after the controller's boot, checks the
// member's relayed password, and turns the transaction the controller queued during a WAN cut
// into one finished session once the CSMS is back.
//
// Needs the CSMS integration Postgres (migrated by a CSMS integration run) and a CSMS checkout
// that holds the CSMS integration test helpers, with its dependencies installed. `CSMS_NODE`
// names the Node binary of the CSMS (default: the `node` on the PATH); `INTEGRATION_DATABASE_URL`
// passes through.

import { spawn, type ChildProcess } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation, freePort } from '../../src/testing/station.js';

const CSMS_DIR = resolve(process.env['CSMS_DIR'] ?? '');
const LAUNCHER = 'packages/ocpp/src/__integration__/helpers/local-controller-csms.ts';
const LC_PASSWORD = 'controller-commissioning-1';
const MEMBER_PASSWORD = 'member-password-1';
const ID_TOKEN = '04A1B2C3';

let pki: TestPki;
let csms: ChildProcess;
let lines: AsyncIterator<string>;
let csmsPort: number;
let lc: TestController | undefined;
let stderr = '';

/** Sends one launcher command and reads its one-line JSON answer. */
async function command(cmd: Record<string, unknown>): Promise<Record<string, unknown>> {
  csms.stdin?.write(`${JSON.stringify(cmd)}\n`);
  const next = await lines.next();
  if (next.done === true) throw new Error(`the CSMS launcher ended: ${stderr}`);
  return JSON.parse(next.value) as Record<string, unknown>;
}

beforeAll(async () => {
  if (process.env['CSMS_DIR'] === undefined) {
    throw new Error('set CSMS_DIR to a CSMS checkout that holds the CSMS integration helpers');
  }
  if (!existsSync(join(CSMS_DIR, LAUNCHER))) {
    throw new Error(`no CSMS launcher at ${join(CSMS_DIR, LAUNCHER)}; set CSMS_DIR`);
  }
  pki = createTestPki();
  csmsPort = await freePort();
  const config = {
    tlsPort: csmsPort,
    cert: pki.files.csmsCert,
    key: pki.files.csmsKey,
    ca: pki.files.caCert,
    controller: { identity: 'LC01', password: LC_PASSWORD, dnsName: 'lc01.site.example' },
    members: [{ identity: 'CS01', password: MEMBER_PASSWORD }],
    idToken: ID_TOKEN,
  };
  csms = spawn(
    process.env['CSMS_NODE'] ?? 'node',
    ['--import', 'tsx', LAUNCHER, '--config', JSON.stringify(config)],
    { cwd: CSMS_DIR, env: { ...process.env, NO_COLOR: '1' }, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  csms.stderr?.on('data', (d: Buffer) => (stderr += d.toString()));
  const stdout = csms.stdout;
  if (stdout === null) throw new Error('the CSMS launcher has no stdout');
  lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
  for (;;) {
    const next = await lines.next();
    if (next.done === true) throw new Error(`the CSMS launcher did not start: ${stderr}`);
    if (next.value.startsWith('{"ready"')) break;
  }
}, 600_000);

afterAll(async () => {
  await lc?.stop();
  if (csms.exitCode === null) await command({ cmd: 'exit' }).catch(() => undefined);
  csms.kill('SIGKILL');
  rmSync(pki.dir, { recursive: true, force: true });
});

/** Sends a call and waits for its reply frame. */
async function call(socket: WebSocket, frames: string[], text: string): Promise<unknown[]> {
  const id = (JSON.parse(text) as unknown[])[1];
  const has = (): string | undefined => frames.find((f) => (JSON.parse(f) as unknown[])[1] === id);
  socket.send(text);
  await waitFor(() => has() !== undefined, `the reply to ${String(id)}`, 10_000);
  return JSON.parse(has() ?? '[]') as unknown[];
}

const TX = [
  `{"eventType":"Started","timestamp":"2026-12-15T11:00:00.000Z","triggerReason":"Authorized","seqNo":0,"offline":true,"transactionInfo":{"transactionId":"LC-TX-1","chargingState":"Charging"},"idToken":{"idToken":"${ID_TOKEN}","type":"ISO14443"},"evse":{"id":1,"connectorId":1},"meterValue":[{"timestamp":"2026-12-15T11:00:00.000Z","sampledValue":[{"value":1000,"measurand":"Energy.Active.Import.Register","unitOfMeasure":{"unit":"Wh"}}]}]}`,
  '{"eventType":"Updated","timestamp":"2026-12-15T11:30:00.000Z","triggerReason":"MeterValuePeriodic","seqNo":1,"offline":true,"transactionInfo":{"transactionId":"LC-TX-1","chargingState":"Charging"},"meterValue":[{"timestamp":"2026-12-15T11:30:00.000Z","sampledValue":[{"value":6000,"measurand":"Energy.Active.Import.Register","unitOfMeasure":{"unit":"Wh"}}]}]}',
  '{"eventType":"Ended","timestamp":"2026-12-15T12:00:00.000Z","triggerReason":"StopAuthorized","seqNo":2,"offline":true,"transactionInfo":{"transactionId":"LC-TX-1","stoppedReason":"Local"},"meterValue":[{"timestamp":"2026-12-15T12:00:00.000Z","sampledValue":[{"value":11000,"measurand":"Energy.Active.Import.Register","unitOfMeasure":{"unit":"Wh"},"context":"Transaction.End"}]}]}',
];

describe('the controller against the real CSMS (plan 13)', () => {
  it('boots, gets its member list, relays the member, and delivers a transaction queued during a WAN cut as one session', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: `wss://localhost:${String(csmsPort)}`,
      password: LC_PASSWORD,
    });
    // F55: after the Accepted boot the CSMS reads the controller's variables and sends the list.
    await waitFor(() => lc?.controller.memberList.has('CS01') === true, 'the member list', 20_000);
    await lc.controller.deviceModel.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'Functions' },
        attributeValue: 'AuthorizationCache,LocalAuthorizationList',
      },
    ]);
    const station = await connectStation({
      port: lc.controller.stationPort,
      id: 'CS01',
      ca: pki.caCert,
      password: MEMBER_PASSWORD,
    });
    if (!station.ok) throw new Error(`the member did not connect: ${String(station.status)}`);
    const { socket, frames } = station;
    expect(
      await call(
        socket,
        frames,
        '[2,"b1","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M1","vendorName":"V1"}}]',
      ),
    ).toMatchObject([3, 'b1', { status: 'Accepted' }]);
    expect(
      await call(
        socket,
        frames,
        `[2,"a1","Authorize",{"idToken":{"idToken":"${ID_TOKEN}","type":"ISO14443"}}]`,
      ),
    ).toMatchObject([3, 'a1', { idTokenInfo: { status: 'Accepted' } }]);

    // The WAN cut: the CSMS is gone; the member stays connected and is answered locally.
    expect(await command({ cmd: 'stop' })).toEqual({ stopped: true });
    await waitFor(
      () => lc?.controller.members.session('CS01')?.mode() === 'offline',
      'the member to be answered locally',
      20_000,
    );
    expect(
      await call(
        socket,
        frames,
        `[2,"a2","Authorize",{"idToken":{"idToken":"${ID_TOKEN}","type":"ISO14443"}}]`,
      ),
    ).toMatchObject([3, 'a2', { idTokenInfo: { status: 'Accepted' } }]);
    for (const [i, payload] of TX.entries()) {
      expect(
        await call(socket, frames, `[2,"t${String(i)}","TransactionEvent",${payload}]`),
      ).toEqual([3, `t${String(i)}`, {}]);
    }
    expect(await lc.controller.store.queueDepth()).toBe(3);

    // Back: the own connection first, then the member socket, then the queue in order.
    expect(await command({ cmd: 'start' })).toEqual({ started: true });
    await waitFor(
      () => lc?.controller.members.session('CS01')?.mode() === 'online',
      'the member to be relayed again',
      30_000,
    );
    expect(await lc.controller.store.queueDepth()).toBe(0);
    const { sessions } = (await command({ cmd: 'sessions', stationId: 'CS01' })) as {
      sessions: Record<string, unknown>[];
    };
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({ transaction_id: 'LC-TX-1', status: 'completed' });
    expect(new Date(String(sessions[0]?.['started_at'])).toISOString()).toBe(
      '2026-12-15T11:00:00.000Z',
    );
    expect(new Date(String(sessions[0]?.['ended_at'])).toISOString()).toBe(
      '2026-12-15T12:00:00.000Z',
    );
    expect(Number(sessions[0]?.['energy_delivered_wh'])).toBe(10_000);
  }, 120_000);

  it('gets its certificate from the CSMS, and lets in a charger with one until it is revoked', async () => {
    if (lc === undefined) throw new Error('no controller');
    const { deviceModel, stationPort } = lc.controller;
    expect(await command({ cmd: 'install', stationId: 'LC01' })).toMatchObject({ state: 'done' });
    expect(deviceModel.value('SecurityCtrlr', 'SecurityProfile')).toBe('3');
    expect(await command({ cmd: 'station', stationId: 'LC01' })).toMatchObject({
      online: true,
      profile: 3,
      certificate: expect.any(String) as unknown,
    });

    const { cert, key, told } = await command({ cmd: 'identity', stationId: 'CS01' });
    expect(told).toBe(1);
    const own = { cert: String(cert), key: String(key) };
    const connect = () =>
      connectStation({ port: stationPort, id: 'CS01', ca: pki.caCert, cert: own });
    const station = await connect();
    if (!station.ok) throw new Error(`the member did not connect: ${String(station.status)}`);
    await waitFor(
      () => lc?.controller.members.session('CS01')?.mode() === 'online',
      'the member to be relayed',
      30_000,
    );
    // The CSMS knows the charger by its own certificate, on the connection of the controller.
    expect(await command({ cmd: 'station', stationId: 'CS01' })).toEqual({
      online: true,
      profile: 3,
      certificate: new X509Certificate(own.cert).fingerprint256,
    });

    const closed = new Promise((done) => station.socket.once('close', done));
    expect(await command({ cmd: 'revoke', stationId: 'CS01' })).toEqual({ revoked: 1, told: 1 });
    await closed;
    expect(await connect()).toMatchObject({ ok: false, status: 401 });
  }, 120_000);
});
