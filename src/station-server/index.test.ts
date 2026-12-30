// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFile } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ManualClock } from '../lib/clock.js';
import { waitFor } from '../testing/csms-stub.js';
import { memoryLogger } from '../testing/fakes.js';
import { createTestPki, type TestPki } from '../testing/pki.js';
import { connectStation, freePort } from '../testing/station.js';
import {
  StationServer,
  clientAuthUsage,
  parseBasic,
  VIA,
  relayedHeaders,
  sharedProtocols,
  stationIdFromUrl,
  type AdmitRequest,
} from './index.js';
import { DEFAULT_ADDRESS_LIMITS, type AddressLimits } from './rate-limit.js';

describe('station URL, subprotocol and credential parsing', () => {
  it('takes the station id from <path>/<id> only', () => {
    expect(stationIdFromUrl('/ocpp/CS01', '/ocpp')).toBe('CS01');
    expect(stationIdFromUrl('/ocpp/CS%2A01', '/ocpp')).toBe('CS*01');
    expect(stationIdFromUrl('/ocpp/CS01?x=1', '/ocpp')).toBe('CS01');
    for (const bad of [
      '/ocpp',
      '/ocpp/',
      '/ocpp/a/b',
      '/other/CS01',
      '/ocpp/CS%2001',
      '/ocpp/%E0%A4%A',
      `/ocpp/${'x'.repeat(129)}`,
    ]) {
      expect(stationIdFromUrl(bad, '/ocpp'), bad).toBeNull();
    }
    expect(stationIdFromUrl(undefined, '/ocpp')).toBeNull();
  });

  it('LC.020 keeps the offered versions the LC supports, highest first', () => {
    expect(sharedProtocols('ocpp1.6, ocpp2.1,ocpp2.0.1')).toEqual([
      'ocpp2.1',
      'ocpp2.0.1',
      'ocpp1.6',
    ]);
    expect(sharedProtocols('ocpp1.6')).toEqual(['ocpp1.6']);
    expect(sharedProtocols('ocpp1.5, mqtt')).toEqual([]);
    expect(sharedProtocols(undefined)).toEqual([]);
  });

  it('L12 admits a client certificate only without an extended key usage or with clientAuth', () => {
    expect(clientAuthUsage(undefined)).toBe(true);
    expect(clientAuthUsage(['1.3.6.1.5.5.7.3.2'])).toBe(true);
    expect(clientAuthUsage(['1.3.6.1.5.5.7.3.1', '2.5.29.37.0'])).toBe(true);
    expect(clientAuthUsage(['1.3.6.1.5.5.7.3.1'])).toBe(false);
    expect(clientAuthUsage([])).toBe(false);
  });

  it('parses Basic credentials; the password may hold colons', () => {
    const header = `Basic ${Buffer.from('CS01:pa:ss').toString('base64')}`;
    expect(parseBasic(header)).toEqual({ header, username: 'CS01', password: 'pa:ss' });
    expect(parseBasic('Bearer x')).toBeNull();
    expect(parseBasic(`Basic ${Buffer.from('nouser').toString('base64')}`)).toBeNull();
    expect(parseBasic(undefined)).toBeNull();
  });
});

