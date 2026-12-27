// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createPrivateKey } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StoreCore, StoreKeyError } from '../store/index.js';
import { createTestPki, type TestPki } from '../testing/pki.js';
import type { Bootstrap } from './bootstrap.js';
import { KEY_FORMAT_HELP, KeyStoreError, loadKeys } from './keys.js';

const PASSPHRASE = 'key-passphrase-5f8a';
let pki: TestPki;
let dir: string;
let storeKeyA: string;
let storeKeyB: string;
let serverKey: string;
let clientKey: string;

beforeAll(() => {
  pki = createTestPki();
  dir = mkdtempSync(join(tmpdir(), 'lc-keys-'));
  writeFileSync(join(dir, 'passphrase'), `${PASSPHRASE}\n`);
  writeFileSync(join(dir, 'wrong'), 'not-the-passphrase');
  writeFileSync(join(dir, 'empty'), '');
  storeKeyA = pki.encryptedKeyFile(pki.lcClientKey, PASSPHRASE, 'store-a');
  storeKeyB = pki.encryptedKeyFile(pki.csmsKey, PASSPHRASE, 'store-b');
  serverKey = pki.encryptedKeyFile(pki.lcServerKey, PASSPHRASE, 'server');
  clientKey = pki.encryptedKeyFile(pki.lcClientKey, PASSPHRASE, 'client');
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
  rmSync(pki.dir, { recursive: true, force: true });
});

function bootstrap(
  overrides: Partial<Bootstrap> & { passphraseFile?: string; storeKeyFile?: string } = {},
): Bootstrap {
  const { passphraseFile, storeKeyFile, ...rest } = overrides;
  return {
    identity: 'LC01',
    csmsUrl: 'wss://csms.test/ocpp',
    csmsRootCaFile: pki.files.caCert,
    security: { profile: 2, password: 'p' },
    stationListen: { host: '127.0.0.1', port: 8443, path: '/ocpp' },
    stationTls: { certificateFile: pki.files.lcServerCert, keyFile: serverKey },
    storeFile: join(dir, 'lc.db'),
    healthPort: 8081,
    keys: {
      provider: 'file',
      passphraseFile: passphraseFile ?? join(dir, 'passphrase'),
      storeKeyFile: storeKeyFile ?? storeKeyA,
    },
    ...rest,
  };
}

