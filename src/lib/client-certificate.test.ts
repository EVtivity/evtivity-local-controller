// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import { rmSync } from 'node:fs';
import { afterAll, describe, expect, it } from 'vitest';
import { createTestPki } from '../testing/pki.js';
import {
  ControllerClientCertificate,
  LC_CLIENT_KEY,
  checkClientTls,
} from './client-certificate.js';

const pki = createTestPki();
afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});
const NOW = Date.now();
const base = {
  certPem: pki.lcClientCert,
  keyPem: pki.lcClientKey,
  nowMs: NOW,
  storePassphrase: 'store-passphrase',
};

function memoryStore(seed: Record<string, string> = {}) {
  const values = new Map<string, string>(Object.entries(seed));
  return {
    values,
    internal: (key: `lc:${string}`) => values.get(key),
    setInternal: (entries: Record<`lc:${string}`, string>) => {
      for (const [k, v] of Object.entries(entries)) values.set(k, v);
      return Promise.resolve();
    },
  };
}

describe('controller client certificate (profile 3 plan, D1 (a), P4, P6)', () => {
  it('accepts a matching client certificate and stores its key encrypted', () => {
    const result = checkClientTls(base);
    if (!result.ok) throw new Error(result.problem);
    expect(result.stored.key).toContain('ENCRYPTED PRIVATE KEY');
    expect(result.stored.key).not.toContain(pki.lcClientKey.split('\n')[1]);
  });

  it('refuses another key, a server-only, a CA or an expired certificate, and oversize files', () => {
    expect(checkClientTls({ ...base, keyPem: pki.csmsKey })).toEqual({
      ok: false,
      problem: 'the key does not match the certificate',
    });
    expect(checkClientTls({ ...base, certPem: pki.csmsCert, keyPem: pki.csmsKey })).toEqual({
      ok: false,
      problem: 'the certificate does not allow client authentication',
    });
    expect(checkClientTls({ ...base, nowMs: NOW + 30 * 24 * 3600 * 1000 })).toEqual({
      ok: false,
      problem: 'the certificate is not valid now',
    });
    expect(checkClientTls({ ...base, certPem: 'x' })).toEqual({
      ok: false,
      problem: 'no PEM certificate found',
    });
    expect(checkClientTls({ ...base, keyPem: 'x'.repeat(70_000) })).toEqual({
      ok: false,
      problem: 'a file is larger than 64 KiB',
    });
    expect(checkClientTls({ ...base, keyPem: 'not a key' })).toEqual({
      ok: false,
      problem: 'the key does not open',
    });
  });

  it('presents the stored certificate only while it is valid (P6)', async () => {
    const store = memoryStore();
    const client = new ControllerClientCertificate({ store, passphrase: 'store-passphrase' });
    expect(client.current(NOW)).toBeNull();
    const result = checkClientTls(base);
    if (!result.ok) throw new Error(result.problem);
    expect(await client.set(result.stored)).toBeNull();
    expect(store.values.has(LC_CLIENT_KEY)).toBe(true);
    expect(client.current(NOW)).toMatchObject({ passphrase: 'store-passphrase' });
    const end = new X509Certificate(pki.lcClientCert).validToDate.getTime();
    expect(client.current(end)).toBeNull();
    expect(client.describe()?.subject).toContain('LC01');
  });

  it('an unreadable upload presents nothing, and the bootstrap one wins', async () => {
    const unreadable = new ControllerClientCertificate({
      store: memoryStore({ [LC_CLIENT_KEY]: '{' }),
      passphrase: 'p',
    });
    expect(unreadable.current(NOW)).toBeNull();
    const boot = new ControllerClientCertificate({
      store: memoryStore(),
      bootstrap: { cert: pki.lcClientCert, key: pki.lcClientKey },
    });
    expect(boot.fromBootstrap()).toBe(true);
    expect(boot.current(NOW)?.cert).toBe(pki.lcClientCert);
    expect(await boot.set({ cert: 'c', key: 'k' })).toBe(
      'the bootstrap file sets the controller client certificate',
    );
  });
});
