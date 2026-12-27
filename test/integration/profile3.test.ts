// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Security profile 3 through the LC (plan Task 2.6): a station with a client certificate signed
// by the station CA connects to the LC (LC.081) and the LC opens the CSMS socket on the station's
// path with its own client certificate (LC.082). The stub CSMS stands in for the LC.083
// membership check: it accepts the LC certificate only for the stations it lists. Every test runs
// in both modes (owner requirement), but the one about the own connection.

import { X509Certificate } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { AdminClient, type AdminReply } from '../../src/testing/admin-client.js';
import type { CsmsStub } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { MODES, OWN_ID, UNIVERSAL } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const CLUSTER = new Set(['CS01', 'CS02']);
describe.each(MODES)('$name mode', (mode) => {
  let pki: TestPki;
  let stub: CsmsStub;
  let lc: TestController | undefined;

  beforeAll(async () => {
    pki = createTestPki();
    stub = mode.csms({
      pki,
      stations: {},
      authorize: (identity, authorization, certCn) => {
        if (certCn !== OWN_ID) return 401;
        if (authorization !== undefined) return 400;
        return (mode.sources.ownConnection && identity === OWN_ID) || CLUSTER.has(identity)
          ? null
          : 401;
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

  async function start(members: string[]): Promise<TestController> {
    lc = await mode.start(stub, { pki, members, profile: 3 });
    return lc;
  }

  describe('profile 3 members (LC.081, LC.082)', () => {
    it('LC.081 accepts a station certificate and LC.082 opens the CSMS socket with the LC certificate', async () => {
      await start(['CS01']);
      const cs = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id: 'CS01',
        ca: pki.caCert,
        cert: pki.station('CS01'),
      });
      expect(cs.ok).toBe(true);
      const conn = await stub.waitForConnection('CS01');
      expect(conn.path).toBe('/ocpp/CS01');
      expect(conn.clientCertCn).toBe('LC01');
      expect(conn.authorization).toBeUndefined();
      expect(await lc?.controller.store.getCredential('CS01')).toBeNull();
    });

    // EVtivity mode only: Universal mode opens no own connection.
    it.runIf(mode.sources.ownConnection)(
      'the own connection uses the LC certificate too',
      async () => {
        await start([]);
        expect(stub.connection(OWN_ID)?.clientCertCn).toBe(OWN_ID);
      },
    );

    // EVtivity mode: the CSMS sets the CSO name with SetVariables on the own connection.
    it.runIf(mode.sources.ownConnection)(
      'A00.FR.404 the CSO name the CSMS sets refuses another O, and a change closes the open connections it no longer admits',
      async () => {
        await start(['CS01', 'CS02']);
        const set = (value: string) =>
          lc?.controller.deviceModel.set([
            {
              component: { name: 'EVtivityLocalController' },
              variable: { name: 'StationCertificateOrganization' },
              attributeValue: value,
            },
          ]);
        const port = lc?.controller.stationPort ?? 0;
        const connect = (id: string, cert: { cert: string; key: string }) =>
          connectStation({ port, id, ca: pki.caCert, cert });
        // Off by default: another O is admitted.
        const other = await connect(
          'CS02',
          pki.stationWith('other-o-ev', { cn: 'CS02', org: 'Other CSO' }),
        );
        if (!other.ok) throw new Error('CS02 not admitted while the check is off');
        const gone = new Promise<number>((resolve) => other.socket.once('close', resolve));
        expect((await set('EVtivity Test'))?.[0]?.attributeStatus).toBe('Accepted');
        expect(await gone).toBe(1008);
        expect(
          await connect('CS02', pki.stationWith('other-o-ev', { cn: 'CS02', org: 'Other CSO' })),
        ).toMatchObject({ ok: false, status: 401 });
        expect((await connect('CS01', pki.station('CS01'))).ok).toBe(true);
        expect((await set('x'.repeat(65)))?.[0]?.attributeStatus).toBe('Rejected');
      },
    );

    it('passes a CSMS refusal of the LC certificate for a station outside its cluster on (401)', async () => {
      await start(['CS09']);
      const result = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id: 'CS09',
        ca: pki.caCert,
        cert: pki.station('CS09'),
      });
      expect(result).toMatchObject({ ok: false, status: 401 });
    });

    it('refuses a station certificate from another CA (401) without opening a CSMS socket', async () => {
      await start(['CS02']);
      const before = stub.connections.length;
      const result = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id: 'CS02',
        ca: pki.caCert,
        cert: pki.rogueStation('CS02'),
      });
      expect(result).toMatchObject({ ok: false, status: 401 });
      expect(stub.connections.length).toBe(before);
    });
  });
});

