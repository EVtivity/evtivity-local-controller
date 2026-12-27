// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// A whole controller in-process between a TLS CSMS stub and TLS test stations (plan 13):
// replication on the same path, version choice, the member list, close propagation, compression,
// the member list DataTransfer and LC.015. Every test runs in both modes (owner requirement);
// the ones that need the own connection run in EVtivity mode only, each saying why.

import { rmSync } from 'node:fs';
import { createServer as createTcpServer } from 'node:net';
import { connect as tlsConnect, type ConnectionOptions } from 'node:tls';
import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { StoreCore } from '../../src/store/index.js';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { type CsmsStub, waitFor, waitForValue } from '../../src/testing/csms-stub.js';
import type { TestController } from '../../src/testing/controller.js';
import { MODES, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const PASSWORD = 'station-password-1';
/** The authorization cache on, as the admin page stores it in Universal mode. */
const FUNCTIONS = { 'dm:LocalController.Functions': 'AuthorizationCache' };

/** The cipher and server key type a TLS client with these options gets, or the error. */
function tlsProbe(port: number, ca: string, options: ConnectionOptions): Promise<string> {
  return new Promise((resolve) => {
    const socket = tlsConnect(
      { port, host: '127.0.0.1', servername: 'localhost', ca, ...options },
      () => {
        resolve(
          `${socket.getCipher().name} ${socket.getPeerX509Certificate()?.publicKey.asymmetricKeyType ?? ''}`,
        );
        socket.end();
      },
    );
    socket.on('error', (err) => {
      resolve(`error ${err.message}`);
    });
  });
}

describe.each(MODES)('$name mode', (mode) => {
  let pki: TestPki;
  let stub: CsmsStub;
  let lc: TestController | undefined;
  let bootStatus = 'Accepted';
  let csmsDown = false;
  /** Needs the own connection, which only EVtivity mode opens. */
  const own = mode.sources.ownConnection;

  beforeAll(async () => {
    pki = createTestPki();
    stub = mode.csms({
      pki,
      stations: Object.fromEntries(['CS01', 'CS02', 'CS03', 'CS09'].map((id) => [id, PASSWORD])),
      protocols: ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'],
      authorize: () => (csmsDown ? 503 : undefined),
      answer: (identity, action, payload) => {
        if (identity === OWN_ID && action === 'BootNotification') {
          return { status: bootStatus, interval: 1, currentTime: new Date().toISOString() };
        }
        if (identity === OWN_ID) return undefined;
        return action === 'Heartbeat'
          ? { currentTime: '2026-12-12T00:00:00.000Z' }
          : payload['echo'] === undefined
            ? undefined
            : { echoed: payload['echo'] };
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
    bootStatus = 'Accepted';
    csmsDown = false;
  });

  async function start(
    members = ['CS01', 'CS02'],
    seed: Record<string, string> = {},
  ): Promise<TestController> {
    lc = await mode.start(stub, { pki, members, seed });
    return lc;
  }

  const station = (
    id: string,
    extra: { protocols?: string[]; password?: string; username?: string } = {},
  ) =>
    connectStation({
      port: lc?.controller.stationPort ?? 0,
      id,
      ca: pki.caCert,
      password: extra.password ?? PASSWORD,
      ...extra,
    });

  describe('member connections through the LC (plan 7.2, 7.4)', () => {
    it('replicates the station socket on the same path with its own credentials ([P4] 6.2, LC.050)', async () => {
      await start();
      const cs = await station('CS01');
      expect(cs.ok).toBe(true);
      const conn = await stub.waitForConnection('CS01');
      expect(conn.path).toBe('/ocpp/CS01');
      expect(conn.authorization).toBe(
        `Basic ${Buffer.from(`CS01:${PASSWORD}`).toString('base64')}`,
      );
      expect(lc?.controller.members.connected()).toEqual(['CS01']);
    });

    it('relays frames both ways byte for byte (LC.030, LC.040)', async () => {
      await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      const call = '[2, "m-1", "DataTransfer",  {"vendorId":"x","echo":"é"}]';
      cs.socket.send(call);
      await waitFor(() => conn.frames.length === 1, 'the relayed call');
      expect(conn.frames[0]).toBe(call);
      await waitFor(() => cs.frames.length === 1, 'the relayed reply');
      expect(JSON.parse(cs.frames[0] ?? '')).toEqual([3, 'm-1', { echoed: 'é' }]);
      conn.socket.send('[2,"csms-1","GetVariables",{"getVariableData":[]}]');
      await waitFor(() => cs.frames.length === 2, 'the CSMS call');
      expect(cs.frames[1]).toBe('[2,"csms-1","GetVariables",{"getVariableData":[]}]');
    });

    it('relays CSMS charging limit calls to the member byte for byte and their replies back (LCD-39)', async () => {
      await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      const calls = [
        '[2,"c-1","SetChargingProfile",{"evseId":1,"chargingProfile":{"id":42,"stackLevel":1,"chargingProfilePurpose":"TxProfile","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
        '[2, "c-2", "SetChargingProfile", {"chargingProfile": {"chargingProfilePurpose": "ChargingStationMaxProfile", "id": 43, "stackLevel": 9, "chargingProfileKind": "Absolute", "chargingSchedule": []}, "evseId": 0}]',
        '[2,"c-3","SetChargingProfile",{"evseId":0,"chargingProfile":{"id":44,"stackLevel":1,"chargingProfilePurpose":"LocalGeneration","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
        '[2,"c-4","ClearChargingProfile",{"chargingProfileId":42}]',
        '[2,"c-5","RequestStartTransaction",{"idToken":{"idToken":"\\u0041A","type":"ISO14443"},"remoteStartId":7,"chargingProfile":{"id":45,"stackLevel":0,"chargingProfilePurpose":"TxProfile","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
        '[2,"c-6","UsePriorityCharging",{"transactionId":"t-1","activate":true}]',
      ];
      for (const call of calls) conn.socket.send(call);
      await waitFor(() => cs.frames.length === calls.length, 'the relayed limit calls');
      expect(cs.frames).toEqual(calls);
      const replies = calls.map((_, i) => `[3,"c-${String(i + 1)}",{"status":"Accepted"}]`);
      for (const reply of replies) cs.socket.send(reply);
      await waitFor(() => conn.frames.length === replies.length, 'the relayed replies');
      expect(conn.frames).toEqual(replies);
    });

    it('LC.020 uses the highest version station, LC and CSMS share', async () => {
      await start();
      const cs = await station('CS01', { protocols: ['ocpp1.6', 'ocpp2.0.1'] });
      expect(cs.ok && cs.protocol).toBe('ocpp2.0.1');
      expect((await stub.waitForConnection('CS01')).protocol).toBe('ocpp2.0.1');
      const old = await station('CS02', { protocols: ['ocpp1.6'] });
      expect(old.ok && old.protocol).toBe('ocpp1.6');
      expect((await stub.waitForConnection('CS02')).protocol).toBe('ocpp1.6');
    });

    it('LC.020 offers one version per upgrade and moves to the next only after a refusal', async () => {
      await start();
      stub.protocols = ['ocpp2.0.1'];
      try {
        const mark = stub.upgrades.length;
        const cs = await station('CS01', { protocols: ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'] });
        expect(cs.ok && cs.protocol).toBe('ocpp2.0.1');
        const ups = stub.upgrades.slice(mark).filter((u) => u.identity === 'CS01');
        expect(ups.map((u) => u.offered)).toEqual([['ocpp2.1'], ['ocpp2.0.1']]);
        expect((await stub.waitForConnection('CS01')).protocol).toBe('ocpp2.0.1');
        const none = stub.upgrades.length;
        stub.protocols = ['ocpp2.1'];
        expect(await station('CS02', { protocols: ['ocpp1.6'] })).toMatchObject({ ok: false });
        expect(
          stub.upgrades
            .slice(none)
            .filter((u) => u.identity === 'CS02')
            .map((u) => u.offered),
        ).toEqual([['ocpp1.6']]);
      } finally {
        stub.protocols = ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'];
      }
    });

    it('A00.FR.421 serves the RSA pair to a TLS_RSA-only station and the EC pair to the others', async () => {
      lc = await mode.start(stub, { pki, members: ['CS01', 'CS02'], rsa: true });
      const port = lc.controller.stationPort;
      const probe = (options: ConnectionOptions): Promise<string> =>
        tlsProbe(port, pki.caCert, options);
      for (const cipher of ['AES128-GCM-SHA256', 'AES256-GCM-SHA384']) {
        expect(await probe({ ciphers: cipher, maxVersion: 'TLSv1.2' })).toBe(`${cipher} rsa`);
      }
      expect(await probe({ ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' })).toBe(
        'ECDHE-ECDSA-AES128-GCM-SHA256 ec',
      );
      // The RSA-only station connects and is relayed like any other.
      const cs = await connectStation({
        port,
        id: 'CS01',
        ca: pki.caCert,
        password: PASSWORD,
        tls: { ciphers: 'AES128-GCM-SHA256', maxVersion: 'TLSv1.2' },
      });
      expect(cs.ok).toBe(true);
    });

    // EVtivity mode: only the installed EC LCCertificate replaces the bootstrap pair (review H1).
    it.runIf(mode.sources.ownConnection)(
      'H1 serves an installed RSA LCCertificate beside the EC bootstrap pair',
      async () => {
        lc = await mode.start(stub, {
          pki,
          members: ['CS01'],
          seed: {
            'lc:lcCertificateRsa': pki.lcServerRsaCert + pki.caCert,
            'lc:lcCertificateRsaKey': pki.lcServerRsaKey,
          },
        });
        const port = lc.controller.stationPort;
        expect(await tlsProbe(port, pki.caCert, {})).toMatch(/ ec$/);
        expect(await tlsProbe(port, pki.caCert, { maxVersion: 'TLSv1.2' })).toMatch(/ ec$/);
        expect(
          await tlsProbe(port, pki.caCert, { ciphers: 'AES128-GCM-SHA256', maxVersion: 'TLSv1.2' }),
        ).toMatch(/ rsa$/);
      },
    );

    it.runIf(mode.sources.ownConnection)(
      'H1 an installed EC LCCertificate replaces an RSA bootstrap pair',
      async () => {
        lc = await mode.start(stub, {
          pki,
          members: ['CS01'],
          rsaBootstrap: true,
          seed: {
            'lc:lcCertificate': pki.lcServerCert + pki.caCert,
            'lc:lcCertificateKey': pki.lcServerKey,
          },
        });
        const port = lc.controller.stationPort;
        expect(await tlsProbe(port, pki.caCert, {})).toMatch(/ ec$/);
        expect(
          await tlsProbe(port, pki.caCert, { ciphers: 'AES128-GCM-SHA256', maxVersion: 'TLSv1.2' }),
        ).toMatch(/^error/);
      },
    );

    it('refuses a station with no version the LC supports (400)', async () => {
      await start();
      expect(await station('CS01', { protocols: ['ocpp1.5'] })).toMatchObject({
        ok: false,
        status: 400,
      });
    });

    it('offers compression on both sides ([P4] Table 2)', async () => {
      await start();
      const cs = await station('CS01');
      expect(cs.ok && cs.extensions).toContain('permessage-deflate');
      expect((await stub.waitForConnection('CS01')).extensions).toContain('permessage-deflate');
      if (own) {
        expect((await stub.waitForConnection(OWN_ID)).extensions).toContain('permessage-deflate');
      }
    });

    it('refuses a station id that is not on the member list with 404 before the CSMS hears of it (F15)', async () => {
      await start(['CS01']);
      const before = stub.connections.length;
      expect(await station('CS09')).toMatchObject({ ok: false, status: 404 });
      expect(stub.connections.length).toBe(before);
      expect(stub.refused.some((r) => r.identity === 'CS09')).toBe(false);
    });

    it('refuses every station while the member list is empty', async () => {
      await start([]);
      expect(await station('CS01')).toMatchObject({ ok: false, status: 404 });
    });

    it('refuses a station whose Basic user is not its id (401) and passes a CSMS refusal on (401)', async () => {
      await start();
      expect(await station('CS01', { username: 'CS02' })).toMatchObject({ ok: false, status: 401 });
      expect(await station('CS01', { password: 'wrong' })).toMatchObject({
        ok: false,
        status: 401,
      });
      expect(stub.refused.at(-1)).toEqual({ identity: 'CS01', status: 401 });
    });

    it('LC.060 refuses a station while the CSMS cannot be reached (503) when no credentials are cached', async () => {
      await start();
      csmsDown = true;
      expect(await station('CS01')).toMatchObject({ ok: false, status: 503 });
    });

    it('LC.022 closes the CSMS socket when the station connection is lost', async () => {
      await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      cs.socket.terminate();
      await waitFor(
        () => conn.socket.readyState === conn.socket.CLOSED,
        'the CSMS socket to close',
      );
      await waitFor(() => lc?.controller.members.connected().length === 0, 'the pair to end');
    });

    it('LC.110 keeps the station connected in Proxy mode when its CSMS socket closes, and opens it again', async () => {
      await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      conn.socket.close(1000, 'bye');
      await waitFor(() => {
        const again = stub.connection('CS01');
        return again !== undefined && again !== conn;
      }, 'the CSMS socket to open again');
      expect(cs.socket.readyState).toBe(cs.socket.OPEN);
    });

    it('an oversize frame from the CSMS closes only that CSMS socket with 1009; its station stays connected and the other member keeps relaying (H1, L3, LC.110)', async () => {
      await start();
      const cs1 = await station('CS01');
      const cs2 = await station('CS02');
      if (!cs1.ok || !cs2.ok) throw new Error('stations did not connect');
      const conn1 = await stub.waitForConnection('CS01');
      const conn2 = await stub.waitForConnection('CS02');
      const csmsClosed = new Promise<number>((resolve) =>
        conn1.socket.once('close', (code) => {
          resolve(code);
        }),
      );
      conn1.socket.send(
        `[2,"big","DataTransfer",{"vendorId":"x","data":"${'a'.repeat(1024 * 1024)}"}]`,
      );
      expect(await csmsClosed).toBe(1009);
      cs2.socket.send('[2,"after","Heartbeat",{}]');
      await waitFor(() => conn2.frames.some((f) => f.includes('"after"')), 'CS02 still relays');
      expect(cs1.socket.readyState).toBe(cs1.socket.OPEN);
      expect(cs1.frames).toEqual([]);
    });

    it('a websocket handshake that fails after admission frees the station id and closes its CSMS socket (L7)', async () => {
      await start();
      const before = stub.connections.filter((c) => c.identity === 'CS01').length;
      const reply = await new Promise<string>((resolve, reject) => {
        const socket = tlsConnect(
          {
            host: '127.0.0.1',
            port: lc?.controller.stationPort ?? 0,
            ca: pki.caCert,
            servername: 'localhost',
          },
          () => {
            socket.write(
              [
                'GET /ocpp/CS01 HTTP/1.1',
                'Host: localhost',
                'Upgrade: websocket',
                'Connection: Upgrade',
                'Sec-WebSocket-Key: not-a-valid-key',
                'Sec-WebSocket-Version: 13',
                'Sec-WebSocket-Protocol: ocpp2.1',
                `Authorization: Basic ${Buffer.from(`CS01:${PASSWORD}`).toString('base64')}`,
                '',
                '',
              ].join('\r\n'),
            );
          },
        );
        let text = '';
        socket.on('data', (d: Buffer) => (text += d.toString()));
        socket.on('close', () => {
          resolve(text);
        });
        socket.on('error', reject);
      });
      expect(reply).toMatch(/^HTTP\/1\.1 400/);
      const conn = stub.connections.filter((c) => c.identity === 'CS01')[before];
      if (conn === undefined) throw new Error('the CSMS side never opened');
      await waitFor(
        () => conn.socket.readyState === conn.socket.CLOSED,
        'the CSMS socket to close',
      );
      const cs = await station('CS01');
      expect(cs.ok).toBe(true);
    });

    it('a station that connects again replaces its old pair', async () => {
      await start();
      const first = await station('CS01');
      if (!first.ok) throw new Error('station did not connect');
      const firstConn = await stub.waitForConnection('CS01');
      const second = await station('CS01');
      expect(second.ok).toBe(true);
      await waitFor(
        () => firstConn.socket.readyState === firstConn.socket.CLOSED,
        'the old CSMS socket to close',
      );
      expect(lc?.controller.members.connected()).toEqual(['CS01']);
    });
  });

  // EVtivity mode only: the CSMS sends the list on the own connection. Universal mode takes the
  // members from the admin page (test/integration/admin.test.ts).
  describe.runIf(own)('the member list DataTransfer on the own connection (F15, LCD-12)', () => {
    it('stores the list, admits new members and disconnects removed ones', async () => {
      await start(['CS01']);
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const own = await stub.waitForConnection('LC01');
      const closed = new Promise<void>((resolve) =>
        cs.socket.once('close', () => {
          resolve();
        }),
      );
      own.socket.send(
        JSON.stringify([
          2,
          'ml-1',
          'DataTransfer',
          {
            vendorId: 'com.evtivity.lc',
            messageId: 'MemberList',
            data: { schemaVersion: 1, members: ['CS02'] },
          },
        ]),
      );
      await waitFor(() => own.frames.some((f) => f.includes('"ml-1"')), 'the DataTransfer reply');
      expect(JSON.parse(own.frames.find((f) => f.includes('"ml-1"')) ?? '')).toEqual([
        3,
        'ml-1',
        { status: 'Accepted' },
      ]);
      await closed;
      expect((await station('CS02')).ok).toBe(true);
      expect(await station('CS01')).toMatchObject({ ok: false, status: 404 });
      expect(await lc?.controller.store.getConfig('lc:memberList')).toBe('["CS02"]');
    });

    it('refuses a malformed list and keeps the old one', async () => {
      await start(['CS01']);
      const own = await stub.waitForConnection('LC01');
      own.socket.send(
        JSON.stringify([
          2,
          'ml-2',
          'DataTransfer',
          {
            vendorId: 'com.evtivity.lc',
            messageId: 'MemberList',
            data: { schemaVersion: 1, members: ['CS 01'] },
          },
        ]),
      );
      own.socket.send(
        JSON.stringify([2, 'ml-3', 'DataTransfer', { vendorId: 'other', messageId: 'MemberList' }]),
      );
      await waitFor(() => own.frames.some((f) => f.includes('"ml-3"')), 'the replies');
      expect(own.frames.find((f) => f.includes('"ml-2"'))).toContain('"Rejected"');
      expect(own.frames.find((f) => f.includes('"ml-3"'))).toContain('"UnknownVendorId"');
      expect(lc?.controller.memberList.list()).toEqual(['CS01']);
    });
  });

  describe('the bridge between real connections (LC.040, LC02)', () => {
    /** Sets LocalController.Functions to AuthorizationCache over the own connection. */
    async function setFunctions(id: string): Promise<void> {
      const link = await stub.waitForConnection(OWN_ID);
      link.socket.send(
        JSON.stringify([
          2,
          id,
          'SetVariables',
          {
            setVariableData: [
              {
                component: { name: 'LocalController' },
                variable: { name: 'Functions' },
                attributeValue: 'AuthorizationCache',
              },
            ],
          },
        ]),
      );
      await waitFor(() => link.frames.some((f) => f.includes(`"${id}"`)), 'the SetVariables reply');
    }

    it('LC.040 keeps the reply to an LC call to a member away from the CSMS', async () => {
      // Proxy mode sends no calls of its own (LC03): a function must be on. EVtivity mode: the CSMS
      // sets it over the own connection; Universal mode: the operator's settings.
      await start(undefined, own ? {} : FUNCTIONS);
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      // EVtivity mode: the CSMS sets the functions over the own connection first.
      if (own) await setFunctions('sv-1');
      const reply = lc?.controller.members
        .session('CS01')
        ?.callStation('TriggerMessage', { requestedMessage: 'StatusNotification' });
      await waitFor(() => cs.frames.length === 1, 'the LC call at the station');
      const call = JSON.parse(cs.frames[0] ?? '') as [number, string];
      expect(call[1].startsWith('lc-')).toBe(true);
      cs.socket.send(JSON.stringify([3, call[1], { status: 'Accepted' }]));
      expect(await reply).toEqual({ status: 'Accepted' });
      cs.socket.send('[2,"s-9","Heartbeat",{}]');
      await waitFor(() => conn.frames.length === 1, 'the next station frame');
      expect(conn.frames).toEqual(['[2,"s-9","Heartbeat",{}]']);
    });

    it('LC02.FR.030 fills the shared authorization cache from the CSMS replies it relays', async () => {
      // EVtivity mode: the CSMS turns the cache on over the own connection; Universal mode: the
      // operator's settings (seeded here as the admin page stores them).
      await start(undefined, own ? {} : { 'dm:LocalController.Functions': 'AuthorizationCache' });
      if (own) await setFunctions('sv-2');
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      cs.socket.send('[2,"a-1","Authorize",{"idToken":{"idToken":"04A1","type":"ISO14443"}}]');
      await waitFor(() => conn.frames.length === 1, 'the relayed Authorize');
      // The third-party CSMS of Universal mode answers an Authorize by itself.
      if (own) conn.socket.send('[3,"a-1",{"idTokenInfo":{"status":"Accepted"}}]');
      await waitFor(() => cs.frames.length === 1, 'the relayed reply');
      const cached = await waitForValue(
        () => lc?.controller.store.getAuthCache('ISO14443:04A1') ?? Promise.resolve(null),
        'the cache entry',
      );
      expect(cached).toMatchObject({ idTokenInfo: '{"status":"Accepted"}' });
    });
  });

  describe('profile 2 credentials cache through real connections (LC.051, LC.052)', () => {
    it('LC.052 caches a salted hash of the password the CSMS accepted', async () => {
      await start();
      expect((await station('CS01')).ok).toBe(true);
      const row = await waitForValue(
        () => lc?.controller.store.getCredential('CS01') ?? Promise.resolve(null),
        'the cached credentials',
      );
      expect(row.hash.startsWith('$argon2id$')).toBe(true);
      expect(row.hash).not.toContain(PASSWORD);
    });

    it('LC.051 refuses the station and drops its cached credentials when the CSMS refuses them', async () => {
      await start();
      expect((await station('CS01')).ok).toBe(true);
      await waitForValue(
        () => lc?.controller.store.getCredential('CS01') ?? Promise.resolve(null),
        'the cached credentials',
      );
      expect(await station('CS01', { password: 'changed-at-the-csms' })).toMatchObject({
        ok: false,
        status: 401,
      });
      const gone = await waitForValue(
        async () => ((await lc?.controller.store.getCredential('CS01')) === null ? true : null),
        'the credentials to go',
      );
      expect(gone).toBe(true);
    });
  });

  describe('password check limits through a real controller (H2, LCD-28)', () => {
    const refusedOf = (id: string): number => stub.refused.filter((r) => r.identity === id).length;

    it('keeps the literal replace (LC.051, LC.094) and stops repeated guesses before the CSMS hears them', async () => {
      await start();
      const cs01Before = refusedOf('CS01');
      const cs02Before = refusedOf('CS02');
      const real = await station('CS01');
      if (!real.ok) throw new Error('station did not connect');
      const realClosed = new Promise<number>((resolve) =>
        real.socket.once('close', (code) => {
          resolve(code);
        }),
      );
      for (let i = 0; i < 3; i++) {
        expect(await station('CS01', { password: `guess-${String(i)}` })).toMatchObject({
          ok: false,
          status: 401,
        });
      }
      // The OCA text replaces the live pair and removes the cached credentials (owner decision).
      expect(await realClosed).toBe(1000);
      expect(refusedOf('CS01') - cs01Before).toBe(3);
      expect(await station('CS01', { password: 'guess-3' })).toMatchObject({ status: 429 });
      expect(refusedOf('CS01') - cs01Before).toBe(3);

      // A second refused replacement of a live member locks the address out for every id.
      expect((await station('CS02')).ok).toBe(true);
      expect(await station('CS02', { password: 'guess-4' })).toMatchObject({ status: 401 });
      expect(await station('CS02', { password: 'guess-5' })).toMatchObject({ status: 429 });
      expect(refusedOf('CS02') - cs02Before).toBe(1);
      // Every test station shares 127.0.0.1 with the guessing device here, and the literal LC.094
      // removed the members' cached passwords: this is the accepted trade-off of LCD-28.
      expect(await station('CS02')).toMatchObject({ status: 429 });
    });

    it('a member whose password matches the persisted cache is admitted after a restart, while the guessing device stays refused below the CSMS limits', async () => {
      const first = await start(['CS01', 'CS02', 'CS03']);
      expect((await station('CS01')).ok).toBe(true);
      await waitForValue(
        () => first.controller.store.getCredential('CS01'),
        'the cached credentials of CS01',
      );
      const firstOwn = own ? await stub.waitForConnection(OWN_ID) : undefined;
      await first.stopKeepingStore();
      if (firstOwn !== undefined) {
        await waitFor(() => firstOwn.socket.readyState === firstOwn.socket.CLOSED, 'the old link');
      }
      lc = await mode.start(stub, { pki, reuse: { dir: first.dir, storeKey: first.storeKey } });
      const before = refusedOf('CS02') + refusedOf('CS03');
      // The device spends the address budget (5) on two other members.
      for (let i = 0; i < 3; i++) {
        expect(await station('CS02', { password: `g-${String(i)}` })).toMatchObject({
          status: 401,
        });
      }
      for (let i = 0; i < 2; i++) {
        expect(await station('CS03', { password: `h-${String(i)}` })).toMatchObject({
          status: 401,
        });
      }
      expect(await station('CS03', { password: 'h-9' })).toMatchObject({ status: 429 });
      expect(await station('CS01', { password: 'guess' })).toMatchObject({ status: 429 });
      // The CSMS saw 5 refusals: below its 5 per station id and 20 per address.
      expect(refusedOf('CS02') + refusedOf('CS03') - before).toBe(5);
      // The real CS01, from the same locked-out address, matches its cached hash: admitted.
      const back = await station('CS01');
      expect(back.ok).toBe(true);
    });
  });

  describe('a stored OcppLcTlsPort that cannot be bound (M3, LCD-32)', () => {
    it('falls back to the bootstrap port and, in EVtivity mode, reports it with NotifyEvent', async () => {
      const first = await start(['CS01']);
      const bootstrapPort = first.controller.stationPort;
      const blocker = createTcpServer();
      const busyPort = await new Promise<number>((resolve) => {
        blocker.listen(0, '127.0.0.1', () => {
          resolve((blocker.address() as { port: number }).port);
        });
      });
      try {
        const [result] = await first.controller.deviceModel.set([
          {
            component: { name: 'LocalController' },
            variable: { name: 'OcppLcTlsPort' },
            attributeValue: String(busyPort),
          },
        ]);
        expect(result?.attributeStatus).toBe('RebootRequired');
        const firstOwn = own ? await stub.waitForConnection(OWN_ID) : undefined;
        await first.stopKeepingStore();
        if (firstOwn !== undefined) {
          await waitFor(
            () => firstOwn.socket.readyState === firstOwn.socket.CLOSED,
            'the old own link',
          );
        }
        lc = await mode.start(stub, {
          pki,
          reuse: { dir: first.dir, storeKey: first.storeKey },
          stationPort: bootstrapPort,
        });
        expect(lc.controller.stationPort).toBe(bootstrapPort);
        // The fallback holds in both modes; only EVtivity mode has an own connection to report on.
        if (own) await reportsFallback(bootstrapPort);
        // The stored value stays for the CSMS (or the next start) to correct.
        expect(lc.controller.deviceModel.integer('LocalController', 'OcppLcTlsPort')).toBe(
          busyPort,
        );
        expect((await station('CS01')).ok).toBe(true);
      } finally {
        blocker.close();
      }
    });

    async function reportsFallback(bootstrapPort: number): Promise<void> {
      const link = await stub.waitForConnection(OWN_ID);
      const notify = await waitForValue(
        () => Promise.resolve(link.frames.find((f) => f.includes('"NotifyEvent"')) ?? null),
        'the NotifyEvent',
      );
      const [, , action, payload] = JSON.parse(notify) as [number, string, string, unknown];
      expect(action).toBe('NotifyEvent');
      expect(ActionRegistry.NotifyEvent.validateRequest(payload)).toBe(true);
      expect(payload).toMatchObject({
        eventData: [
          {
            component: { name: 'LocalController' },
            variable: { name: 'OcppLcTlsPort' },
            actualValue: String(bootstrapPort),
            techCode: 'EADDRINUSE',
          },
        ],
      });
    }
  });

  describe('the health endpoint of a running controller (Task 2.8)', () => {
    it('reports healthy once the station server listens (and, in EVtivity mode, the own boot is accepted)', async () => {
      await start();
      const url = `http://127.0.0.1:${String(lc?.controller.healthPort)}/healthz`;
      await waitForValue(
        async () => ((await fetch(url)).status === 200 ? true : null),
        'a healthy LC',
      );
      expect(await (await fetch(url)).json()).toMatchObject({
        healthy: true,
        running: true,
        mode: mode.name,
        // Universal mode never sends an own boot.
        ownBoot: own ? 'accepted' : 'idle',
        stationServer: true,
      });
    });
  });

  describe('a clean stop (Task 2.8)', () => {
    it('ends the member pairs before the store closes, so their last state is stored', async () => {
      const current = await start();
      const cs = await station('CS01');
      expect(cs.ok).toBe(true);
      await stub.waitForConnection('CS01');
      await current.stopKeepingStore();
      lc = undefined;
      const core = StoreCore.open({ path: current.storeFile, key: current.storeKey });
      try {
        expect(core.connectionStates()).toEqual({ CS01: 'closed' });
      } finally {
        core.close();
        rmSync(current.dir, { recursive: true, force: true });
      }
    });
  });

  // EVtivity mode only: LC.015 is about the controller's own BootNotification, which only the own
  // connection sends.
  describe.runIf(own)('LC.015 through the real connections', () => {
    it('LC.015 a Rejected own boot closes the member connections and refuses new ones until a boot that is not Rejected', async () => {
      await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      await stub.waitForConnection('CS01');
      const closed = new Promise<number>((resolve) =>
        cs.socket.once('close', (code) => {
          resolve(code);
        }),
      );
      bootStatus = 'Rejected';
      await lc?.controller.bootFlow.boot();
      expect(lc?.controller.bootFlow.state()).toBe('rejected');
      expect(await closed).toBe(1001);
      expect(lc?.controller.own.isOpen()).toBe(false);
      expect(await station('CS01')).toMatchObject({ ok: false, status: 503 });
    });
  });
});
