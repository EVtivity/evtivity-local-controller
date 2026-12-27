// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createPublicKey } from 'node:crypto';
import { connect, createServer, type TLSSocket } from 'node:tls';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { openEncryptedKey } from './keys.js';
import { SELF_SIGNED_DAYS, createSelfSigned } from './self-signed.js';

describe('the self-signed certificate of a new install', () => {
  const nowMs = Date.now();
  const made = createSelfSigned({
    names: ['lc01.site.example', 'localhost'],
    passphrase: 'pass-1',
    nowMs,
  });

  it('names every host, signs itself and is no CA', () => {
    const cert = new X509Certificate(made.cert);
    expect(cert.subject).toBe('CN=lc01.site.example');
    expect(cert.subjectAltName).toBe('DNS:lc01.site.example, DNS:localhost');
    expect(cert.verify(cert.publicKey)).toBe(true);
    expect(cert.ca).toBe(false);
    expect(Math.round((Date.parse(cert.validTo) - nowMs) / 86_400_000)).toBe(SELF_SIGNED_DAYS);
    expect(Date.parse(cert.validFrom)).toBeLessThan(nowMs);
  });

  it('keeps its key encrypted under the passphrase, matching the certificate', () => {
    const key = openEncryptedKey(made.key, 'pass-1', 'station TLS key');
    const spki = { type: 'spki', format: 'der' } as const;
    expect(createPublicKey(key).export(spki)).toEqual(
      new X509Certificate(made.cert).publicKey.export(spki),
    );
    expect(() => openEncryptedKey(made.key, 'other', 'station TLS key')).toThrow();
  });

  it('serves TLS to a client that trusts it', async () => {
    const server = createServer({ cert: made.cert, key: made.key, passphrase: 'pass-1' });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const socket = await new Promise<TLSSocket>((resolve, reject) => {
        const s: TLSSocket = connect(
          {
            port: (server.address() as AddressInfo).port,
            host: '127.0.0.1',
            servername: 'localhost',
            ca: made.cert,
          },
          () => {
            resolve(s);
          },
        );
        s.once('error', reject);
      });
      expect(socket.authorized).toBe(true);
      socket.destroy();
    } finally {
      server.close();
    }
  });
});
