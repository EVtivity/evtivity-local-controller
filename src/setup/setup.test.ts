// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createPrivateKey } from 'node:crypto';
import { rmSync } from 'node:fs';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PUBLIC_CA, testCsms, trustOf } from '../csms-link/connect.js';
import type { Bootstrap } from '../lib/bootstrap.js';
import { canonicalHost, inUrl, loopbackName, stationHosts, urlHost } from '../lib/host-names.js';
import { createTestPki, type TestPki } from '../testing/pki.js';
import { redeemSetupCode, type SetupCodeError } from './setup-code.js';
import { OWN_SETUP_KEY, SETUP_ID_KEY, loadSettings } from './settings.js';
import {
  STATION_CERTIFICATE_DAYS,
  makeStationCertificate,
  needsRenewal,
  parseStationCa,
} from './station-ca.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-23T12:00:00Z');
const passphrase = 'key-passphrase';

describe("the controller's own CA for the stations", () => {
  const make = (host: string, ca = first.ca as typeof first.ca | null, nowMs = NOW) =>
    makeStationCertificate({ ca, host, passphrase, nowMs });
  const first = makeStationCertificate({ ca: null, host: 'gw.example', passphrase, nowMs: NOW });

  it('signs a certificate for a name, an IPv4 and an IPv6 address; both keys are encrypted', () => {
    const ca = new X509Certificate(first.ca.cert);
    expect(ca.ca).toBe(true);
    for (const [host, named] of [
      ['gw.example', (c: X509Certificate) => c.checkHost('gw.example')],
      ['192.168.1.5', (c: X509Certificate) => c.checkIP('192.168.1.5')],
      ['fd00::5', (c: X509Certificate) => c.checkIP('fd00::5')],
    ] as const) {
      const { tls } = make(host);
      const leaf = new X509Certificate(tls.cert);
      expect(named(leaf), host).toBeDefined();
      expect([leaf.ca, leaf.checkIssued(ca), leaf.verify(ca.publicKey)]).toEqual([
        false,
        true,
        true,
      ]);
      expect(leaf.checkPrivateKey(createPrivateKey({ key: tls.key, passphrase }))).toBe(true);
    }
    for (const key of [first.ca.key, first.tls.key]) expect(key).toContain('BEGIN ENCRYPTED');
  });

  it('renews after two thirds of the life and for another name, with the same CA', () => {
    const served = first.tls;
    const at = (days: number, host = 'gw.example') =>
      needsRenewal({ ca: first.ca, served, host, nowMs: NOW + days * DAY });
    expect(at(1)).toBe(false);
    expect(at((STATION_CERTIFICATE_DAYS * 2) / 3 - 1)).toBe(false);
    expect(at((STATION_CERTIFICATE_DAYS * 2) / 3 + 1)).toBe(true);
    expect(at(1, 'other.example')).toBe(true);
    expect(make('gw.example', first.ca, NOW + 300 * DAY).ca).toEqual(first.ca);
  });

  it('never touches a certificate the operator uploaded', () => {
    const other = makeStationCertificate({ ca: null, host: 'gw.example', passphrase, nowMs: NOW });
    expect(
      needsRenewal({ ca: first.ca, served: other.tls, host: 'x', nowMs: NOW + 9_999 * DAY }),
    ).toBe(false);
  });

  it('reads a stored CA, and nothing else', () => {
    expect(parseStationCa(JSON.stringify(first.ca))).toEqual(first.ca);
    for (const bad of [undefined, '', '{', '{"cert":"x"}']) expect(parseStationCa(bad)).toBeNull();
  });
});

describe('the bootstrap file and what the admin page stored', () => {
  const page = { identity: 'LC-PAGE', csmsUrl: 'wss://page/ocpp', csmsCa: 'CA', password: 'p' };
  const store = (values: Record<string, string>) => ({
    getConfig: (key: string) => Promise.resolve(values[key] ?? null),
  });
  const file = (o: Partial<Bootstrap>): Bootstrap => ({ identity: 'LC-FILE', ...o }) as Bootstrap;
  const stored = { [SETUP_ID_KEY]: 'one', [OWN_SETUP_KEY]: JSON.stringify(page) };

  it('a file of the setup is a default: the page wins, a new setup wins over the page once', async () => {
    const setup = { id: 'one', mode: 'universal' as const };
    expect(await loadSettings(store(stored), file({ setup }), undefined)).toMatchObject({
      identity: 'LC-PAGE',
      csmsUrl: 'wss://page/ocpp',
      security: { profile: 2, password: 'p' },
      decidedMode: undefined,
      applied: null,
      locks: { csms: false, own: false },
    });
    const next = await loadSettings(
      store(stored),
      file({ setup: { id: 'two', mode: 'evtivity' } }),
      undefined,
    );
    expect(next).toMatchObject({ identity: 'LC-FILE', decidedMode: 'evtivity' });
    expect(next.applied).toEqual({
      [SETUP_ID_KEY]: 'two',
      [OWN_SETUP_KEY]: '',
      'lc:ownPasswords': '',
      // In the same commit: a power cut never loses what the next step has to clean up.
      'lc:csmsChanged': 'compare',
    });
  });

  it.each([
    [{ csmsUrl: 'wss://file/ocpp' }, { csms: true, own: true }],
    [{ mode: 'universal' as const }, { csms: false, own: true }],
    [{}, { csms: false, own: false }],
  ])('a file written by hand keeps what it sets: %o', async (o, locks) => {
    const settings = await loadSettings(store(stored), file(o), undefined);
    expect(settings.locks).toEqual(locks);
    expect(settings.identity).toBe(locks.own ? 'LC-FILE' : 'LC-PAGE');
    expect(settings.applied).toBeNull();
  });

  it('an unreadable record counts as none', async () => {
    const broken = store({ [OWN_SETUP_KEY]: '{"identity":' });
    expect((await loadSettings(broken, file({}), undefined)).identity).toBe('LC-FILE');
  });
});

