// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestPki, type TestPki } from '../testing/pki.js';
import { servedServerPairs, stationCiphers, tlsOptionsOf } from './server-pairs.js';

let pki: TestPki;

beforeAll(() => {
  pki = createTestPki();
});

afterAll(() => {
  rmSync(pki.dir, { recursive: true, force: true });
});

describe('servedServerPairs (safety spec T1, T2)', () => {
  it('serves one EC and one RSA pair side by side', () => {
    const served = servedServerPairs([
      { cert: pki.lcServerCert, key: pki.lcServerKey },
      { cert: pki.lcServerRsaCert, key: pki.lcServerRsaKey },
    ]);
    expect(served.map((p) => p.type)).toEqual(['ec', 'rsa']);
  });

  it('keeps the first pair of each key type: an RSA change never replaces the EC pair', () => {
    const served = servedServerPairs([
      { cert: pki.lcServerRsaCert, key: pki.lcServerRsaKey },
      null,
      { cert: pki.lcServerCert, key: pki.lcServerKey },
      { cert: pki.csmsCert, key: pki.csmsKey },
    ]);
    expect(served.map((p) => [p.type, p.cert])).toEqual([
      ['rsa', pki.lcServerRsaCert],
      ['ec', pki.lcServerCert],
    ]);
  });

  it('skips a pair whose key does not open or does not match its certificate', () => {
    const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({
      type: 'pkcs8',
      format: 'pem',
    });
    const served = servedServerPairs([
      { cert: pki.lcServerRsaCert, key: other },
      { cert: pki.lcServerCert, key: 'not a key' },
      { cert: 'not a certificate', key: pki.lcServerKey },
      { cert: pki.lcServerRsaCert, key: pki.lcServerRsaKey },
    ]);
    expect(served.map((p) => p.type)).toEqual(['rsa']);
  });

  it('opens an encrypted key with its passphrase only', () => {
    const encrypted = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    expect(
      servedServerPairs([
        {
          cert: pki.lcServerCert,
          key: encrypted.privateKey.export({
            type: 'pkcs8',
            format: 'pem',
            cipher: 'aes-256-cbc',
            passphrase: 'x',
          }),
        },
      ]),
    ).toEqual([]);
  });
});

describe('the station port TLS with both pairs (A00.FR.421, T3)', () => {
  async function handshake(
    options: tls.ConnectionOptions,
  ): Promise<{ cipher: string; keyType: string } | { error: string }> {
    const pairs = servedServerPairs([
      { cert: pki.lcServerCert, key: pki.lcServerKey },
      { cert: pki.lcServerRsaCert, key: pki.lcServerRsaKey },
    ]);
    const server = tls.createServer(
      {
        ...tlsOptionsOf(pairs),
        minVersion: 'TLSv1.2',
        ciphers: stationCiphers(tls.DEFAULT_CIPHERS),
      },
      (s) => s.end(),
    );
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    try {
      return await new Promise((resolve) => {
        const socket = tls.connect(
          { port, host: '127.0.0.1', ca: pki.caCert, servername: 'localhost', ...options },
          () => {
            const peer = socket.getPeerX509Certificate();
            resolve({
              cipher: socket.getCipher().name,
              keyType: peer?.publicKey.asymmetricKeyType ?? '',
            });
            socket.end();
          },
        );
        socket.on('error', (err) => {
          resolve({ error: err.message });
        });
      });
    } finally {
      server.close();
    }
  }

  it.each([
    ['AES128-GCM-SHA256', 'rsa'],
    ['AES256-GCM-SHA384', 'rsa'],
    ['ECDHE-ECDSA-AES128-GCM-SHA256', 'ec'],
    ['ECDHE-ECDSA-AES256-GCM-SHA384', 'ec'],
  ])('A00.FR.421 a TLS 1.2 client offering only %s gets the %s pair', async (cipher, keyType) => {
    expect(await handshake({ ciphers: cipher, maxVersion: 'TLSv1.2' })).toEqual({
      cipher,
      keyType,
    });
  });

  it('refuses a TLS_RSA CBC suite and TLS below 1.2', async () => {
    expect(await handshake({ ciphers: 'AES128-SHA256', maxVersion: 'TLSv1.2' })).toHaveProperty(
      'error',
    );
    expect(await handshake({ maxVersion: 'TLSv1.1', minVersion: 'TLSv1' })).toHaveProperty('error');
  });

  it('a default TLS 1.3 client gets the EC pair', async () => {
    expect(await handshake({})).toMatchObject({ keyType: 'ec' });
  });

  it('a default TLS 1.2 client gets the EC pair: the ECDHE-ECDSA suites come first', async () => {
    expect(await handshake({ maxVersion: 'TLSv1.2' })).toMatchObject({ keyType: 'ec' });
  });
});

describe('a P-384 station certificate beside the RSA one (OCA advisory 2026-001)', () => {
  let server: tls.Server;
  let port: number;
  let ec: { cert: string; key: string };

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-p384-'));
    execFileSync(
      'openssl',
      [
        ...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-384', '-nodes'],
        ...['-sha384', '-days', '2', '-subj', '/CN=localhost', '-addext'],
        ...['subjectAltName=DNS:localhost', '-keyout', join(dir, 'k'), '-out', join(dir, 'c')],
      ],
      { stdio: 'pipe' },
    );
    ec = { cert: readFileSync(join(dir, 'c'), 'utf8'), key: readFileSync(join(dir, 'k'), 'utf8') };
    rmSync(dir, { recursive: true, force: true });
    server = tls.createServer(
      {
        ...tlsOptionsOf(
          servedServerPairs([ec, { cert: pki.lcServerRsaCert, key: pki.lcServerRsaKey }]),
        ),
        minVersion: 'TLSv1.2',
        ciphers: stationCiphers(tls.DEFAULT_CIPHERS),
      },
      (s) => s.end(),
    );
    server.on('tlsClientError', () => undefined);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    port = typeof address === 'object' && address !== null ? address.port : 0;
  });
  afterAll(() => {
    server.close();
  });

  /** The key the station got, or null when it could not connect. */
  const connect = (options: tls.ConnectionOptions): Promise<string | null> =>
    new Promise((resolve) => {
      const socket = tls.connect(
        { port, host: '127.0.0.1', ca: [ec.cert, pki.caCert], servername: 'localhost', ...options },
        () => {
          const key = socket.getPeerX509Certificate()?.publicKey;
          resolve(key?.asymmetricKeyDetails?.namedCurve ?? key?.asymmetricKeyType ?? '');
          socket.end();
        },
      );
      socket.on('error', () => {
        resolve(null);
      });
    });

  it.each([
    ['TLS 1.3, P-384 only', { ecdhCurve: 'P-384', minVersion: 'TLSv1.3' }, 'secp384r1'],
    ['TLS 1.2, P-384 only', { ecdhCurve: 'P-384', maxVersion: 'TLSv1.2' }, 'secp384r1'],
    ['TLS_RSA only', { ciphers: 'AES128-GCM-SHA256', maxVersion: 'TLSv1.2' }, 'rsa'],
    ['TLS 1.2, P-256 and RSA', { ecdhCurve: 'P-256', maxVersion: 'TLSv1.2' }, 'rsa'],
    [
      'TLS 1.2, P-256 and ECDSA only: the charger C has to be tested for',
      { ecdhCurve: 'P-256', ciphers: 'ECDHE-ECDSA-AES128-GCM-SHA256', maxVersion: 'TLSv1.2' },
      null,
    ],
  ] as const)('%s', async (_name, options, key) => {
    expect(await connect(options)).toBe(key);
  });
});
