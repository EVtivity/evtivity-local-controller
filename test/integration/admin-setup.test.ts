// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The guided first setup against whoever should not get through it (plan section 19): no session, a
// session of another kind, a bootstrap file written by hand, a controller that is set up already;
// and the move from one EVtivity CSMS to another with a setup code while a transaction waits. The
// screens are in admin-setup-browser.test.ts.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createSelfSigned } from '../../src/lib/self-signed.js';
import { AdminClient } from '../../src/testing/admin-client.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { waitFor, type CsmsStub } from '../../src/testing/csms-stub.js';
import { EVTIVITY, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const ADMIN = 'a-long-admin-password-1';
const CODE = 'ABCDE-FGHJK-MNPQR-STVWX-YZ2345';
const STATION = 'station-password-1';
const SETUP = { id: 'one', mode: 'universal' as const };

let pki: TestPki;
let lc: TestController;
let client: AdminClient;
let setupServer: Server;
let bundle: { identity: string; csmsUrl: string; password: string };
let redeemed: number;
let stubs: CsmsStub[];

beforeEach(async () => {
  pki = createTestPki();
  stubs = [];
  redeemed = 0;
  setupServer = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      redeemed++;
      res.writeHead(200).end(
        JSON.stringify({
          ...bundle,
          csmsRootCaPem: pki.caCert,
          securityProfile: 2,
          dnsName: 'localhost',
          stationPort: lc.controller.stationPort,
        }),
      );
    });
  });
  await new Promise<void>((done) => setupServer.listen(0, '127.0.0.1', done));
});
afterEach(async () => {
  await lc.stop();
  for (const stub of stubs) await stub.stop();
  setupServer.close();
  rmSync(pki.dir, { recursive: true, force: true });
});

const address = (): string =>
  `http://127.0.0.1:${String((setupServer.address() as AddressInfo).port)}`;
type Start = Parameters<typeof startTestController>[0];
async function start(o: Partial<Start>): Promise<void> {
  lc = await startTestController({ pki, admin: true, ...o });
  const { cookie } = (client as AdminClient | undefined) ?? {};
  client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
  client.cookie = cookie;
  // The page may serve a certificate the controller made itself.
  client.insecure = true;
}
/** What an update or a reboot does: another process on the same store. */
async function restart(o: Partial<Start>): Promise<void> {
  const { dir, storeKey } = lc;
  await lc.stopKeepingStore();
  await start({ ...o, reuse: { dir, storeKey } });
}
/** Uses the first-run code; where the page goes on. */
async function firstRun(): Promise<string> {
  const code = readFileSync(join(lc.dir, 'admin-first-run-code'), 'utf8').trim();
  const reply = await client.send('POST', '/setup', { code, password: ADMIN });
  return String(reply.headers['location']);
}
async function signIn(): Promise<string> {
  const reply = await client.send('POST', '/sign-in', { user: 'admin', password: ADMIN });
  return String(reply.headers['location']);
}
const post = async (path: string, form: Record<string, string>) =>
  client.send('POST', path, { csrf: await client.csrf('/account'), ...form });