describe('the name the stations connect to', () => {
  const interfaces = {
    'vEthernet (WSL)': [{ family: 'IPv4', address: '172.30.80.1', internal: false }],
    en0: [
      { family: 'IPv4', address: '192.168.1.5', internal: false },
      { family: 'IPv6', address: 'fe80::1', internal: false },
      { family: 'IPv4', address: '169.254.1.1', internal: false },
    ],
    lo0: [{ family: 'IPv4', address: '127.0.0.1', internal: true }],
  } as unknown as NonNullable<Parameters<typeof stationHosts>[0]['interfaces']>;
  const at = (browser: string | undefined, container = false, name = 'Gateway') =>
    stationHosts({ browser, container, name, interfaces });

  it('offers what others can reach, first the name the browser used', () => {
    expect(at('gw.lan:9443')).toEqual(['gw.lan', 'gateway', '192.168.1.5', '172.30.80.1']);
    expect(at('localhost:9443')).toEqual(['gateway', '192.168.1.5', '172.30.80.1']);
    // The inside of a container is known to nobody else.
    expect(at('192.168.1.9:9443', true)).toEqual(['192.168.1.9']);
    expect(at(undefined, true)).toEqual([]);
    // Windows allows an underscore in a computer name; the setup would refuse it.
    expect(at('gate_1:9443', false, 'GATE_1')).toEqual(['192.168.1.5', '172.30.80.1']);
  });

  it('G3 takes a DNS name, an IPv4 or an IPv6 address, in one form, and nothing else', () => {
    for (const [typed, host] of [
      ['Gateway.Site.example', 'gateway.site.example'],
      ['gw', 'gw'],
      [' 192.168.1.5 ', '192.168.1.5'],
      ['fd00:0:0::20', 'fd00::20'],
      ['[fd00::20]', 'fd00::20'],
    ] as const) {
      expect(canonicalHost(typed), typed).toBe(host);
      // As an address carries it and gives it back.
      expect(urlHost(`wss://${inUrl(host)}:8443/ocpp`)).toBe(host);
    }
    for (const bad of [
      'gw:8443',
      '1.2.3.4.5',
      '999.1.1.1',
      '1.2.3',
      'wss://gw',
      'a b',
      'gw/x',
      '',
      '-gw',
      'fd00::20::1',
      'x'.repeat(64),
    ]) {
      expect(canonicalHost(bad), bad).toBeNull();
    }
  });

  it('knows a name that means this computer everywhere', () => {
    for (const name of ['localhost', 'LOCALHOST', 'x.localhost', '127.0.0.1', '::1', '0.0.0.0']) {
      expect(loopbackName(name), name).toBe(true);
    }
    for (const name of ['gateway', 'localhost.example', '10.0.0.1']) {
      expect(loopbackName(name), name).toBe(false);
    }
  });
});

describe('the connection test', () => {
  let pki: TestPki;
  let server: Server;
  let url: string;
  beforeAll(async () => {
    pki = createTestPki();
    server = createServer({ cert: pki.csmsCert, key: pki.csmsKey });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    url = `wss://localhost:${String((server.address() as AddressInfo).port)}/ocpp`;
  });
  afterAll(() => {
    server.close();
    rmSync(pki.dir, { recursive: true, force: true });
  });

  it('passes with the CA that signed the CSMS, and says in plain words what is wrong', async () => {
    expect(await testCsms(url, pki.caCert)).toBeNull();
    const other = makeStationCertificate({ ca: null, host: 'x', passphrase, nowMs: Date.now() });
    expect((await testCsms(url, other.ca.cert))?.text).toContain('Choose the CA that signed it');
    // The test CA is no public authority.
    expect((await testCsms(url, PUBLIC_CA))?.text).toContain('signed by another CA');
    expect(await testCsms('wss://127.0.0.1:1/ocpp', pki.caCert)).toEqual({
      text: 'Nothing answers at this address. Check the address and that the CSMS is running.',
      detail: 'connect ECONNREFUSED 127.0.0.1:1',
    });
    const plain = url.replace('localhost', '127.0.0.1');
    expect((await testCsms(plain, pki.caCert))?.text ?? 'for another name').toContain('name');
  });

  it('a setup code goes to a CSMS of a private CA only with that CA, and is not used before', async () => {
    let got = 0;
    server.on('request', (req, res) => {
      req.resume();
      req.on('end', () => {
        got++;
        res.writeHead(404).end('{"code":"SETUP_CODE_INVALID"}');
      });
    });
    const csms = { address: url.replace('wss:', 'https:').replace('/ocpp', ''), code: 'X' };
    const about = async (ca?: string) =>
      redeemSetupCode({ ...csms, ...(ca === undefined ? {} : { ca }) }).then(
        () => null,
        (err: unknown) => (err as SetupCodeError).about,
      );
    const other = makeStationCertificate({ ca: null, host: 'x', passphrase, nowMs: Date.now() });
    expect(await about()).toBe('certificate');
    expect(await about(other.ca.cert)).toBe('certificate');
    expect(await about('no certificate')).toBe('certificate');
    expect(got).toBe(0);
    expect(await about(pki.caCert)).toBe('code');
    expect(got).toBe(1);
  });

  it('names a CA for every connection unless a person chose the public authorities', () => {
    expect(trustOf('PEM')).toEqual({ ca: 'PEM' });
    expect(trustOf(PUBLIC_CA)).toEqual({});
  });
});
