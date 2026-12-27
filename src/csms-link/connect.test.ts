// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { rmSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CsmsStub, waitFor } from '../testing/csms-stub.js';
import { createTestPki, type TestPki } from '../testing/pki.js';
import { freePort } from '../testing/station.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { connectCsms, connectError, csmsUrlFor, UNKNOWN_CA_TEXT } from './connect.js';
import { keepalive } from './keepalive.js';

let pki: TestPki;
let stub: CsmsStub;
let silentStub: CsmsStub;

beforeAll(async () => {
  pki = createTestPki();
  stub = new CsmsStub({
    pki,
    protocols: ['ocpp2.0.1', 'ocpp1.6'],
    authorize: (identity, authorization, certCn) => {
      if (identity === 'GONE') return 404;
      if (identity === 'LC01') return certCn === 'LC01' ? null : 401;
      return authorization === 'Basic good' ? null : 401;
    },
  });
  await stub.start();
  silentStub = new CsmsStub({ pki, autoPong: false });
  await silentStub.start();
});

afterAll(async () => {
  await stub.stop();
  await silentStub.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

const base = {
  ca: '',
  handshakeTimeoutMs: 5000,
  protocols: ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'] as const,
};

describe('connectCsms', () => {
  it('builds the URL from the base and the identity on the same path ([P4] 6.2)', () => {
    expect(csmsUrlFor('wss://csms.test/ocpp/', 'CS 01')).toBe('wss://csms.test/ocpp/CS%2001');
    expect(csmsUrlFor('wss://csms.test', 'CS01')).toBe('wss://csms.test/CS01');
    expect(() => csmsUrlFor('ws://csms.test/ocpp', 'CS01')).toThrow(/wss/);
  });

  it('opens with the highest protocol the CSMS picks and compression, relaying the Basic header', async () => {
    const result = await connectCsms({
      ...base,
      ca: pki.caCert,
      baseUrl: stub.url,
      identity: 'CS01',
      auth: { kind: 'basic', header: 'Basic good' },
    });
    expect(result).toMatchObject({ ok: true, protocol: 'ocpp2.0.1', compressed: true });
    expect((await stub.waitForConnection('CS01')).authorization).toBe('Basic good');
    if (result.ok) result.socket.close();
  });

  it('LCD-72 relays the station headers beside the Basic header and the client certificate', async () => {
    const basic = await connectCsms({
      ...base,
      ca: pki.caCert,
      baseUrl: stub.url,
      identity: 'CS02',
      auth: { kind: 'basic', header: 'Basic good' },
      relayHeaders: { 'x-evtivity-simulator': 'css', authorization: 'Basic forged' },
    });
    expect(basic.ok).toBe(true);
    const conn = await stub.waitForConnection('CS02');
    expect(conn.simulatorMarker).toBe('css');
    // A relayed header never replaces the credentials the LC sends.
    expect(conn.authorization).toBe('Basic good');
    if (basic.ok) basic.socket.close();
    const cert = await connectCsms({
      ...base,
      ca: pki.caCert,
      baseUrl: stub.url,
      identity: 'LC01',
      auth: { kind: 'certificate', cert: pki.lcClientCert, key: pki.lcClientKey },
      relayHeaders: { 'x-evtivity-simulator': 'css' },
    });
    expect(cert.ok).toBe(true);
    expect(stub.connections.filter((c) => c.identity === 'LC01').at(-1)?.simulatorMarker).toBe(
      'css',
    );
    if (cert.ok) cert.socket.close();
  });

  it('presents the LC client certificate for profile 3 (LC.082)', async () => {
    const result = await connectCsms({
      ...base,
      ca: pki.caCert,
      baseUrl: stub.url,
      identity: 'LC01',
      auth: { kind: 'certificate', cert: pki.lcClientCert, key: pki.lcClientKey },
    });
    expect(result.ok).toBe(true);
    expect((await stub.waitForConnection('LC01')).clientCertCn).toBe('LC01');
    if (result.ok) result.socket.close();
  });

  it('reports a credential refusal, another status, and a missing common subprotocol', async () => {
    expect(
      await connectCsms({
        ...base,
        ca: pki.caCert,
        baseUrl: stub.url,
        identity: 'CS01',
        auth: { kind: 'basic', header: 'Basic bad' },
      }),
    ).toEqual({ ok: false, reason: 'unauthorized', status: 401 });
    expect(
      await connectCsms({
        ...base,
        ca: pki.caCert,
        baseUrl: stub.url,
        identity: 'GONE',
        auth: { kind: 'basic', header: 'Basic good' },
      }),
    ).toEqual({ ok: false, reason: 'refused', status: 404 });
    expect(
      await connectCsms({
        ...base,
        protocols: ['ocpp2.1'],
        ca: pki.caCert,
        baseUrl: stub.url,
        identity: 'CS01',
        auth: { kind: 'basic', header: 'Basic good' },
      }),
    ).toMatchObject({ ok: false, reason: 'refused' });
  });

  it('reports an unreachable CSMS and a server certificate the CSMS root does not sign', async () => {
    const closed = await freePort();
    expect(
      await connectCsms({
        ...base,
        ca: pki.caCert,
        baseUrl: `wss://localhost:${String(closed)}/ocpp`,
        identity: 'CS01',
        auth: { kind: 'basic', header: 'Basic good' },
      }),
    ).toMatchObject({
      ok: false,
      reason: 'unreachable',
      code: 'ECONNREFUSED',
      error: expect.stringContaining('ECONNREFUSED') as string,
    });
    const other = createTestPki();
    try {
      expect(
        await connectCsms({
          ...base,
          ca: other.caCert,
          baseUrl: stub.url,
          identity: 'CS01',
          auth: { kind: 'basic', header: 'Basic good' },
        }),
      ).toEqual({
        ok: false,
        reason: 'unreachable',
        error: UNKNOWN_CA_TEXT,
        code: expect.stringMatching(/^(UNABLE_TO|SELF_SIGNED|CERT_SIGNATURE)/) as string,
      });
    } finally {
      rmSync(other.dir, { recursive: true, force: true });
    }
  });

  it.each([
    ['names another host', 'ERR_TLS_CERT_ALTNAME_INVALID', 'does not name the host localhost'],
    ['expired', 'CERT_HAS_EXPIRED', 'or its CA has expired'],
  ])('says so when the CSMS certificate %s', async (what, code, text) => {
    const served = pki.stationWith(`csms-${code}`, {
      cn: 'csms.test',
      serverAuthOnly: true,
      ...(what === 'expired' ? { validity: 'expired' as const } : {}),
    });
    const csms = new CsmsStub({ pki: { ...pki, csmsCert: served.cert, csmsKey: served.key } });
    await csms.start();
    try {
      expect(
        await connectCsms({
          ...base,
          ca: pki.caCert,
          baseUrl: csms.url,
          identity: 'CS01',
          auth: { kind: 'basic', header: 'Basic good' },
        }),
      ).toEqual({
        ok: false,
        reason: 'unreachable',
        error: `the CSMS certificate ${text}`,
        code,
      });
    } finally {
      await csms.stop();
    }
  });

  it.each([
    ['CERT_HAS_EXPIRED', 'the CSMS certificate or its CA has expired'],
    ['CERT_NOT_YET_VALID', 'the CSMS certificate or its CA is not valid yet'],
    ['DEPTH_ZERO_SELF_SIGNED_CERT', UNKNOWN_CA_TEXT],
    ['ERR_TLS_CERT_ALTNAME_INVALID', 'the CSMS certificate does not name the host csms.test'],
  ])('names the TLS failure %s in plain words', (code, error) => {
    const raised = Object.assign(new Error('raw text'), { code });
    expect(connectError(raised, 'csms.test')).toEqual({ error, code });
  });

  it('keeps the text of any other failure, and the code of one without a text', () => {
    expect(connectError(new Error('Opening handshake has timed out'), 'csms.test')).toEqual({
      error: 'Opening handshake has timed out',
    });
    expect(
      connectError(Object.assign(new Error(''), { code: 'ECONNREFUSED' }), 'csms.test'),
    ).toEqual({ error: 'ECONNREFUSED', code: 'ECONNREFUSED' });
  });
});

describe('keepalive', () => {
  it('terminates a socket that does not answer a ping before the next one is due', async () => {
    const scheduler = new ManualScheduler();
    const result = await connectCsms({
      ...base,
      ca: pki.caCert,
      baseUrl: silentStub.url,
      identity: 'CS01',
      auth: { kind: 'basic', header: 'Basic x' },
    });
    if (!result.ok) throw new Error('did not open');
    keepalive(result.socket, scheduler, 30_000);
    scheduler.advance(30_000);
    expect(result.socket.readyState).toBe(result.socket.OPEN);
    scheduler.advance(30_000);
    await waitFor(
      () => result.socket.readyState === result.socket.CLOSED,
      'the socket to be terminated',
    );
  });

  it('keeps a socket that answers its pings', async () => {
    const scheduler = new ManualScheduler();
    const result = await connectCsms({
      ...base,
      ca: pki.caCert,
      baseUrl: stub.url,
      identity: 'CS01',
      auth: { kind: 'basic', header: 'Basic good' },
    });
    if (!result.ok) throw new Error('did not open');
    let pongs = 0;
    result.socket.on('pong', () => pongs++);
    keepalive(result.socket, scheduler, 30_000);
    for (let i = 1; i <= 3; i++) {
      scheduler.advance(30_000);
      await waitFor(() => pongs === i, `pong ${String(i)}`);
    }
    expect(result.socket.readyState).toBe(result.socket.OPEN);
    result.socket.close();
  });
});