describe('the station TLS server', () => {
  let pki: TestPki;
  let server: StationServer | undefined;
  let port: number;
  const admitted: AdmitRequest[] = [];

  beforeAll(() => {
    pki = createTestPki();
  });
  afterAll(() => {
    rmSync(pki.dir, { recursive: true, force: true });
  });
  afterEach(async () => {
    await server?.stop();
    server = undefined;
    admitted.length = 0;
  });

  async function start(
    o: {
      refuseWith?: 401 | 503;
      limits?: AddressLimits;
      clock?: ManualClock;
      /** Accept only this password (else 401). */
      onlyPassword?: string;
      /** No station client CA in the bootstrap (L12). */
      noClientCa?: boolean;
    } = {},
  ): Promise<void> {
    port = await freePort();
    server = new StationServer({
      host: '127.0.0.1',
      port,
      path: '/ocpp',
      tls: {
        cert: pki.lcServerCert,
        key: pki.lcServerKey,
        ...(o.noClientCa === true ? {} : { clientCa: pki.caCert }),
      },
      isMember: (id) => id.startsWith('CS'),
      admit: (request) => {
        admitted.push(request);
        if (
          o.onlyPassword !== undefined &&
          request.credentials.basic?.password !== o.onlyPassword
        ) {
          return Promise.resolve({ accept: false, status: 401, reason: 'test' });
        }
        if (o.refuseWith !== undefined) {
          return Promise.resolve({ accept: false, status: o.refuseWith, reason: 'test' });
        }
        return Promise.resolve({
          accept: true,
          protocol: request.protocols[0] ?? 'ocpp2.1',
          proven: { what: 'password', by: 'csms' } as const,
          onOpen: () => undefined,
          onAbandon: () => undefined,
        });
      },
      logger: memoryLogger().logger,
      ...(o.limits === undefined ? {} : { limits: o.limits }),
      ...(o.clock === undefined ? {} : { clock: o.clock }),
      ...(o.onlyPassword === undefined
        ? {}
        : {
            verifyCachedPassword: (_id: string, password: string) =>
              Promise.resolve(password === o.onlyPassword ? 0 : null),
          }),
    });
    await server.start();
  }

  it('refuses a non-member (404) without asking for admission (F15)', async () => {
    await start();
    expect(await connectStation({ port, id: 'XX01', ca: pki.caCert, password: 'p' })).toMatchObject(
      { ok: false, status: 404 },
    );
    expect(
      await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'p', path: '/other' }),
    ).toMatchObject({ ok: false, status: 404 });
    expect(admitted).toEqual([]);
  });

  it('refuses a station with no credentials or a mismatched Basic user (401)', async () => {
    await start();
    expect(await connectStation({ port, id: 'CS01', ca: pki.caCert })).toMatchObject({
      ok: false,
      status: 401,
    });
    expect(
      await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'p', username: 'CS02' }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(admitted).toEqual([]);
  });

  it('passes Basic credentials and the shared versions to admission', async () => {
    await start();
    const result = await connectStation({
      port,
      id: 'CS01',
      ca: pki.caCert,
      password: 'secret',
      protocols: ['ocpp1.6', 'ocpp2.0.1'],
    });
    expect(result.ok && result.protocol).toBe('ocpp2.0.1');
    expect(admitted[0]).toMatchObject({
      stationId: 'CS01',
      protocols: ['ocpp2.0.1', 'ocpp1.6'],
      credentials: { basic: { username: 'CS01', password: 'secret' } },
    });
    if (result.ok) result.socket.close();
  });

  it('LCD-72 passes the simulator marker header to admission, and no other header', async () => {
    await start();
    const result = await connectStation({
      port,
      id: 'CS01',
      ca: pki.caCert,
      password: 'secret',
      headers: { 'X-Evtivity-Simulator': 'css', 'X-Other': 'x' },
    });
    expect(result.ok).toBe(true);
    expect(admitted[0]?.relayHeaders).toEqual({
      'x-evtivity-simulator': 'css',
      via: '1.1 evtivity-local-controller',
    });
    if (result.ok) result.socket.close();
  });

  it('LCD-72 relays nothing without the header', async () => {
    await start();
    const result = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'secret' });
    expect(admitted[0]?.relayHeaders).toEqual({ via: '1.1 evtivity-local-controller' });
    if (result.ok) result.socket.close();
  });

  it('LC.081 accepts a station certificate signed by the station CA whose common name is the station id', async () => {
    await start();
    const result = await connectStation({
      port,
      id: 'CS01',
      ca: pki.caCert,
      cert: pki.station('CS01'),
    });
    expect(result.ok).toBe(true);
    expect(admitted[0]?.credentials.certificate?.commonName).toBe('CS01');
    expect(admitted[0]?.credentials.basic).toBeUndefined();
    if (result.ok) result.socket.close();
  });

  it('L12 asks for no client certificate without a station client CA: a certificate alone is refused (401)', async () => {
    await start({ noClientCa: true });
    expect(
      await connectStation({ port, id: 'CS01', ca: pki.caCert, cert: pki.station('CS01') }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(admitted).toHaveLength(0);
  });

  it('refuses a certificate from another CA or for another station, even with a password (401)', async () => {
    await start();
    expect(
      await connectStation({
        port,
        id: 'CS01',
        ca: pki.caCert,
        cert: pki.rogueStation('CS01'),
        password: 'p',
      }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(
      await connectStation({ port, id: 'CS01', ca: pki.caCert, cert: pki.station('CS02') }),
    ).toMatchObject({ ok: false, status: 401 });
    expect(admitted).toEqual([]);
  });

  it('answers a plain HTTPS request with 404', async () => {
    await start();
    const { request } = await import('node:https');
    const status = await new Promise<number | undefined>((resolve) => {
      request(
        { host: '127.0.0.1', port, path: '/', ca: pki.caCert, servername: 'localhost' },
        (res) => {
          res.resume();
          resolve(res.statusCode);
        },
      ).end();
    });
    expect(status).toBe(404);
  });

  describe('per-source-address limits (H2, LCD-28)', () => {
    const wrong = (id = 'CS01') => connectStation({ port, id, ca: pki.caCert, password: 'guess' });

    it('locks one address out for one station id after 3 refused passwords', async () => {
      const clock = new ManualClock(1_000_000);
      await start({ refuseWith: 401, clock });
      for (let i = 0; i < 3; i++) expect(await wrong()).toMatchObject({ ok: false, status: 401 });
      expect(admitted).toHaveLength(3);
      expect(await wrong()).toMatchObject({ ok: false, status: 429 });
      expect(admitted).toHaveLength(3);
      clock.advance(DEFAULT_ADDRESS_LIMITS.lockoutMs - 1);
      expect(await wrong()).toMatchObject({ ok: false, status: 429 });
      clock.advance(1);
      expect(await wrong()).toMatchObject({ ok: false, status: 401 });
      expect(admitted).toHaveLength(4);
    });

    it('a member whose password matches its cached hash passes the limits a guessing device spent', async () => {
      await start({ onlyPassword: 'real', clock: new ManualClock(0) });
      const first = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'real' });
      expect(first.ok).toBe(true);
      if (first.ok) first.socket.terminate();
      for (let i = 0; i < 3; i++) expect(await wrong()).toMatchObject({ status: 401 });
      expect(await wrong()).toMatchObject({ status: 429 });
      const again = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'real' });
      expect(again.ok).toBe(true);
      if (again.ok) again.socket.terminate();
      expect(admitted).toHaveLength(5);
    });

    it('lets at most the budget of parallel wrong-password upgrades reach the CSMS', async () => {
      const holds: (() => void)[] = [];
      port = await freePort();
      server = new StationServer({
        host: '127.0.0.1',
        port,
        path: '/ocpp',
        tls: { cert: pki.lcServerCert, key: pki.lcServerKey, clientCa: pki.caCert },
        isMember: () => true,
        admit: (request) => {
          admitted.push(request);
          return new Promise((resolve) => {
            holds.push(() => {
              resolve({ accept: false, status: 401, reason: 'test' });
            });
          });
        },
        logger: memoryLogger().logger,
        clock: new ManualClock(0),
      });
      await server.start();
      const statuses: number[] = [];
      const attempts = Array.from({ length: 8 }, () =>
        wrong().then((r) => {
          if (!r.ok && r.status !== undefined) statuses.push(r.status);
          return r;
        }),
      );
      // The three that arrive first are held at admission; the other five are refused at once.
      await waitFor(() => statuses.length === 5 && admitted.length === 3, 'the refusals');
      expect(statuses).toEqual([429, 429, 429, 429, 429]);
      for (const release of holds) release();
      await Promise.all(attempts);
      expect(statuses.slice(5)).toEqual([401, 401, 401]);
      expect(await wrong()).toMatchObject({ status: 429 });
      expect(admitted).toHaveLength(3);
    });

    it('releases a reserved check when the CSMS accepts the password', async () => {
      await start({ clock: new ManualClock(0) });
      for (let i = 0; i < 5; i++) {
        const ok = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'p' });
        expect(ok.ok).toBe(true);
        if (ok.ok) ok.socket.terminate();
      }
      expect(admitted).toHaveLength(5);
    });

    it('does not count local refusals (no credentials, a Basic user that is not the station id)', async () => {
      await start({ refuseWith: 401, clock: new ManualClock(0) });
      for (let i = 0; i < 3; i++) {
        expect(await connectStation({ port, id: 'CS01', ca: pki.caCert })).toMatchObject({
          status: 401,
        });
        expect(
          await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'p', username: 'X' }),
        ).toMatchObject({ status: 401 });
      }
      expect(admitted).toEqual([]);
      expect(await wrong()).toMatchObject({ ok: false, status: 401 });
      expect(admitted).toHaveLength(1);
    });

    it('does not count refusals other than 401 as failures', async () => {
      await start({ refuseWith: 503, clock: new ManualClock(0) });
      for (let i = 0; i < 5; i++) expect(await wrong()).toMatchObject({ status: 503 });
      expect(admitted).toHaveLength(5);
    });

    it('refuses an address over its upgrade rate with 429 until the window ends', async () => {
      const clock = new ManualClock(0);
      await start({
        clock,
        limits: { ...DEFAULT_ADDRESS_LIMITS, upgradesPerWindow: 3 },
      });
      // Non-member probes count as upgrades too (404).
      expect(await wrong('XX01')).toMatchObject({ status: 404 });
      for (let i = 0; i < 2; i++) {
        const ok = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'p' });
        expect(ok.ok).toBe(true);
        if (ok.ok) ok.socket.terminate();
      }
      expect(await wrong()).toMatchObject({ ok: false, status: 429 });
      expect(admitted).toHaveLength(2);
      clock.advance(DEFAULT_ADDRESS_LIMITS.upgradeWindowMs);
      expect(await wrong('XX01')).toMatchObject({ status: 404 });
    });

    it('L8 counts plain HTTPS requests (published firmware) in the address window and refuses with 429', async () => {
      await start({
        clock: new ManualClock(0),
        limits: { ...DEFAULT_ADDRESS_LIMITS, upgradesPerWindow: 2 },
      });
      const codes: number[] = [];
      for (let i = 0; i < 3; i++) {
        codes.push(
          await new Promise<number>((resolve, reject) => {
            httpsRequest(
              { host: '127.0.0.1', port, path: '/firmware/x', ca: pki.caCert },
              (res) => {
                res.resume();
                resolve(res.statusCode ?? 0);
              },
            )
              .on('error', reject)
              .end();
          }),
        );
      }
      expect(codes).toEqual([404, 404, 429]);
    });

    it('runs no more than one cache verification per address for a locked-out device', async () => {
      const holds: (() => void)[] = [];
      let verifications = 0;
      port = await freePort();
      server = new StationServer({
        host: '127.0.0.1',
        port,
        path: '/ocpp',
        tls: { cert: pki.lcServerCert, key: pki.lcServerKey, clientCa: pki.caCert },
        isMember: () => true,
        admit: (request) => {
          admitted.push(request);
          return Promise.resolve({ accept: false, status: 401, reason: 'test' });
        },
        verifyCachedPassword: () => {
          verifications++;
          return new Promise((resolve) => {
            holds.push(() => {
              resolve(null);
            });
          });
        },
        logger: memoryLogger().logger,
        clock: new ManualClock(0),
      });
      await server.start();
      for (let i = 0; i < 3; i++) expect(await wrong()).toMatchObject({ status: 401 });
      expect(verifications).toBe(0);
      const statuses: number[] = [];
      const locked = Array.from({ length: 5 }, () =>
        wrong().then((r) => {
          if (!r.ok && r.status !== undefined) statuses.push(r.status);
        }),
      );
      // One verification runs (held); the other four are refused without a KDF run.
      await waitFor(() => statuses.length === 4, 'the refusals');
      expect(verifications).toBe(1);
      expect(server.trust.skipped).toBe(4);
      for (const release of holds) release();
      await Promise.all(locked);
      expect(statuses).toEqual([429, 429, 429, 429, 429]);
      expect(admitted).toHaveLength(3);
    });

    it('never trusts a password admitted only without authentication (LC.061)', async () => {
      for (const verified of [false, true]) {
        let unverifiedOpen = true;
        port = await freePort();
        server = new StationServer({
          host: '127.0.0.1',
          port,
          path: '/ocpp',
          tls: { cert: pki.lcServerCert, key: pki.lcServerKey, clientCa: pki.caCert },
          isMember: () => true,
          admit: (request) =>
            Promise.resolve(
              unverifiedOpen && request.credentials.basic?.password === 'guess'
                ? {
                    accept: true as const,
                    protocol: request.protocols[0] ?? 'ocpp2.1',
                    proven: verified ? ({ what: 'password', by: 'csms' } as const) : null,
                    onOpen: () => undefined,
                    onAbandon: () => undefined,
                  }
                : { accept: false as const, status: 401 as const, reason: 'wrong' },
            ),
          logger: memoryLogger().logger,
          clock: new ManualClock(0),
        });
        await server.start();
        const guess = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'guess' });
        if (guess.ok) guess.socket.terminate();
        unverifiedOpen = false;
        // Refusals for other members lock the address out (5 per address) and leave CS01's entry.
        for (let i = 2; i <= 6; i++) {
          const bad = await connectStation({
            port,
            id: `CS0${String(i)}`,
            ca: pki.caCert,
            password: 'bad',
          });
          expect(bad).toMatchObject({ status: 401 });
        }
        // Locked out: only a trusted password passes the limits, and an unverified one is not.
        const again = await connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'guess' });
        expect(again).toMatchObject({ status: verified ? 401 : 429 });
        await server.stop();
        server = undefined;
      }
    });

    it('drops the trust of a password the CSMS refuses later (rotated at the CSMS)', async () => {
      let csmsAccepts = true;
      port = await freePort();
      server = new StationServer({
        host: '127.0.0.1',
        port,
        path: '/ocpp',
        tls: { cert: pki.lcServerCert, key: pki.lcServerKey, clientCa: pki.caCert },
        isMember: () => true,
        admit: (request) => {
          admitted.push(request);
          return Promise.resolve(
            csmsAccepts
              ? {
                  accept: true as const,
                  protocol: request.protocols[0] ?? 'ocpp2.1',
                  proven: { what: 'password', by: 'csms' } as const,
                  onOpen: () => undefined,
                  onAbandon: () => undefined,
                }
              : { accept: false as const, status: 401 as const, reason: 'rotated' },
          );
        },
        logger: memoryLogger().logger,
        clock: new ManualClock(0),
      });
      await server.start();
      const real = () => connectStation({ port, id: 'CS01', ca: pki.caCert, password: 'real' });
      const first = await real();
      if (first.ok) first.socket.terminate();
      csmsAccepts = false;
      for (let i = 0; i < 3; i++) expect(await real()).toMatchObject({ status: 401 });
      expect(await real()).toMatchObject({ status: 429 });
      expect(admitted).toHaveLength(4);
    });
  });
});

