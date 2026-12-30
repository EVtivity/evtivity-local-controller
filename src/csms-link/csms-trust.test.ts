// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { MemoryInternalStore, memoryLogger } from '../testing/fakes.js';
import { createTestPki } from '../testing/pki.js';
import { CSMS_ROOTS_KEY, CsmsTrust, MAX_CSMS_ROOTS, rootHash } from './csms-trust.js';

const pki = createTestPki();
const more = createTestPki();
afterAll(() => {
  for (const { dir } of [pki, more]) rmSync(dir, { recursive: true, force: true });
});
// OpenSSL dates a certificate to the second it was made.
const NOW = Date.now() + 1000;
const DAY = 86_400_000;
const fingerprint = (pem: string): string => new X509Certificate(pem).fingerprint256;

function trustOf(store = new MemoryInternalStore()): CsmsTrust {
  return new CsmsTrust({ setup: pki.caCert, store, logger: memoryLogger().logger });
}
const listed = (trust: CsmsTrust): string[] => trust.roots().map((root) => root.fingerprint256);
const hashOf = (pem: string) => {
  const hash = rootHash(new X509Certificate(pem));
  if (hash === null) throw new Error('no hash');
  return hash;
};

describe('CsmsTrust', () => {
  it('adds a root beside the one of the setup, uses it at once and after a start', async () => {
    const store = new MemoryInternalStore();
    const trust = trustOf(store);
    expect(listed(trust)).toEqual([fingerprint(pki.caCert)]);
    expect(await trust.install(pki.rogueCaCert, NOW)).toBeNull();
    for (const one of [trust, trustOf(store)]) {
      expect(listed(one)).toEqual([pki.caCert, pki.rogueCaCert].map(fingerprint));
      // What it lists is what a connection goes by.
      const anchors = one.ca().match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g);
      expect(anchors?.map(fingerprint)).toEqual(listed(one));
    }
  });

  it('takes the same root once', async () => {
    const trust = trustOf();
    expect(await trust.install(pki.caCert, NOW)).toBeNull();
    await trust.install(pki.rogueCaCert, NOW);
    expect(await trust.install(pki.rogueCaCert, NOW)).toBeNull();
    expect(listed(trust)).toHaveLength(2);
  });

  it('refuses what is no root it could go by', async () => {
    const trust = trustOf();
    const cases: [string, string, number?][] = [
      ['not one certificate', 'x'],
      ['not one certificate', pki.rogueCaCert + pki.caCert],
      ['not a root', pki.csmsCert],
      ['not a root', pki.intermediateCaCert],
      ['not valid yet', pki.rogueCaCert, NOW - 30 * DAY],
      ['expired', pki.rogueCaCert, NOW + 30 * DAY],
    ];
    for (const [reason, pem, now] of cases) {
      expect(await trust.install(pem, now ?? NOW), reason).toBe(reason);
    }
    expect(listed(trust)).toEqual([fingerprint(pki.caCert)]);
  });

  it('never makes room by dropping a root that counts', async () => {
    const trust = trustOf();
    const make = (n: number): string => {
      const args = ['req', '-x509', '-new', '-key', join(pki.dir, 'ca.key')];
      return execFileSync('openssl', [...args, '-subj', `/CN=Root ${String(n)}`, '-days', '2'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    };
    for (let n = 0; n < MAX_CSMS_ROOTS; n++) expect(await trust.install(make(n), NOW)).toBeNull();
    expect(await trust.install(make(99), NOW)).toBe('too many roots');
    expect(listed(trust)).toHaveLength(MAX_CSMS_ROOTS + 1);
  });

  it('deletes an installed root, never the one of the setup or of its connection', async () => {
    const trust = trustOf();
    await trust.install(pki.rogueCaCert, NOW);
    const [setup, installed] = [hashOf(pki.caCert), hashOf(pki.rogueCaCert)];
    const inUse = fingerprint(pki.caCert);
    expect(await trust.remove(setup, null)).toBe('Failed');
    // It cannot say which one its connection goes by.
    expect(await trust.remove(installed, null)).toBe('Failed');
    expect(await trust.remove(installed, fingerprint(pki.rogueCaCert))).toBe('Failed');
    expect(await trust.remove(hashOf(more.caCert), inUse)).toBe('NotFound');
    expect(await trust.remove(installed, inUse)).toBe('Accepted');
    expect(listed(trust)).toEqual([inUse]);
  });

  it('goes on with the root of the setup when the stored ones do not read', () => {
    for (const text of ['{', '{}', '["x"]']) {
      const store = new MemoryInternalStore();
      store.values.set(CSMS_ROOTS_KEY, text);
      expect(listed(trustOf(store))).toEqual([fingerprint(pki.caCert)]);
    }
  });
});

describe('rootHash', () => {
  it('hashes as OpenSSL does for an OCSP CertID', () => {
    const ca = join(pki.dir, 'ca.crt');
    const text = execFileSync(
      'openssl',
      ['ocsp', '-sha256', '-issuer', ca, '-cert', ca, '-req_text', '-no_nonce'],
      { encoding: 'utf8' },
    );
    const field = (name: string): string | undefined =>
      new RegExp(`${name}: ([0-9A-F]+)`).exec(text)?.[1]?.toLowerCase().replace(/^0+/, '');
    const hash = hashOf(pki.caCert);
    expect(hash.issuerNameHash.replace(/^0+/, '')).toBe(field('Issuer Name Hash'));
    expect(hash.issuerKeyHash.replace(/^0+/, '')).toBe(field('Issuer Key Hash'));
    expect(hash.serialNumber).toBe(field('Serial Number'));
  });
});