describe('the file key provider (D9, F1)', () => {
  it('loads the keys and derives a 256-bit store key bound to the key file and the identity', async () => {
    const keys = await loadKeys(bootstrap());
    expect(keys.storeKey).toHaveLength(32);
    expect(keys.stationTls).toMatchObject({ passphrase: PASSPHRASE });
    // L12: no station client CA unless the bootstrap names one; never the CSMS root by default.
    expect(keys.stationTls.clientCa).toBeUndefined();
    expect(
      (
        await loadKeys(
          bootstrap({
            stationTls: {
              certificateFile: pki.files.lcServerCert,
              keyFile: serverKey,
              clientCaFile: pki.files.caCert,
            },
          }),
        )
      ).stationTls.clientCa,
    ).toBe(pki.caCert);
    expect(keys.stationTls.key).toContain('ENCRYPTED PRIVATE KEY');
    expect(keys.lcClient).toBeUndefined();
    expect((await loadKeys(bootstrap())).storeKey.equals(keys.storeKey)).toBe(true);
    expect((await loadKeys(bootstrap({ identity: 'LC02' }))).storeKey.equals(keys.storeKey)).toBe(
      false,
    );
    expect(
      (await loadKeys(bootstrap({ storeKeyFile: storeKeyB }))).storeKey.equals(keys.storeKey),
    ).toBe(false);
  });

  it('loads the LC client key for profile 3, still encrypted', async () => {
    const keys = await loadKeys(
      bootstrap({
        security: {
          profile: 3,
          clientCertificateFile: pki.files.lcClientCert,
          clientKeyFile: clientKey,
        },
      }),
    );
    expect(keys.lcClient?.key).toContain('ENCRYPTED PRIVATE KEY');
  });

  it('refuses a wrong passphrase without naming it', async () => {
    const error = await loadKeys(bootstrap({ passphraseFile: join(dir, 'wrong') })).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(KeyStoreError);
    expect(String(error)).toMatch(/store key file does not open with the key passphrase/);
    expect(String(error)).not.toContain('not-the-passphrase');
  });

  it('refuses an empty or missing passphrase file', async () => {
    await expect(loadKeys(bootstrap({ passphraseFile: join(dir, 'empty') }))).rejects.toThrow(
      /empty/,
    );
    await expect(loadKeys(bootstrap({ passphraseFile: join(dir, 'none') }))).rejects.toBeInstanceOf(
      KeyStoreError,
    );
  });

  it('names the path and the container user for a file it cannot read', async () => {
    const locked = join(dir, 'locked.p8');
    writeFileSync(locked, 'x');
    chmodSync(locked, 0o000);
    await expect(loadKeys(bootstrap({ storeKeyFile: locked }))).rejects.toThrow(
      `cannot read the store key file ${locked}: permission denied. The container runs as uid 1000, and that user must be able to read it`,
    );
    await expect(loadKeys(bootstrap({ passphraseFile: locked }))).rejects.toThrow(
      `cannot read the key passphrase file ${locked}: permission denied. The container runs as uid 1000`,
    );
    const missing = join(dir, 'none.p8');
    await expect(loadKeys(bootstrap({ storeKeyFile: missing }))).rejects.toThrow(
      `cannot read the store key file ${missing}: it does not exist`,
    );
  });

  it('says which key format is needed, also for an EC PRIVATE KEY file', async () => {
    const sec1 = join(dir, 'sec1.pem');
    writeFileSync(sec1, createPrivateKey(pki.lcClientKey).export({ type: 'sec1', format: 'pem' }));
    for (const file of [sec1, pki.files.lcClientKey]) {
      const error = await loadKeys(bootstrap({ storeKeyFile: file })).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(KeyStoreError);
      expect((error as Error).message).toBe(`the store key file ${KEY_FORMAT_HELP}`);
    }
  });

  it('LC.018 refuses a key file that is not encrypted', async () => {
    await expect(loadKeys(bootstrap({ storeKeyFile: pki.files.lcClientKey }))).rejects.toThrow(
      /not an encrypted PKCS#8 key/,
    );
    await expect(
      loadKeys(
        bootstrap({
          stationTls: { certificateFile: pki.files.lcServerCert, keyFile: pki.files.lcServerKey },
        }),
      ),
    ).rejects.toThrow(/station TLS key file is not an encrypted/);
  });

  it('refuses a key file with an unencrypted key ahead of an encrypted one, or two blocks (L8)', async () => {
    const encrypted = readFileSync(storeKeyA, 'utf8');
    const plain = readFileSync(pki.files.lcClientKey, 'utf8');
    for (const [name, text] of [
      ['plain-first', `${plain}\n${encrypted}`],
      ['encrypted-first', `${encrypted}\n${plain}`],
      ['two-encrypted', `${encrypted}\n${encrypted}`],
    ] as const) {
      const file = join(dir, `${name}.pem`);
      writeFileSync(file, text);
      await expect(loadKeys(bootstrap({ storeKeyFile: file })), name).rejects.toThrow(
        /not an encrypted PKCS#8 key/,
      );
    }
    // A plain key relabelled as encrypted opens without the passphrase: refused.
    const relabelled = join(dir, 'relabelled.pem');
    writeFileSync(relabelled, plain.replace(/PRIVATE KEY-----/g, 'ENCRYPTED PRIVATE KEY-----'));
    await expect(loadKeys(bootstrap({ storeKeyFile: relabelled }))).rejects.toThrow(
      /not an encrypted PKCS#8 key/,
    );
  });

  it('refuses a station key that does not open with the passphrase', async () => {
    const other = pki.encryptedKeyFile(pki.lcServerKey, 'another-passphrase', 'server-other');
    await expect(
      loadKeys(
        bootstrap({ stationTls: { certificateFile: pki.files.lcServerCert, keyFile: other } }),
      ),
    ).rejects.toThrow(/station TLS key file does not open/);
  });

  it('a store file copied to another LC does not open there', async () => {
    const path = join(dir, 'copied.db');
    const a = await loadKeys(bootstrap());
    const core = StoreCore.open({ path, key: a.storeKey });
    core.close();
    const b = await loadKeys(bootstrap({ storeKeyFile: storeKeyB }));
    expect(() => StoreCore.open({ path, key: b.storeKey })).toThrow(StoreKeyError);
    const sameFileOtherIdentity = await loadKeys(bootstrap({ identity: 'LC02' }));
    expect(() => StoreCore.open({ path, key: sameFileOtherIdentity.storeKey })).toThrow(
      StoreKeyError,
    );
    StoreCore.open({ path, key: a.storeKey }).close();
  });
});

describe('the PKCS#11 provider (D9, LCD-21)', () => {
  it('refuses to start with a clear error when a token is configured (missing token)', async () => {
    const error = await loadKeys(
      bootstrap({
        keys: {
          provider: 'pkcs11',
          module: '/usr/lib/softhsm/libsofthsm2.so',
          tokenLabel: 'lc',
          pinFile: '/run/secrets/pin',
        },
      }),
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeyStoreError);
    expect(String(error)).toMatch(
      /PKCS#11 key provider .* token lc\) is not available in this build/,
    );
  });
});
