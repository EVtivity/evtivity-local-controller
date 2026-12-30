// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// EVtivity mode: the CSMS installs a client certificate and its next root on the controller, and its
// members keep their connections through all of it (safety rules S15, S16, S18 and S19 of package 7).

import { X509Certificate, generateKeyPairSync } from 'node:crypto';
import { rmSync } from 'node:fs';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type WebSocket from 'ws';
import { hashPassword } from '../../src/credentials-cache/index.js';
import { createCsr } from '../../src/lib/csr.js';
import { CSMS_TRUST_COPY_KEY, CSMS_TRUST_KEY, OUTDATED_LIST } from '../../src/lib/station-trust.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import {
  waitFor,
  waitForValue,
  type CsmsStub,
  type StubConnection,
} from '../../src/testing/csms-stub.js';
import { EVTIVITY, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { callMember } from '../../src/testing/third-party-csms.js';

const PASSWORD = 'first-password-01';
const VENDOR = 'com.evtivity.lc';
const SHOWS = `Basic ${Buffer.from('CS02:member-password-2').toString('base64')}`;

let pki: TestPki;
let csms: CsmsStub;
let lc: TestController | undefined;
let requests: string[];
/** Security profile of CS02, which shows a certificate whenever it is asked, and its certificate. */
let asks: { profile: 2 | 3; certificate: string | null };
/** What the CSMS lets the controller itself in with. */
let accepts: { password: boolean; certificate: boolean };

beforeEach(async () => {
  pki = createTestPki();
  requests = [];
  accepts = { password: true, certificate: true };
  asks = { profile: 3, certificate: null };
  csms = EVTIVITY.csms({
    pki,
    stations: { CS01: 'member-password-1' },
    authorize: (id, authorization, certCn, named) => {
      if (id === 'CS02' && asks.certificate !== null) {
        // As the CSMS: the password counts on profile 2, the certificate on profile 3.
        const right =
          asks.profile === 2
            ? authorization === SHOWS
            : certCn === OWN_ID && named === asks.certificate;
        return right ? null : 401;
      }
      if (id !== OWN_ID) return certCn === OWN_ID ? null : undefined;
      if (certCn !== undefined) return certCn === OWN_ID && accepts.certificate ? null : 401;
      return authorization !== undefined && accepts.password ? null : 401;
    },
    answer: (_id, action, payload) => {
      if (action === 'SignCertificate' && payload['customData'] === undefined) {
        requests.push(String(payload['csr']));
      }
      return undefined;
    },
  });
  await csms.start();
  await start();
});
afterEach(async () => {
  await lc?.stop();
  lc = undefined;
  await csms.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

async function start(o: { profile3FromAdmin?: boolean } = {}): Promise<void> {
  lc = await startTestController({
    pki,
    csmsUrl: csms.url,
    mode: 'evtivity',
    password: PASSWORD,
    members: ['CS01', 'CS02'],
    ...o,
  });
  await csms.waitForConnection(OWN_ID);
}

const own = (): StubConnection[] => csms.connections.filter((c) => c.identity === OWN_ID);
const call = async (
  action: string,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> => {
  const reply = await callMember(await csms.waitForConnection(OWN_ID), action, payload);
  return reply[2] as Record<string, unknown>;
};
const vendor = (messageId: string, data?: unknown) =>
  call('DataTransfer', { vendorId: VENDOR, messageId, ...(data === undefined ? {} : { data }) });
const install = (certificate: string) =>
  call('InstallCertificate', { certificateType: 'CSMSRootCertificate', certificate });
const profile = () => lc?.controller.deviceModel.value('SecurityCtrlr', 'SecurityProfile');
const connect = (id: string, o: { password?: string; cert?: { cert: string; key: string } }) =>
  connectStation({ port: lc?.controller.stationPort ?? 0, id, ca: pki.caCert, ...o });

/** The CSMS asks for a request and signs it with its authority. */
async function certificate(): Promise<Record<string, unknown>> {
  const before = requests.length;
  await call('TriggerMessage', { requestedMessage: 'SignChargingStationCertificate' });
  await waitFor(() => requests.length > before, 'a certificate request');
  const certificateChain = pki.signCsr(requests.at(-1) ?? '', {
    ca: 'rogue',
    extensions: 'extendedKeyUsage=clientAuth',
  });
  return call('CertificateSigned', {
    certificateChain,
    certificateType: 'ChargingStationCertificate',
  });
}

describe('the client certificate of the controller', () => {
  it('is installed and renewed while its members stay connected', async () => {
    const member = await connect('CS01', { password: 'member-password-1' });
    if (!member.ok) throw new Error('CS01 not admitted');
    const relayed = await csms.waitForConnection('CS01');
    // Without the root of the authority it cannot check the certificate (A02.FR.06).
    expect(await certificate()).toMatchObject({ status: 'Rejected' });
    expect(await install(pki.rogueCaCert)).toEqual({ status: 'Accepted' });
    expect(await vendor('UseCertificate')).toEqual({ status: 'Rejected' });
    expect(await certificate()).toEqual({ status: 'Accepted' });
    expect([own().length, profile()]).toEqual([1, '2']);

    expect(await vendor('UseCertificate')).toEqual({ status: 'Accepted' });
    await waitFor(() => own().length === 2, 'the connection with the certificate', 20_000);
    expect(own()[1]?.clientCertCn).toBe(OWN_ID);
    expect(own()[1]?.authorization).toBeUndefined();
    await waitFor(() => profile() === '3', 'security profile 3');

    const first = own()[1]?.socket;
    expect(await certificate()).toEqual({ status: 'Accepted' });
    await waitFor(() => own().length === 3, 'the connection with the renewed one', 20_000);
    expect(first?.readyState).not.toBe(first?.OPEN);
    // The same two sockets as at the start.
    expect([member.socket.readyState, relayed.socket.readyState]).toEqual([1, 1]);
    expect(csms.connections.filter((c) => c.identity === 'CS01')).toHaveLength(1);
  }, 60_000);

  it('goes back to the password when the CSMS refuses the certificate', async () => {
    accepts.certificate = false;
    await install(pki.rogueCaCert);
    await certificate();
    await vendor('UseCertificate');
    await waitFor(() => own().length === 2, 'the connection with the password', 30_000);
    expect(own()[1]?.authorization).toBeDefined();
    expect(csms.refused).toEqual([{ identity: OWN_ID, status: 401 }]);
    expect(profile()).toBe('2');
  }, 60_000);
});

describe('the next root of the CSMS', () => {
  it('brings the controller and its members back after the server certificate changed', async () => {
    const member = await connect('CS01', { password: 'member-password-1' });
    if (!member.ok) throw new Error('CS01 not admitted');
    await csms.waitForConnection('CS01');
    expect(await install(pki.rogueCaCert)).toEqual({ status: 'Accepted' });
    const ids = await call('GetInstalledCertificateIds', {
      certificateType: ['CSMSRootCertificate'],
    });
    expect(ids['certificateHashDataChain']).toHaveLength(2);
    csms.changeCertificate(pki.rogueCsms());
    await waitFor(
      () => csms.connection(OWN_ID) !== undefined && csms.connection('CS01') !== undefined,
      'both connections',
      30_000,
    );
    expect(member.socket.readyState).toBe(1);
    // The connection goes by it now, so it stays.
    const chain = ids['certificateHashDataChain'] as { certificateHashData: unknown }[];
    const [, next] = chain;
    expect(
      await call('DeleteCertificate', { certificateHashData: next?.certificateHashData }),
    ).toEqual({ status: 'Failed' });
  }, 60_000);

  it('would not come back without it', async () => {
    csms.changeCertificate(pki.rogueCsms());
    await waitFor(() => lc?.controller.own.problem() !== null, 'a refused server', 30_000);
    expect(csms.connection(OWN_ID)).toBeUndefined();
  }, 60_000);
});

describe('the certificates of the members', () => {
  const list = (o: Record<string, unknown> = {}) =>
    vendor('StationTrust', {
      schemaVersion: 1,
      authorities: [pki.rogueCaCert],
      chain: [],
      names: [],
      revoked: [],
      blocked: [],
      ...o,
    });

  const send = (socket: WebSocket, eventType: string, seqNo: number): void => {
    socket.send(
      JSON.stringify([
        2,
        `t${String(seqNo)}`,
        'TransactionEvent',
        {
          eventType,
          timestamp: new Date().toISOString(),
          triggerReason: eventType === 'Started' ? 'Authorized' : 'StopAuthorized',
          seqNo,
          transactionInfo: { transactionId: 'tx-1', chargingState: 'Charging' },
          evse: { id: 1, connectorId: 1 },
        },
      ]),
    );
  };
  /** The controller signs in with its own certificate, which carries a member on profile 3. */
  async function ready(): Promise<void> {
    await install(pki.rogueCaCert);
    await certificate();
    await vendor('UseCertificate');
    await waitFor(() => profile() === '3', 'security profile 3', 20_000);
  }

  it('count by the authorities of the CSMS, and the CSMS learns which one it is', async () => {
    await ready();
    const cert = pki.rogueStation('CS02');
    const fingerprint = new X509Certificate(cert.cert).fingerprint256;
    expect(await connect('CS02', { cert })).toMatchObject({ ok: false, status: 401 });
    expect(await list()).toEqual({ status: 'Accepted' });
    const member = await connect('CS02', { cert });
    if (!member.ok) throw new Error('CS02 not admitted');
    const relayed = await csms.waitForConnection('CS02');
    expect([relayed.clientCertCn, relayed.memberCertificate]).toEqual([OWN_ID, fingerprint]);

    // A car charges: the revoked certificate ends the connection only after it.
    send(member.socket, 'Started', 0);
    await waitFor(() => relayed.frames.some((f) => f.includes('Started')), 'the session');
    let closed = 0;
    member.socket.once('close', (code: number) => (closed = code));
    expect(await list({ revoked: [fingerprint] })).toEqual({ status: 'Accepted' });
    expect(closed).toBe(0);
    send(member.socket, 'Ended', 1);
    await waitFor(() => closed !== 0, 'the end of the connection');
    expect(closed).toBe(1008);
    expect(await connect('CS02', { cert })).toMatchObject({ ok: false, status: 401 });
  }, 60_000);

  it('count by an authority below a root the controller got no trust in', async () => {
    // The bootstrap file of the other tests names this root as a station client CA.
    await lc?.stop();
    await waitFor(() => csms.connection(OWN_ID) === undefined, 'the end of the controller');
    await start({ profile3FromAdmin: true });
    await ready();
    expect(await list({ authorities: [pki.intermediateCaCert], chain: [pki.caCert] })).toEqual({
      status: 'Accepted',
    });
    expect(await connect('CS02', { cert: pki.intermediateStation('CS02') })).toMatchObject({
      ok: true,
    });
    // Another authority below the same root, and the root itself, sign nobody in.
    for (const cert of [pki.sisterStation('CS02'), pki.station('CS02')]) {
      expect(await connect('CS02', { cert })).toMatchObject({ ok: false, status: 401 });
    }
  }, 60_000);

  it('count under both names after a renewal with the other one', async () => {
    await ready();
    await list({ names: [{ stationId: 'CS02', names: ['CS02', 'SN-77'] }] });
    for (const name of ['CS02', 'SN-77']) {
      expect(await connect('CS02', { cert: pki.rogueStation(name) })).toMatchObject({ ok: true });
    }
    await list({ names: [{ stationId: 'CS02', names: ['SN-77'] }] });
    expect(await connect('CS02', { cert: pki.rogueStation('CS02') })).toMatchObject({ ok: false });
  }, 60_000);

  it('a blocked charger is out at once, also while the CSMS is away', async () => {
    await ready();
    await list();
    const cert = pki.rogueStation('CS02');
    const member = await connect('CS02', { cert });
    if (!member.ok) throw new Error('CS02 not admitted');
    let closed = false;
    member.socket.once('close', () => (closed = true));
    // Nobody asked for a car to be spared here.
    const relayed = await csms.waitForConnection('CS02');
    send(member.socket, 'Started', 0);
    await waitFor(() => relayed.frames.some((f) => f.includes('Started')), 'the session');
    await list({ blocked: ['CS02'] });
    await waitFor(() => closed, 'the end of the blocked charger');
    await csms.stop();
    expect(await connect('CS02', { cert })).toMatchObject({ ok: false });
    expect(await connect('CS01', { cert: pki.rogueStation('CS01') })).toMatchObject({ ok: true });
  }, 60_000);

  it('nor their passwords let a blocked charger in, whatever becomes of the list (S28)', async () => {
    await ready();
    const cert = pki.rogueStation('CS02');
    const password = 'member-password-1';
    /** How CS01 (blocked) comes in with each, and CS02 with its certificate. */
    const ways = async () => {
      const results = [
        await connect('CS01', { password }),
        await connect('CS01', { cert: pki.rogueStation('CS01') }),
        await connect('CS02', { cert }),
      ];
      for (const r of results) if (r.ok) r.socket.terminate();
      return results.map((r) => r.ok);
    };
    await list();
    expect(await ways()).toEqual([true, true, true]);
    // The certificate ended the cached password; this one is cached again.
    expect((await connect('CS01', { password })).ok).toBe(true);
    const cached = () => lc?.controller.store.getCredential('CS01') ?? Promise.resolve(null);
    await waitForCredential(async () => (await cached()) != null);
    await list({ blocked: ['CS01'] });
    await waitForCredential(async () => (await cached()) == null);
    expect(await ways()).toEqual([false, false, true]);

    // A return from another CSMS marks the list as outdated, and the CSMS is away. A password stored behind the
    // back of the block opens nothing either.
    const restart = async () => {
      const reuse = { dir: lc?.dir ?? '', storeKey: lc?.storeKey ?? Buffer.alloc(0) };
      await lc?.stopKeepingStore();
      lc = await startTestController({
        pki,
        csmsUrl: csms.url,
        mode: 'evtivity',
        password: PASSWORD,
        members: ['CS01', 'CS02'],
        reuse,
      });
    };
    await lc?.controller.deviceModel.setInternal({
      [CSMS_TRUST_KEY]: OUTDATED_LIST,
      [CSMS_TRUST_COPY_KEY]: OUTDATED_LIST,
    });
    const { port } = csms;
    await csms.away();
    await restart();
    for (const stationId of ['CS01', 'CS02']) {
      await lc?.controller.store.putCredential({
        stationId,
        hash: await hashPassword(password),
        attemptId: 1_000_000,
        acceptedAt: Date.now(),
      });
    }
    expect(await ways()).toEqual([false, false, false]);
    // Whoever is not blocked goes on by its cached password.
    const other = await connect('CS02', { password });
    expect(other.ok).toBe(true);
    if (other.ok) other.socket.terminate();

    // The next list ends the block.
    await csms.start(port);
    await csms.waitForConnection(OWN_ID);
    await list();
    expect(await ways()).toEqual([true, true, true]);
  }, 90_000);

  it('leave a charger alone that shows one beside its password, through its whole life (S26)', async () => {
    const password = 'member-password-2';
    /** One more certificate of the CSMS for it. */
    const another = () => {
      const keys = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const csr = createCsr({ ...keys, commonName: 'CS02' });
      const cert = pki.signCsr(csr, { ca: 'rogue', extensions: 'extendedKeyUsage=clientAuth' });
      return { cert, key: keys.privateKey.export({ format: 'pem', type: 'pkcs8' }) };
    };
    const print = (c: { cert: string }) => new X509Certificate(c.cert).fingerprint256;
    const signsIn = async (cert: { cert: string; key: string }) => {
      const member = await connect('CS02', { cert, password });
      return member.ok ? member.socket : member.status;
    };
    // Its factory certificate, before and after the CSMS has an authority.
    asks = { profile: 2, certificate: 'none yet' };
    const factory = pki.station('CS09');
    const first = await signsIn(factory);
    if (typeof first !== 'object') throw new Error('not admitted');
    await ready();
    await list();
    await new Promise((done) => setTimeout(done, 300));
    expect(first.readyState).toBe(1);
    expect(await signsIn(factory)).toBeTypeOf('object');

    // The CSMS signed one: it connects with both, still on profile 2.
    const own = pki.rogueStation('CS02');
    asks = { profile: 2, certificate: print(own) };
    const second = await signsIn(own);
    if (typeof second !== 'object') throw new Error('not admitted');
    // The installation fails: its certificate is revoked, and nothing happens to it.
    await list({ revoked: [print(own)] });
    await new Promise((done) => setTimeout(done, 300));
    expect(second.readyState).toBe(1);
    expect(await signsIn(own)).toBeTypeOf('object');

    // The next one works, and then a renewal.
    const next = another();
    await list({ revoked: [print(own)] });
    asks = { profile: 3, certificate: print(next) };
    const third = await signsIn(next);
    if (typeof third !== 'object') throw new Error('not admitted');
    // On profile 3 its password opens nothing, whatever it shows.
    expect(await signsIn(own)).toBe(401);
    expect(await signsIn(factory)).toBe(401);
    const renewed = another();
    asks = { profile: 3, certificate: print(renewed) };
    const last = await signsIn(renewed);
    if (typeof last !== 'object') throw new Error('not admitted');
    let closed = false;
    last.once('close', () => (closed = true));
    await list({ revoked: [own, next, renewed].map(print) });
    await waitFor(() => closed, 'the end of a revoked charger on profile 3');
  }, 60_000);

  it('end the use of a password', async () => {
    await ready();
    const member = await connect('CS01', { password: 'member-password-1' });
    expect(member.ok).toBe(true);
    const store = lc?.controller.store;
    await waitForCredential(async () => (await store?.getCredential('CS01')) != null);
    await list();
    const again = await connect('CS01', { cert: pki.rogueStation('CS01') });
    expect(again.ok).toBe(true);
    await waitForCredential(async () => (await store?.getCredential('CS01')) == null);
  }, 60_000);
});

async function waitForCredential(check: () => Promise<boolean>): Promise<void> {
  await waitForValue(async () => ((await check()) ? true : null), 'the stored password');
}

describe('the data of a CSMS (S21)', () => {
  it('lets no certificate of its authority in once the controller belongs to another one', async () => {
    await install(pki.rogueCaCert);
    await certificate();
    await vendor('UseCertificate');
    await waitFor(() => profile() === '3', 'security profile 3', 20_000);
    await vendor('StationTrust', {
      schemaVersion: 1,
      authorities: [pki.rogueCaCert],
      chain: [],
      names: [],
      revoked: [],
      blocked: [],
    });
    const other = EVTIVITY.csms({
      pki,
      stations: { CS01: 'member-password-1' },
      authorize: (id, authorization, certCn) =>
        id === OWN_ID && (certCn !== undefined || authorization === undefined) ? 401 : undefined,
    });
    await other.start();
    const cert = pki.rogueStation('CS02');
    const inWith = async (o: { password?: string; cert?: { cert: string; key: string } }) => {
      const member = await connect(o.cert === undefined ? 'CS01' : 'CS02', o);
      return member.ok ? 'in' : member.status;
    };
    const both = async () => [
      await inWith({ password: 'member-password-1' }),
      await inWith({ cert }),
    ];
    const restart = async (url: string, mode: 'evtivity' | 'universal') => {
      const reuse = { dir: lc?.dir ?? '', storeKey: lc?.storeKey ?? Buffer.alloc(0) };
      await lc?.stopKeepingStore();
      lc = await startTestController({
        pki,
        csmsUrl: url,
        mode,
        password: PASSWORD,
        members: ['CS01', 'CS02'],
        reuse,
      });
    };
    try {
      expect(await both()).toEqual(['in', 'in']);
      await restart(csms.url, 'evtivity');
      expect(await both()).toEqual(['in', 'in']);
      await restart(other.url, 'evtivity');
      // The password of the setup, never what the CSMS before gave it.
      await other.waitForConnection(OWN_ID);
      expect(await both()).toEqual(['in', 401]);
      await restart(csms.url, 'universal');
      expect(await both()).toEqual(['in', 401]);
    } finally {
      await other.stop();
    }
  }, 90_000);
});