describe('relayedHeaders (LCD-72)', () => {
  it('adds its own Via and keeps only the simulator marker, a single visible ASCII value within the cap', () => {
    expect(relayedHeaders({ 'x-evtivity-simulator': 'css', 'x-other': 'y' })).toEqual({
      'x-evtivity-simulator': 'css',
      via: VIA,
    });
    expect(relayedHeaders({ 'x-evtivity-simulator': 'a'.repeat(64) })).toEqual({
      'x-evtivity-simulator': 'a'.repeat(64),
      via: VIA,
    });
    expect(relayedHeaders({ 'x-evtivity-simulator': 'a'.repeat(65) })).toEqual({ via: VIA });
    expect(relayedHeaders({ 'x-evtivity-simulator': 'c s' })).toEqual({ via: VIA });
    expect(relayedHeaders({ 'x-evtivity-simulator': '' })).toEqual({ via: VIA });
    expect(relayedHeaders({ via: '1.1 forged' })).toEqual({ via: VIA });
    expect(relayedHeaders({})).toEqual({ via: VIA });
  });
});

describe('a trust change while the CSMS side opens (profile 3 plan, P5)', () => {
  let pki: TestPki;
  beforeAll(() => {
    pki = createTestPki();
  });
  afterAll(() => {
    rmSync(pki.dir, { recursive: true, force: true });
  });

  it('decides again before the connection counts as open: a certificate denied meanwhile is closed (1008) and its admission abandoned', async () => {
    const port = await freePort();
    const denied = new Set<string>();
    let release: () => void = () => undefined;
    let admitting = false;
    const opened: string[] = [];
    const abandoned: string[] = [];
    const server = new StationServer({
      host: '127.0.0.1',
      port,
      path: '/ocpp',
      tls: { cert: pki.lcServerCert, key: pki.lcServerKey, clientCa: pki.caCert },
      trust: () => ({
        cas: [new X509Certificate(pki.caCert)],
        csoName: '',
        denied,
        profileOf: () => 3,
        namesOf: (id: string) => new Set([id]),
        blocked: new Set(),
        csmsDecides: false,
        csmsAuthorities: new Set(),
      }),
      isMember: () => true,
      admit: (request) =>
        new Promise((resolve) => {
          admitting = true;
          release = () => {
            resolve({
              accept: true,
              protocol: request.protocols[0] ?? 'ocpp2.1',
              proven: { what: 'password', by: 'csms' } as const,
              onOpen: () => opened.push(request.stationId),
              onAbandon: () => abandoned.push(request.stationId),
            });
          };
        }),
      logger: memoryLogger().logger,
    });
    await server.start();
    try {
      const pending = connectStation({
        port,
        id: 'CS01',
        ca: pki.caCert,
        cert: pki.station('CS01'),
      });
      await waitFor(() => admitting, 'the admission to start');
      denied.add(new X509Certificate(pki.station('CS01').cert).fingerprint256);
      release();
      const result = await pending;
      if (result.ok) {
        const code = await new Promise<number>((resolve) => {
          if (result.socket.readyState === result.socket.CLOSED) resolve(1006);
          else
            result.socket.once('close', (c) => {
              resolve(c);
            });
        });
        expect(code).toBe(1008);
      }
      await waitFor(() => abandoned.length === 1, 'the admission to be abandoned');
      expect(opened).toEqual([]);
      expect(server.recheck()).toEqual([]);
    } finally {
      await server.stop();
    }
  });
});