describe('a controller that is set up never lands in the guide', () => {
  it.each([
    ['Universal mode, the CSMS in a file written by hand', { mode: 'universal', csms: true }],
    ['Universal mode, the CSMS from the admin page', { mode: null, csms: false }],
    ['EVtivity mode, a file written by hand', { mode: 'evtivity', csms: true }],
  ] as const)('%s', async (_what, { mode, csms }) => {
    const options: Partial<Start> = {
      mode,
      ...(csms ? { csmsUrl: 'wss://127.0.0.1:1/ocpp' } : {}),
      ...(csms
        ? {}
        : {
            seed: {
              'lc:mode': 'universal',
              'lc:csmsUrl': 'wss://127.0.0.1:1/ocpp',
              'lc:csmsRootCa': pki.caCert,
            },
          }),
    };
    await start(options);
    // Somebody opens the page of a running controller for the first time.
    expect(await firstRun()).toBe('/');
    // Nothing to set up: a session like every other, which types the password for a change.
    if (mode !== 'evtivity') {
      const change = await post('/start/certificate/create', { host: 'gw.example' });
      expect([change.status, change.body.includes('The password is wrong')]).toEqual([400, true]);
    }
    delete options.seed;
    await restart(options);
    client.cookie = undefined;
    expect(await signIn()).toBe('/');
    const status = await client.send('GET', '/');
    expect(status.body).not.toContain('Finish the Setup');
    expect(status.body).not.toContain('/start');
    expect(lc.controller.mode.controllerMode()).toBe(mode ?? 'universal');
    // What the file sets by hand stays, and a setup code is not even used.
    if (csms) {
      const reply = await post('/start/evtivity', {
        address: address(),
        code: CODE,
        password: ADMIN,
      });
      expect(reply.body).toContain('The bootstrap file sets the CSMS or the mode');
      expect(redeemed).toBe(0);
    }
  });

  it('nor one whose guide was finished, or left and set up on the pages', async () => {
    await start({ setup: SETUP });
    expect(await firstRun()).toBe('/start');
    expect((await client.send('GET', '/')).body).toContain('Finish the Setup');
    expect((await post('/start/finish', {})).headers['location']).toBe('/');
    expect((await client.send('GET', '/')).body).not.toContain('Finish the Setup');
    await restart({ setup: SETUP });
    client.cookie = undefined;
    await signIn();
    expect((await client.send('GET', '/')).body).not.toContain('Finish the Setup');
  });
});

describe('who gets through a step', () => {
  const STEPS = [
    '/start/evtivity',
    '/start/csms',
    '/start/certificate/create',
    '/start/certificate/upload',
    '/start/stations',
    '/start/finish',
  ];

  it('nobody without a session, a token of the page, or from another site', async () => {
    await start({ setup: SETUP });
    for (const path of [...STEPS, '/start/state', '/certificate/station-ca.pem']) {
      // Before the first-run code: only its page.
      const page = await client.send('GET', path);
      expect(page.body, path).toContain('First-run code');
    }
    await firstRun();
    const stranger = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    for (const path of STEPS) {
      const form = { address: address(), code: CODE, password: ADMIN };
      expect((await stranger.send('POST', path, form)).status, path).toBe(403);
      expect((await client.send('POST', path, { ...form, csrf: 'wrong' })).status, path).toBe(403);
      const elsewhere = { origin: 'https://evil.example' };
      const csrf = await client.csrf('/account');
      expect((await client.send('POST', path, { ...form, csrf }, elsewhere)).status, path).toBe(
        403,
      );
    }
    expect(redeemed).toBe(0);
  });

  it('only the session of the first-run code without the password, and only until the end', async () => {
    await start({ setup: SETUP });
    await firstRun();
    const create = { host: 'gateway.site.example' };
    expect((await post('/start/certificate/create', create)).status).toBe(303);
    await post('/start/finish', {});
    const refused = await post('/start/certificate/create', create);
    expect([refused.status, refused.body.includes('The password is wrong')]).toEqual([400, true]);
    client.cookie = undefined;
    await signIn();
    expect((await post('/start/certificate/create', create)).status).toBe(400);
    const typed = { ...create, password: ADMIN };
    expect((await post('/start/certificate/create', typed)).status).toBe(303);
  });

  it('the session goes on over the restart of the setup, once, and types the password then', async () => {
    await start({ setup: SETUP });
    await firstRun();
    bundle = { identity: OWN_ID, csmsUrl: 'wss://127.0.0.1:1/ocpp', password: 'own-password-1' };
    const reply = await post('/start/evtivity', { address: address(), code: CODE });
    expect(reply.headers['location']).toBe('/start/connecting');
    // At once, not only after the restart.
    expect((await post('/start/evtivity', { address: address(), code: CODE })).status).toBe(400);
    await restart({ setup: SETUP });
    expect((await client.send('GET', '/start/state')).body).toContain('"done":false');
    expect((await post('/start/evtivity', { address: address(), code: CODE })).status).toBe(400);
    expect(redeemed).toBe(1);
    // An ordinary restart signs everyone out.
    await restart({ setup: SETUP });
    expect((await client.send('GET', '/')).headers['location']).toBe('/sign-in');
  });

  it('a sign-out and a password change before the restart end the carried session', async () => {
    for (const end of [
      () => post('/sign-out', {}),
      () => post('/account', { current: ADMIN, next: `${ADMIN}-2` }),
    ]) {
      await start({ setup: SETUP });
      await firstRun();
      bundle = { identity: OWN_ID, csmsUrl: 'wss://127.0.0.1:1/ocpp', password: 'own-password-1' };
      await post('/start/evtivity', { address: address(), code: CODE });
      const { cookie } = client;
      await end();
      await restart({ setup: SETUP });
      client.cookie = cookie;
      expect((await client.send('GET', '/')).headers['location']).toBe('/sign-in');
      await lc.stop();
      client.cookie = undefined;
    }
    await start({ setup: SETUP });
  });

  it('a new setup of the bootstrap file wins once over what the page stored', async () => {
    await start({ setup: SETUP });
    await firstRun();
    bundle = { identity: 'LC-PAGE', csmsUrl: 'wss://127.0.0.1:1/ocpp', password: 'own-password-1' };
    await post('/start/evtivity', { address: address(), code: CODE });
    await restart({ setup: SETUP });
    expect(lc.controller.mode.controllerMode()).toBe('evtivity');
    await lc.controller.deviceModel.setInternal({ 'lc:ownPasswords': '["an-old-one"]' });
    await restart({ setup: { id: 'two', mode: 'universal' } });
    expect(lc.controller.mode.controllerMode()).toBe('universal');
    expect(lc.controller.deviceModel.internal('lc:ownSetupEnc')).toBe('');
    // A new CSMS is never offered a password of the one before.
    expect(lc.controller.deviceModel.internal('lc:ownPasswords')).toBeUndefined();
    // Nor does the store keep it.
    expect([...lc.controller.deviceModel.stored().values()].join()).not.toContain('an-old-one');
  });
});

