// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { OwnSignIn } from '../csms-link/own-sign-in.js';
import { MemoryInternalStore, memoryLogger } from '../testing/fakes.js';
import { createTestPki } from '../testing/pki.js';
import { OwnCertificates, OWN_REQUESTS_KEY, RENEWED_RECONNECT_MS } from './own-certificate.js';

const pki = createTestPki();
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
const DAY = 86_400_000;

let store: MemoryInternalStore;
let signIn: OwnSignIn;
let requests: Record<string, unknown>[];
let reconnects: number[];
let now: number;
let roots: X509Certificate[];
let own: OwnCertificates;

beforeEach(() => {
  store = new MemoryInternalStore();
  const { logger } = memoryLogger();
  signIn = new OwnSignIn({
    password: null,
    bootstrap: { kind: 'basic', header: 'x' },
    store,
    logger,
    onDiscarded: () => undefined,
  });
  requests = [];
  reconnects = [];
  now = Date.now();
  roots = [new X509Certificate(pki.caCert)];
  own = new OwnCertificates({
    store,
    link: {
      call: (action, payload) => {
        expect(action).toBe('SignCertificate');
        requests.push(payload);
        return Promise.resolve({ status: 'Accepted' });
      },
    },
    signIn,
    identity: 'LC01',
    organization: () => 'VoltPark GmbH',
    roots: () => roots,
    now: () => now,
    reconnect: (ms) => reconnects.push(ms),
    logger,
  });
});

/** Requests a certificate and signs it as the CSMS does. */
async function sign(
  o: { ca?: 'ca' | 'rogue' | 'inter'; subject?: string; extensions?: string } = {},
): Promise<string> {
  await own.request();
  return pki.signCsr(String(requests.at(-1)?.['csr']), {
    ca: o.ca ?? 'ca',
    extensions: o.extensions ?? 'extendedKeyUsage=clientAuth',
    ...(o.subject === undefined ? {} : { subject: o.subject }),
  });
}

describe('OwnCertificates', () => {
  it('asks under its identity and the organization of the CSMS, with no other name', async () => {
    await own.request();
    expect(requests[0]).toMatchObject({ certificateType: 'ChargingStationCertificate' });
    const text = execFileSync('openssl', ['req', '-noout', '-text', '-verify'], {
      input: String(requests[0]?.['csr']),
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    expect(text).toMatch(/Subject: O ?= ?VoltPark GmbH, CN ?= ?LC01/);
    expect(text).toMatch(/ASN1 OID: secp384r1/);
    expect(text).not.toMatch(/Alternative/);
  });

  it('installs what the CSMS signed, and takes the same one twice when its answer was lost', async () => {
    const cert = await sign();
    expect(await own.onCertificateSigned(cert)).toEqual({ status: 'Accepted' });
    expect(await own.onCertificateSigned(cert)).toEqual({ status: 'Accepted' });
    expect(signIn.newest()?.cert).toBe(cert);
    // On its password it waits for the CSMS.
    expect(reconnects).toEqual([]);
    expect(store.internal(OWN_REQUESTS_KEY)).toBe('');
  });

  it('takes the answer to either of two requests, also after a start', async () => {
    const first = await sign();
    await own.request();
    expect(await own.onCertificateSigned(first)).toEqual({ status: 'Accepted' });
    // The newer request is still open, the used one is not.
    const second = pki.signCsr(String(requests.at(-1)?.['csr']), {
      ca: 'ca',
      extensions: 'extendedKeyUsage=clientAuth',
    });
    expect(await own.onCertificateSigned(second)).toEqual({ status: 'Accepted' });
    expect(await own.onCertificateSigned(first)).toMatchObject({ reason: 'key mismatch' });
  });

  it('ends the requests before the one that was answered', async () => {
    const first = await sign();
    expect(await own.onCertificateSigned(await sign())).toEqual({ status: 'Accepted' });
    expect(await own.onCertificateSigned(first)).toMatchObject({ reason: 'key mismatch' });
  });

  it('signs in with a renewed one by itself (A02.FR.08)', async () => {
    await own.onCertificateSigned(await sign());
    await signIn.use();
    signIn.auth();
    await signIn.accepted();
    await own.onCertificateSigned(await sign());
    expect(reconnects).toEqual([RENEWED_RECONNECT_MS]);
  });

  it('goes by an authority above that one of its roots signed', async () => {
    const leaf = await sign({ ca: 'inter' });
    expect((await own.onCertificateSigned(leaf)).status).toBe('Rejected');
    expect(await own.onCertificateSigned(leaf + pki.intermediateCaCert)).toEqual({
      status: 'Accepted',
    });
  });

  it('refuses what it could not sign in with, and keeps the request open', async () => {
    const cases: [string, () => Promise<string>][] = [
      ['no certificate', () => Promise.resolve('x')],
      ['key mismatch', () => Promise.resolve(pki.lcClientCert)],
      ['name mismatch', () => sign({ subject: '/CN=LC02' })],
      ['no clientAuth', () => sign({ extensions: 'extendedKeyUsage=serverAuth' })],
      ['not valid now', () => sign({ extensions: 'basicConstraints=critical,CA:TRUE' })],
      ['unknown authority', () => sign({ ca: 'rogue' })],
    ];
    for (const [reason, make] of cases) {
      expect(await own.onCertificateSigned(await make()), reason).toEqual({
        status: 'Rejected',
        reason,
      });
    }
    const good = await sign();
    now += 30 * DAY;
    expect(await own.onCertificateSigned(good)).toMatchObject({ reason: 'not valid now' });
    now -= 60 * DAY;
    expect(await own.onCertificateSigned(good)).toMatchObject({ reason: 'not valid now' });
    now += 30 * DAY;
    expect(await own.onCertificateSigned(good)).toEqual({ status: 'Accepted' });
  });
});