describe('the request for a client certificate', () => {
  const pki = createTestPki();
  afterAll(() => {
    rmSync(pki.dir, { recursive: true, force: true });
  });

  it('goes out only while there is a CA to check it with', async () => {
    const port = await freePort();
    const server = new StationServer({
      host: '127.0.0.1',
      port,
      path: '/ocpp',
      tls: { cert: pki.lcServerCert, key: pki.lcServerKey },
      isMember: () => true,
      admit: () => Promise.resolve({ accept: false, status: 401, reason: 'not under test' }),
      logger: memoryLogger().logger,
    });
    await server.start();
    /** Whether the handshake has a CertificateRequest. */
    const asks = async (): Promise<boolean> =>
      new Promise((resolve, reject) => {
        execFile(
          'openssl',
          ['s_client', '-connect', `127.0.0.1:${String(port)}`, '-tls1_2', '-msg'],
          { encoding: 'utf8' },
          (_err, out) => {
            if (!out.includes('BEGIN CERTIFICATE')) reject(new Error('no handshake'));
            else resolve(out.includes('CertificateRequest'));
          },
        ).stdin?.end();
      });
    try {
      expect(await asks()).toBe(false);
      server.setClientCa(pki.caCert);
      expect(await asks()).toBe(true);
      server.setClientCa(undefined);
      expect(await asks()).toBe(false);
    } finally {
      await server.stop();
    }
  });
});

