// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createPrivateKey, generateKeyPairSync, X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestPki } from '../testing/pki.js';
import { UPLOAD_MAX_BYTES, checkServerTls, parseStoredServerTls } from './server-certificate.js';

const pki = createTestPki();
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
const NOW = Date.now();
const base = {
  certPem: pki.lcServerCert,
  keyPem: pki.lcServerKey,
  host: 'lc01.site.test',
  nowMs: NOW,
  storePassphrase: 'store-passphrase',
};

describe('server certificate upload (Universal mode plan 5.4, Task 10)', () => {
  it('accepts a matching, valid certificate that names the host, and stores the key encrypted', () => {
    const result = checkServerTls(base);
    if (!result.ok) throw new Error(result.problem);
    expect(new X509Certificate(result.tls.cert).subject).toContain('lc01.site.test');
    expect(result.tls.key).toContain('ENCRYPTED PRIVATE KEY');
    expect(() => createPrivateKey({ key: result.tls.key, format: 'pem' })).toThrow();
    expect(() =>
      createPrivateKey({ key: result.tls.key, format: 'pem', passphrase: 'store-passphrase' }),
    ).not.toThrow();
    expect(parseStoredServerTls(JSON.stringify(result.tls))).toEqual(result.tls);
  });

  it('refuses a key of another certificate, another host, an expired certificate and oversize files', () => {
    expect(checkServerTls({ ...base, keyPem: pki.csmsKey })).toEqual({
      ok: false,
      problem: 'the key does not match the certificate',
    });
    expect(checkServerTls({ ...base, host: 'other.site.test' })).toMatchObject({ ok: false });
    expect(checkServerTls({ ...base, nowMs: NOW + 3 * 86_400_000 })).toEqual({
      ok: false,
      problem: 'the certificate is not valid now',
    });
    expect(checkServerTls({ ...base, certPem: 'x'.repeat(UPLOAD_MAX_BYTES + 1) })).toMatchObject({
      ok: false,
    });
    expect(checkServerTls({ ...base, certPem: 'not pem' })).toMatchObject({ ok: false });
    expect(checkServerTls({ ...base, keyPem: 'not pem' })).toMatchObject({ ok: false });
  });

  it('reads an unreadable stored upload as none', () => {
    expect(parseStoredServerTls(undefined)).toBeNull();
    expect(parseStoredServerTls('{')).toBeNull();
    expect(parseStoredServerTls('{"cert":1}')).toBeNull();
  });
});

describe('the RSA server certificate slot (A00.FR.421, T2)', () => {
  it('accepts an RSA pair of 2048 bits that names the host', () => {
    const result = checkServerTls({
      ...base,
      certPem: pki.lcServerRsaCert,
      keyPem: pki.lcServerRsaKey,
      rsa: true,
    });
    expect(result.ok).toBe(true);
  });

  it('refuses an EC key and an RSA key below 2048 bits', () => {
    expect(checkServerTls({ ...base, rsa: true })).toEqual({
      ok: false,
      problem: 'the key must be RSA of at least 2048 bits',
    });
    const short = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    expect(
      checkServerTls({ ...base, certPem: pki.lcServerRsaCert, keyPem: short, rsa: true }),
    ).toEqual({
      ok: false,
      problem: 'the key must be RSA of at least 2048 bits',
    });
  });
});