describe('what must not stop a controller', () => {
  it('G1 a certificate for an IPv6 address, and a CA key that opens no more', async () => {
    await start({ setup: SETUP });
    await firstRun();
    expect((await post('/start/certificate/create', { host: '[FD00:0::20]' })).status).toBe(303);
    expect(lc.controller.deviceModel.value('LocalController', 'OcppLcUrl')).toContain('[fd00::20]');
    const served = () => lc.controller.deviceModel.internal('lc:serverTlsEnc');
    const before = served();
    await restart({ setup: SETUP });
    expect((await client.send('GET', '/certificate')).body).toBeDefined();
    expect(served()).toBe(before);
    // Due, and the passphrase of the CA key is another one now.
    await lc.controller.deviceModel.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'OcppLcUrl' },
        attributeValue: 'wss://other.site.example:8443/ocpp',
      },
    ]);
    const ca = JSON.parse(lc.controller.deviceModel.internal('lc:stationCaEnc') ?? '{}') as object;
    const other = createSelfSigned({ names: ['x'], passphrase: 'another', nowMs: Date.now() });
    await lc.controller.deviceModel.setInternal({
      'lc:stationCaEnc': JSON.stringify({ ...ca, key: other.key }),
    });
    await restart({ setup: SETUP });
    client.cookie = undefined;
    await signIn();
    expect(served()).toBe(before);
    expect((await client.send('GET', '/')).body).toContain(
      'could not renew its station certificate',
    );
    // The page helps: a new CA.
    const again = { host: 'other.site.example', password: ADMIN };
    expect((await post('/certificate/create', again)).status).toBe(200);
    expect(served()).not.toBe(before);
  });

  it('G1 the admin page, its carried session and the folder of published firmware', async () => {
    const holder = createServer();
    await new Promise<void>((done) => holder.listen(0, '127.0.0.1', done));
    try {
      await start({
        setup: SETUP,
        adminPort: (holder.address() as AddressInfo).port,
        seed: { 'lc:adminSessionOnce': '{' },
      });
      expect(lc.controller.adminPort).toBeNull();
      const health = await fetch(`http://127.0.0.1:${String(lc.controller.healthPort)}/healthz`);
      // The stations are served; an update that broke the page is still taken back.
      expect(await health.json()).toMatchObject({ stationServer: true, running: false });
    } finally {
      holder.close();
    }
    const { dir, storeKey } = lc;
    await lc.stopKeepingStore();
    rmSync(join(dir, 'firmware'), { recursive: true, force: true });
    writeFileSync(join(dir, 'firmware'), 'not a folder');
    await start({ setup: SETUP, reuse: { dir, storeKey } });
    expect(await firstRun()).toBe('/start');
  });
});