describe('guesses beside a certificate in EVtivity mode (S26)', () => {
  const pki = createTestPki();
  afterAll(() => {
    rmSync(pki.dir, { recursive: true, force: true });
  });
  /** `authority`: the CSMS signs with the test CA. The CSMS here knows one password for each station. */
  async function serve(o: { profile3?: string[] } = {}) {
    const port = await freePort();
    const heard: { stationId: string; password: string | undefined; certificate: boolean }[] = [];
    const server = new StationServer({
      host: '127.0.0.1',
      port,
      path: '/ocpp',
      tls: { cert: pki.lcServerCert, key: pki.lcServerKey, clientCa: pki.caCert },
      trust: () => ({
        cas: [new X509Certificate(pki.caCert)],
        csoName: '',
        denied: new Set(),
        profileOf: () => 2,
        namesOf: (id: string) => new Set([id]),
        blocked: new Set(),
        csmsDecides: true,
        csmsAuthorities: new Set(),
      }),
      isMember: () => true,
      admit: ({ stationId, credentials, protocols }) => {
        const { basic, certificate } = credentials;
        heard.push({
          stationId,
          password: basic?.password,
          certificate: certificate !== undefined,
        });
        const right =
          o.profile3?.includes(stationId) === true
            ? certificate !== undefined
            : basic?.password === 'right';
        return Promise.resolve(
          right
            ? {
                accept: true as const,
                protocol: protocols[0] ?? 'ocpp2.1',
                // As the member connections say it: with both nobody knows which one was taken.
                proven: {
                  what: certificate === undefined ? 'password' : 'either',
                  by: 'csms',
                } as const,
                onOpen: () => undefined,
                onAbandon: () => undefined,
              }
            : { accept: false as const, status: 401 as const, reason: 'refused' },
        );
      },
      logger: memoryLogger().logger,
    });
    await server.start();
    const connect = async (id: string, password: string, cert = pki.station(id)) => {
      const result = await connectStation({ port, id, ca: pki.caCert, password, cert });
      return result.ok ? 101 : result.status;
    };
    return { server, connect, heard };
  }

  it.each([
    ['that counts', () => pki.station('CS01')],
    ['that does not', () => pki.rogueStation('CS09')],
  ])('reach the limit with a certificate %s', async (_name, cert) => {
    const { server, connect, heard } = await serve();
    try {
      for (let i = 0; i < DEFAULT_ADDRESS_LIMITS.failuresPerPair; i++) {
        expect(await connect('CS01', `guess ${String(i)}`, cert())).toBe(401);
      }
      const last = await connect('CS01', 'right', cert());
      // Beside a certificate that counts, that one goes on alone; no password is heard any more.
      expect(last).toBe(_name === 'that counts' ? 401 : 429);
      expect(heard.filter((h) => h.password !== undefined)).toHaveLength(
        DEFAULT_ADDRESS_LIMITS.failuresPerPair,
      );
      // Another charger behind the same address still gets in.
      expect(await connect('CS02', 'right')).toBe(101);
    } finally {
      await server.stop();
    }
  });

  it('never lock a charger out that signs in with its certificate', async () => {
    const { server, connect, heard } = await serve({ profile3: ['CS01'] });
    try {
      for (let i = 0; i < DEFAULT_ADDRESS_LIMITS.failuresPerPair; i++) {
        expect(await connect('CS01', `guess ${String(i)}`, pki.rogueStation('CS01'))).toBe(401);
      }
      expect(await connect('CS01', 'whatever')).toBe(101);
      expect(heard.at(-1)).toEqual({
        stationId: 'CS01',
        password: undefined,
        certificate: true,
      });
    } finally {
      await server.stop();
    }
  });

  it('are not trusted after a sign-in with the certificate beside them', async () => {
    const { server, connect } = await serve({ profile3: ['CS01'] });
    try {
      expect(await connect('CS01', 'wrong')).toBe(101);
      expect(await server.trust.matches('127.0.0.1', 'CS01', 'wrong')).toBe(false);
    } finally {
      await server.stop();
    }
  });
});
