// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createCsr } from './csr.js';

/** `openssl req -verify -text` of a CSR: throws when its signature does not verify. */
function opensslText(csr: string): string {
  return execFileSync('openssl', ['req', '-noout', '-verify', '-text'], {
    input: csr,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

describe('createCsr (LC.019, A00.FR.421)', () => {
  it('an EC P-384 CSR verifies and names the identity and the one DNS name', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-384' });
    const text = opensslText(
      createCsr({ publicKey, privateKey, commonName: 'LC01', dnsName: 'lc01.lc.example.com' }),
    );
    expect(text).toContain('ecdsa-with-SHA384');
    expect(text).toContain('384 bit');
    // Some OpenSSL versions print no spaces around the equals sign.
    expect(text).toMatch(/CN ?= ?LC01\b/);
    expect(text).toContain('DNS:lc01.lc.example.com');
  });

  it('an RSA 3072 CSR verifies with sha256WithRSAEncryption', () => {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 3072 });
    const text = opensslText(
      createCsr({ publicKey, privateKey, commonName: 'LC01', dnsName: 'lc01.lc.example.com' }),
    );
    expect(text).toContain('sha256WithRSAEncryption');
    expect(text).toContain('3072 bit');
    expect(text).toContain('DNS:lc01.lc.example.com');
  });
});