// Profile 3 set up on the admin page alone (the design plan):
// no station client CA and no controller client certificate in the bootstrap. Universal mode
// only: EVtivity mode keeps them in the bootstrap file.
describe('Universal mode: profile 3 members set up on the admin page', () => {
  const PASSWORD = 'a-long-admin-password-1';
  const PROFILE2_PASSWORD = 'cs02-station-password';
  let pki: TestPki;
  let stub: CsmsStub;
  let lc: TestController | undefined;
  let client: AdminClient;

  beforeAll(async () => {
    pki = createTestPki();
    stub = UNIVERSAL.csms({
      pki,
      stations: { CS02: PROFILE2_PASSWORD, CS01: 'cs01-password' },
      // The CSMS takes the controller certificate for its stations (LC.083) and passwords as usual.
      authorize: (identity, authorization, certCn) =>
        certCn === OWN_ID && authorization === undefined && identity.startsWith('CS')
          ? null
          : undefined,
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

  /** The page's edit counter, which every Certificate form carries. */
  async function version(): Promise<string> {
    const page = await client.send('GET', '/certificate');
    return /name="version" value="([0-9a-f]+)"/.exec(page.body)?.[1] ?? 'missing';
  }

  async function post(path: string, form: Record<string, string>): Promise<AdminReply> {
    const csrf = await client.csrf('/certificate');
    const v = await version();
    return client.send('POST', path, { csrf, password: PASSWORD, version: v, ...form });
  }

  /** A Universal mode controller with CS01 to CS03 listed and CS01, CS03 on profile 3. */
  async function start(
    o: { clientCertificate?: boolean; seed?: Record<string, string>; members?: boolean } = {},
  ): Promise<TestController> {
    lc = await startTestController({
      pki,
      mode: 'universal',
      admin: true,
      csmsUrl: stub.url,
      profile3FromAdmin: true,
      ...(o.seed === undefined ? {} : { seed: o.seed }),
    });
    client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    const code = readFileSync(join(lc.dir, 'admin-first-run-code'), 'utf8').trim();
    expect((await client.send('POST', '/setup', { code, password: PASSWORD })).status).toBe(303);
    expect(
      (await client.send('POST', '/sign-in', { user: 'admin', password: PASSWORD })).status,
    ).toBe(303);
    if (o.members === false) return lc;
    const csrf = await client.csrf('/members');
    expect(
      (
        await client.send('POST', '/members', {
          csrf,
          list: 'CS01\nCS02\nCS03',
          profile3: 'CS01\nCS03',
          password: PASSWORD,
        })
      ).status,
    ).toBe(200);
    expect((await post('/certificate/client-ca', { ca: pki.caCert })).status).toBe(200);
    if (o.clientCertificate !== false) {
      expect(
        (
          await post('/certificate/client', {
            cert: pki.lcClientCert,
            key: pki.lcClientKey,
            passphrase: '',
          })
        ).status,
      ).toBe(200);
    }
    return lc;
  }

  const connect = (id: string, cert?: { cert: string; key: string }, password?: string) =>
    connectStation({
      port: lc?.controller.stationPort ?? 0,
      id,
      ca: pki.caCert,
      ...(cert === undefined ? {} : { cert }),
      ...(password === undefined ? {} : { password }),
    });

  const closed = (socket: WebSocket): Promise<number> =>
    new Promise((resolve) => {
      if (socket.readyState === socket.CLOSED) resolve(1006);
      else
        socket.once('close', (code) => {
          resolve(code);
        });
    });

  it('LC.081 and LC.082 admit a profile 3 member with the uploaded CA and relay it with the uploaded controller certificate, beside a profile 2 member', async () => {
    await start();
    const cs01 = await connect('CS01', pki.station('CS01'));
    expect(cs01.ok).toBe(true);
    const upstream = await stub.waitForConnection('CS01');
    expect(upstream.path).toBe('/ocpp/CS01');
    expect(upstream.clientCertCn).toBe(OWN_ID);
    expect(upstream.authorization).toBeUndefined();
    const cs02 = await connect('CS02', undefined, PROFILE2_PASSWORD);
    expect(cs02.ok).toBe(true);
    expect((await stub.waitForConnection('CS02')).authorization).toBeDefined();
    const audit = (await lc?.controller.store.listAudit(50)) ?? [];
    expect(audit.map((r) => r.event)).toEqual(
      expect.arrayContaining(['client_ca_changed', 'controller_client_changed']),
    );
    const page = await client.send('GET', '/certificate');
    expect(page.body).toContain('Test CSMS Root CA');
    expect(page.body).not.toContain('PRIVATE KEY');
  });

  it('refuses an expired, a not yet valid, another CA, a CN mismatch and a server-only certificate (401)', async () => {
    await start();
    const before = stub.connections.length;
    const refused = [
      pki.stationWith('expired', { cn: 'CS01', validity: 'expired' }),
      pki.stationWith('future', { cn: 'CS01', validity: 'future' }),
      pki.rogueStation('CS01'),
      pki.station('CS03'),
      pki.stationWith('server', { cn: 'CS01', serverAuthOnly: true }),
    ];
    for (const cert of refused) {
      expect(await connect('CS01', cert)).toMatchObject({ ok: false, status: 401 });
    }
    expect(stub.connections.length).toBe(before);
    // The Status page counts them (the A00.FR.408 security event's stand-in).
    const status = await client.send('GET', '/');
    expect(status.body).toMatch(/Refused certificates<\/th><td>5, last [^<]+: certificate/);
  });

  it('review L2: admits a member certificate issued by an intermediate the station sends, chained to the uploaded root', async () => {
    await start();
    const cs01 = await connect('CS01', pki.intermediateStation('CS01'));
    expect(cs01.ok).toBe(true);
    expect((await stub.waitForConnection('CS01')).clientCertCn).toBe(OWN_ID);
  });

  it.each(['TLSv1.2', 'TLSv1.3'] as const)(
    'security review L3: %s connections do the full handshake, so the station sends its chain every time',
    async (maxVersion) => {
      await start();
      const { cert, key } = pki.intermediateStation('CS01');
      const options = {
        ...{ port: lc?.controller.stationPort ?? 0, host: '127.0.0.1', servername: 'localhost' },
        ...{ ca: pki.caCert, cert, key, maxVersion },
      };
      const reused = (session?: Buffer): Promise<{ session: Buffer | undefined; is: boolean }> =>
        new Promise((resolve, reject) => {
          const socket = tls.connect({ ...options, ...(session && { session }) }, () => {
            let latest = socket.getSession();
            socket.on('session', (s) => (latest = s));
            // An answer from the server proves that its tickets, if any, arrived too.
            socket.once('data', () => {
              resolve({ session: latest, is: socket.isSessionReused() });
              socket.destroy();
            });
            socket.write('GET /none HTTP/1.1\r\nHost: localhost\r\n\r\n');
          });
          socket.on('error', reject);
        });
      const first = await reused();
      expect((await reused(first.session)).is).toBe(false);
    },
  );

  it("a CA change closes a member whose chain the new CA's pathLenConstraint forbids", async () => {
    await start();
    const cs01 = await connect('CS01', pki.intermediateStation('CS01'));
    if (!cs01.ok) throw new Error('CS01 not admitted');
    const cs03 = await connect('CS03', pki.station('CS03'));
    if (!cs03.ok) throw new Error('CS03 not admitted');
    const gone = closed(cs01.socket);
    // The same root key and subject, now with pathlen 0: no intermediate may sit below it.
    expect((await post('/certificate/client-ca', { ca: pki.rootPathLenZeroCert })).status).toBe(
      200,
    );
    expect(await gone).toBe(1008);
    expect(cs03.socket.readyState).toBe(cs03.socket.OPEN);
    expect(await connect('CS01', pki.intermediateStation('CS01'))).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it('review M1: a removed CA closes a profile 2 member admitted on its certificate beside a password', async () => {
    await start();
    const cs02 = await connect('CS02', pki.station('CS02'), PROFILE2_PASSWORD);
    if (!cs02.ok) throw new Error('CS02 not admitted');
    const gone = closed(cs02.socket);
    expect((await post('/certificate/client-ca/remove', { confirm: '1' })).status).toBe(200);
    expect(await gone).toBe(1008);
  });

  it('D2: a profile 3 member offering a password is refused, with or without a bad certificate', async () => {
    await start();
    expect(await connect('CS01', undefined, 'cs01-password')).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(await connect('CS01', pki.rogueStation('CS01'), 'cs01-password')).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it('D3 and D4: a CSO name mismatch and a denied fingerprint are refused, and a denial closes the open connection', async () => {
    await start();
    const cs01 = await connect('CS01', pki.station('CS01'));
    if (!cs01.ok) throw new Error('CS01 not admitted');
    const fingerprint = new X509Certificate(pki.station('CS01').cert).fingerprint256;
    const gone = closed(cs01.socket);
    expect((await post('/certificate/rules', { cso: '', denied: fingerprint })).status).toBe(200);
    expect(await gone).toBe(1008);
    expect(await connect('CS01', pki.station('CS01'))).toMatchObject({ ok: false, status: 401 });
    expect((await post('/certificate/rules', { cso: 'EVtivity Test', denied: '' })).status).toBe(
      200,
    );
    expect(
      await connect('CS03', pki.stationWith('other-o', { cn: 'CS03', org: 'Other CSO' })),
    ).toMatchObject({
      ok: false,
      status: 401,
    });
    expect((await connect('CS03', pki.station('CS03'))).ok).toBe(true);
  });

  it('a replaced CA closes the connections it no longer admits and admits the new CA only', async () => {
    await start();
    const cs01 = await connect('CS01', pki.station('CS01'));
    if (!cs01.ok) throw new Error('CS01 not admitted');
    const cs02 = await connect('CS02', undefined, PROFILE2_PASSWORD);
    if (!cs02.ok) throw new Error('CS02 not admitted');
    const gone = closed(cs01.socket);
    expect((await post('/certificate/client-ca', { ca: pki.rogueCaCert })).status).toBe(200);
    expect(await gone).toBe(1008);
    // The profile 2 member signed in with its password stays.
    expect(cs02.socket.readyState).toBe(cs02.socket.OPEN);
    expect(await connect('CS01', pki.station('CS01'))).toMatchObject({ ok: false, status: 401 });
    expect((await connect('CS01', pki.rogueStation('CS01'))).ok).toBe(true);
  });

  it('a removed CA closes profile 3 connections and refuses them until a CA is uploaded again', async () => {
    await start();
    const cs01 = await connect('CS01', pki.station('CS01'));
    if (!cs01.ok) throw new Error('CS01 not admitted');
    const gone = closed(cs01.socket);
    expect((await post('/certificate/client-ca/remove', { confirm: '1' })).status).toBe(200);
    expect(await gone).toBe(1008);
    expect(await connect('CS01', pki.station('CS01'))).toMatchObject({ ok: false, status: 401 });
  });

  it('P6: without a controller client certificate a profile 3 member waits (503)', async () => {
    await start({ clientCertificate: false });
    expect(await connect('CS01', pki.station('CS01'))).toMatchObject({ ok: false, status: 503 });
  });

  it('a Certificate form opened before the last change is refused (two uploads at once)', async () => {
    await start();
    const stale = await version();
    expect((await post('/certificate/rules', { cso: '', denied: '' })).status).toBe(200);
    expect(
      (await post('/certificate/client-ca', { ca: pki.rogueCaCert, version: stale })).status,
    ).toBe(400);
    expect(
      (
        await post('/certificate/client', {
          cert: pki.lcClientCert,
          key: pki.lcClientKey,
          passphrase: '',
          version: stale,
        })
      ).status,
    ).toBe(400);
    // A profile 3 list change on the Members page makes an open Certificate form stale too.
    const before = await version();
    const csrf = await client.csrf('/members');
    expect(
      (
        await client.send('POST', '/members', {
          csrf,
          list: 'CS01\nCS02\nCS03',
          profile3: 'CS01',
          password: PASSWORD,
        })
      ).status,
    ).toBe(200);
    expect(
      (await post('/certificate/rules', { cso: '', denied: '', version: before })).status,
    ).toBe(400);
    expect((await connect('CS01', pki.station('CS01'))).ok).toBe(true);
    // The test PKI's certificates live 2 days: the Status page warns of their expiry (30 days).
    const status = await client.send('GET', '/');
    expect(status.body).toMatch(
      /station client CA expires [^;]+; controller client certificate expires/,
    );
  });

  it('a session alone cannot move a member off profile 3: the list change needs the password (security check)', async () => {
    await start();
    const csrf = await client.csrf('/members');
    const members = { csrf, list: 'CS01\nCS02\nCS03' };
    expect((await client.send('POST', '/members', { ...members, profile3: 'CS03' })).status).toBe(
      400,
    );
    expect(
      (
        await client.send('POST', '/members', {
          ...members,
          profile3: 'CS03',
          password: 'wrong-password-123',
        })
      ).status,
    ).toBe(400);
    expect(await connect('CS01', undefined, 'cs01-password')).toMatchObject({
      ok: false,
      status: 401,
    });
    const events = ((await lc?.controller.store.listAudit(50)) ?? []).map((r) => r.event);
    expect(events).toContain('members_profile3_refused');
    // The same list saves without the password; a change with it applies.
    expect(
      (await client.send('POST', '/members', { ...members, profile3: 'CS03\nCS01' })).status,
    ).toBe(200);
    expect(
      (await client.send('POST', '/members', { ...members, profile3: 'CS03', password: PASSWORD }))
        .status,
    ).toBe(200);
    expect((await connect('CS01', undefined, 'cs01-password')).ok).toBe(true);
  });

  it('while the profile 3 settings fail closed, saving the shown list unchanged still needs the password (security check)', async () => {
    // Unreadable certificate rules: the gate compares with the enforced state, not the page.
    await start({
      seed: { 'lc:profile3Members': '["CS01"]', 'lc:memberCertRules': '{' },
      members: false,
    });
    const csrf = await client.csrf('/members');
    expect((await client.send('GET', '/members')).body).toContain('>CS01</textarea>');
    const save = { csrf, list: 'CS01\nCS02', profile3: 'CS01' };
    expect((await client.send('POST', '/members', save)).status).toBe(400);
    const events = ((await lc?.controller.store.listAudit(50)) ?? []).map((r) => r.event);
    expect(events).toContain('members_profile3_refused');
    expect(lc?.controller.memberList.list()).toEqual([]);
    expect((await client.send('POST', '/members', { ...save, password: PASSWORD })).status).toBe(
      200,
    );
  });

  it('while the stored profile list is unreadable (every member profile 3), saving the shown empty list needs the password', async () => {
    await start({ seed: { 'lc:profile3Members': '[1]' }, members: false });
    const csrf = await client.csrf('/members');
    const save = { csrf, list: 'CS01\nCS02', profile3: '' };
    expect((await client.send('POST', '/members', save)).status).toBe(400);
    expect(lc?.controller.memberList.list()).toEqual([]);
  });

  it('every stored trust setting survives a controller restart: the client CA, the controller client certificate, the rules, the deny list and the member profiles', async () => {
    const first = await start();
    const denied = pki.stationWith('denied', { cn: 'CS01' });
    const fingerprint = new X509Certificate(denied.cert).fingerprint256;
    expect(
      (await post('/certificate/rules', { cso: 'EVtivity Test', denied: fingerprint })).status,
    ).toBe(200);
    await first.stopKeepingStore();
    lc = await startTestController({
      pki,
      mode: 'universal',
      admin: true,
      csmsUrl: stub.url,
      profile3FromAdmin: true,
      reuse: { dir: first.dir, storeKey: first.storeKey },
    });
    client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
    expect(
      (await client.send('POST', '/sign-in', { user: 'admin', password: PASSWORD })).status,
    ).toBe(303);
    const before = stub.connections.length;
    // The client CA and the controller client certificate.
    const cs01 = await connect('CS01', pki.station('CS01'));
    expect(cs01.ok).toBe(true);
    expect((await stub.waitForConnection('CS01')).clientCertCn).toBe(OWN_ID);
    // The deny list and the CSO name rule.
    expect(await connect('CS01', denied)).toMatchObject({ ok: false, status: 401 });
    expect(
      await connect('CS03', pki.stationWith('other-o', { cn: 'CS03', org: 'Other CSO' })),
    ).toMatchObject({ ok: false, status: 401 });
    // The member profiles: CS03 stays on profile 3, CS02 on profile 2.
    expect(await connect('CS03', undefined, 'cs03-password')).toMatchObject({
      ok: false,
      status: 401,
    });
    expect((await connect('CS02', undefined, PROFILE2_PASSWORD)).ok).toBe(true);
    expect(stub.connections.length).toBe(before + 2);
    const page = await client.send('GET', '/certificate');
    expect(page.body).toContain('Test CSMS Root CA');
    expect(page.body).toContain(fingerprint);
  });

  it('every profile 3 change needs the admin password and is audited', async () => {
    await start();
    const csrf = await client.csrf('/certificate');
    const wrong = await client.send('POST', '/certificate/client-ca', {
      csrf,
      password: 'wrong-password-123',
      ca: pki.rogueCaCert,
    });
    expect(wrong.status).toBe(400);
    expect((await connect('CS01', pki.station('CS01'))).ok).toBe(true);
    const events = ((await lc?.controller.store.listAudit(50)) ?? []).map((r) => r.event);
    expect(events).toContain('certificate_client-ca_refused');
  });
});
