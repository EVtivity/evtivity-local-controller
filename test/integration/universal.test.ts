// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Universal mode (plan docs/plans/2026-12-18-universal-mode.md): a whole controller in-process
// between a third-party CSMS test double and TLS test stations. The CSMS knows only its stations;
// the controller has no own connection and takes its configuration from its store (the admin
// page's settings).

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { CsmsStub } from '../../src/testing/csms-stub.js';
import { waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { thirdPartyCsms } from '../../src/testing/third-party-csms.js';

const PASSWORD = 'station-password-1';
let pki: TestPki;
let csms: CsmsStub;
let lc: TestController | undefined;

beforeAll(async () => {
  pki = createTestPki();
  csms = thirdPartyCsms({ pki, stations: { CS01: PASSWORD, CS02: PASSWORD } });
  await csms.start();
});

afterAll(async () => {
  await csms.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  await lc?.stop();
  lc = undefined;
});

/** Answers every CALL the station gets with `status` (a plain station). */
function answering(socket: WebSocket, status = 'Accepted'): void {
  socket.on('message', (raw: Buffer) => {
    const msg = JSON.parse(raw.toString()) as unknown[];
    if (msg[0] === 2) socket.send(JSON.stringify([3, msg[1], { status }]));
  });
}

async function station(id: string, protocol = 'ocpp2.1') {
  return connectStation({
    port: lc?.controller.stationPort ?? 0,
    id,
    ca: pki.caCert,
    password: PASSWORD,
    protocols: [protocol],
  });
}

describe('Universal mode wiring (plan 4.2, 4.3, Tasks 1, 4 and 6)', () => {
  it('relays a listed member to a third-party CSMS and never opens a connection of its own', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: csms.url,
      mode: 'universal',
      seed: { 'lc:memberList': JSON.stringify(['CS01']) },
    });
    expect(lc.controller.mode.controllerMode()).toBe('universal');
    const one = await station('CS01');
    if (!one.ok) throw new Error(`CS01 refused: ${String(one.status)}`);
    answering(one.socket);
    await csms.waitForConnection('CS01');
    // Health: the station side listens; no own boot to wait for.
    const health = await fetch(`http://127.0.0.1:${String(lc.controller.healthPort)}/healthz`);
    expect(health.status).toBe(200);
    expect(csms.connections.some((c) => c.identity === 'LC01')).toBe(false);
    expect(csms.refused.some((r) => r.identity === 'LC01')).toBe(false);
    // A station that is not listed is refused.
    const two = await station('CS02');
    expect(two.ok ? 'connected' : two.status).toBe(404);
  });

  it('refuses every station with 503 until a CSMS is set up, even one it could admit offline', async () => {
    lc = await startTestController({
      pki,
      mode: 'universal',
      seed: {
        'lc:memberList': JSON.stringify(['CS01']),
        'dm:LocalController.AcceptConnectionWithoutAuthentication': 'true',
      },
    });
    const one = await station('CS01');
    expect(one.ok ? 'connected' : one.status).toBe(503);
    // The members are blocked: no connection attempt goes anywhere.
    expect(lc.logLines().some((l) => String(l['msg']).startsWith('no CSMS set up yet'))).toBe(true);
  });

  it('takes the CSMS set up on the admin page from the store', async () => {
    lc = await startTestController({
      pki,
      mode: 'universal',
      seed: {
        'lc:memberList': JSON.stringify(['CS01']),
        'lc:csmsUrl': csms.url,
        'lc:csmsRootCa': pki.caCert,
      },
    });
    const one = await station('CS01');
    if (!one.ok) throw new Error(`CS01 refused: ${String(one.status)}`);
    await csms.waitForConnection('CS01');
  });

  it('D6: an upgraded store with an EVtivity member list starts in EVtivity mode', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: csms.url,
      mode: null,
      seed: { 'lc:memberList': JSON.stringify(['CS01']) },
    });
    expect(lc.controller.mode.controllerMode()).toBe('evtivity');
    // EVtivity mode opens its own connection; the third-party CSMS refuses the unknown identity.
    await waitFor(() => csms.refused.some((r) => r.identity === 'LC01'), 'the own connection');
  });
});