describe('the end of the guide', () => {
  it('G2 a corrected CA for the same address restarts too', async () => {
    await start({ setup: SETUP });
    await firstRun();
    const url = 'wss://127.0.0.1:1/ocpp';
    const save = (ca: string) => post('/start/csms', { url, ca, trust: 'ca', anyway: '1' });
    await save(pki.lcServerCert);
    expect((await post('/start/finish', {})).headers['location']).toBe('/start/restarting');
    await restart({ setup: SETUP });
    expect((await client.send('GET', '/start/state')).body).toContain('"done":true');
    const typed = { url, ca: pki.caCert, trust: 'ca', anyway: '1', password: ADMIN };
    expect((await post('/start/csms', typed)).status).toBe(303);
    expect((await client.send('GET', '/start/state')).body).toContain('"done":false');
    expect((await client.send('GET', '/csms')).body).toContain('Applies after a restart');
    expect((await post('/start/finish', {})).headers['location']).toBe('/start/restarting');
  });

  it('G5 comes when nothing is open, also on the pages, and it never comes back', async () => {
    await start({ setup: SETUP });
    await firstRun();
    await post('/start/certificate/create', { host: 'gw.example' });
    await post('/members', { list: 'CS01' });
    await post('/csms', { url: 'wss://127.0.0.1:1/ocpp', ca: pki.caCert, password: ADMIN });
    // The new CSMS still needs the restart.
    expect((await client.send('GET', '/')).body).toContain('uses the new CSMS after a restart');
    await restart({ setup: SETUP });
    client.cookie = undefined;
    await signIn();
    await post('/members', { list: '' });
    expect((await client.send('GET', '/')).body).not.toContain('Finish the Setup');
  });

  it('G3 a name with a port or a malformed address is refused at the field', async () => {
    await start({ setup: SETUP });
    await firstRun();
    for (const host of ['lc.site.example:8443', '1.2.3.4.5']) {
      const reply = await post('/start/certificate/create', { host });
      expect([reply.status, reply.body.includes('Enter a DNS name')], host).toEqual([400, true]);
    }
    expect(lc.controller.deviceModel.internal('lc:serverTlsEnc')).toBeUndefined();
  });
});

describe('a setup code while a transaction waits', () => {
  let oldDown: boolean;
  const event = (seqNo: number, eventType: string) => ({
    eventType,
    timestamp: '2026-12-22T11:00:00.000Z',
    triggerReason: 'Authorized',
    seqNo,
    offline: true,
    transactionInfo: { transactionId: 'WAITS' },
    evse: { id: 1, connectorId: 1 },
  });
  const got = (csms: CsmsStub): string[] =>
    csms.connections.flatMap((c) => c.frames).filter((f) => f.includes('"WAITS"'));

  async function csms(down: () => boolean): Promise<CsmsStub> {
    const stub = EVTIVITY.csms({
      pki,
      stations: { CS01: STATION },
      authorize: () => (down() ? 503 : undefined),
      answer: (identity, action) => {
        if (identity === OWN_ID) return undefined;
        return action === 'BootNotification'
          ? { status: 'Accepted', interval: 300, currentTime: new Date().toISOString() }
          : {};
      },
    });
    await stub.start();
    stubs.push(stub);
    return stub;
  }
  async function station(): Promise<(action: string, payload: unknown) => Promise<void>> {
    const cs = await connectStation({
      port: lc.controller.stationPort,
      id: 'CS01',
      ca: pki.caCert,
      password: STATION,
    });
    if (!cs.ok) throw new Error(`the station did not connect: ${JSON.stringify(cs)}`);
    let n = 0;
    return async (action, payload) => {
      const id = `m${String(++n)}`;
      cs.socket.send(JSON.stringify([2, id, action, payload]));
      await waitFor(() => cs.frames.some((f) => f.includes(`"${id}"`)), `the reply to ${action}`);
    };
  }
  /** A controller of the first CSMS with one event it has not got, and an RFID card it knows. */
  async function waiting(): Promise<CsmsStub> {
    oldDown = false;
    const first = await csms(() => oldDown);
    await start({ setup: SETUP });
    await firstRun();
    bundle = { identity: OWN_ID, csmsUrl: first.url, password: 'own-password-1' };
    await post('/start/evtivity', { address: address(), code: CODE });
    await restart({ setup: SETUP });
    await first.waitForConnection(OWN_ID);
    await lc.controller.memberList.replace(['CS01']);
    await (
      await station()
    )('BootNotification', {
      reason: 'PowerUp',
      chargingStation: { model: 'M', vendorName: 'V' },
    });
    await lc.controller.store.putAuthCache({
      idToken: '04A1:ISO14443',
      idTokenInfo: '{"status":"Accepted"}',
      expiresAt: null,
    });
    oldDown = true;
    for (const c of first.connections) c.socket.terminate();
    await new Promise((r) => setTimeout(r, 200));
    await (
      await station()
    )('TransactionEvent', event(0, 'Started'));
    expect(await lc.controller.store.queueDepth()).toBe(1);
    return first;
  }
  const newCode = () => post('/mode/evtivity', { address: address(), code: CODE, password: ADMIN });

  it('G6 the page says that the restart waits for the stations that charge', async () => {
    await waiting();
    bundle = { identity: OWN_ID, csmsUrl: 'wss://127.0.0.1:1/ocpp', password: 'own-password-2' };
    await newCode();
    expect((await client.send('GET', '/start/state')).body).toContain('1 station charges now');
    await new Promise((r) => setTimeout(r, 700));
    expect(lc.stops).toEqual([]);
  });

  it('for another CSMS keeps it from the new one, also what comes before the restart', async () => {
    const first = await waiting();
    const second = await csms(() => false);
    bundle = { identity: OWN_ID, csmsUrl: second.url, password: 'own-password-2' };
    expect((await newCode()).status).toBe(200);
    await (
      await station()
    )('TransactionEvent', event(1, 'Ended'));
    await restart({ setup: SETUP });
    await second.waitForConnection(OWN_ID);
    await (
      await station()
    )('Heartbeat', {});
    // The new CSMS never hears of them. The operator finds them on the page.
    expect(await lc.controller.store.heldSummary()).toEqual([]);
    expect(await lc.controller.store.formerSummary()).toMatchObject([
      { stationId: 'CS01', count: 2 },
    ]);
    expect(got(second)).toEqual([]);
    expect(got(first)).toEqual([]);
    expect(await lc.controller.store.getAuthCache('04A1:ISO14443')).toBeNull();
    client.cookie = undefined;
    await signIn();
    expect((await client.send('GET', '/held')).body).toContain('2 waiting');
  });

  it('for the same CSMS and controller keeps everything and delivers it', async () => {
    const first = await waiting();
    bundle = { identity: OWN_ID, csmsUrl: first.url, password: 'own-password-2' };
    expect((await newCode()).status).toBe(200);
    oldDown = false;
    await restart({ setup: SETUP });
    await station();
    await waitFor(() => got(first).length === 1, 'the waiting event');
    expect(await lc.controller.store.heldSummary()).toEqual([]);
    expect(await lc.controller.store.getAuthCache('04A1:ISO14443')).not.toBeNull();
  });
});
