// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createPrivateKey, hkdfSync, type KeyObject } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Bootstrap } from './bootstrap.js';
import { fileProblem } from './file-problem.js';

/** A key store that does not open: wrong passphrase, missing file, missing token. */
export class KeyStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyStoreError';
  }
}

/** Follows the name of a refused key file: what is wrong and how to write the file. */
export const KEY_FORMAT_HELP =
  'is not an encrypted PKCS#8 key. It must hold one key that starts with BEGIN ENCRYPTED PRIVATE KEY. Convert the key with: openssl pkcs8 -topk8 -v2 aes-256-cbc -in <key file> -out <new key file>';

/** HKDF salt of the store key; a new version means a new key (and a new store). */
export const STORE_KEY_SALT = 'evtivity-lc-store-key-v1';

/** What the key store hands the controller: keys stay encrypted PEM with their passphrase. */
export interface LoadedKeys {
  storeKey: Buffer;
  /** The CSMS root CA of the bootstrap file; Universal mode may store it from the admin page. */
  csmsCa?: string;
  /**
   * `clientCa` is the station client CA of the bootstrap file. Without one the station port asks
   * for no client certificate: members sign in with a password (L12). The CSMS root CA is never
   * the default, since a public CSMS root would admit any public certificate named as a member.
   */
  stationTls: { cert: string; key: string; passphrase: string; clientCa?: string };
  /** The bootstrap RSA station-side pair (A00.FR.421), when the bootstrap names one. */
  stationTlsRsa?: { cert: string; key: string; passphrase: string };
  lcClient?: { cert: string; key: string; passphrase: string };
}

/** Reads a key, certificate or secret file the bootstrap names; the error names its path. */
export async function readText(file: string, what: string): Promise<string> {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    throw new KeyStoreError(`cannot read the ${what} file ${file}: ${fileProblem(err, 'read')}`);
  }
}

/**
 * Opens one encrypted PKCS#8 private key. A key file that is not encrypted is refused (D9):
 * a copied volume or backup must hold no usable key. The error never carries the passphrase or
 * the key text.
 */
export function openEncryptedKey(pem: string, passphrase: string, what: string): KeyObject {
  // Exactly one PEM block, of type ENCRYPTED PRIVATE KEY: OpenSSL loads the first block of a
  // file, so an unencrypted key ahead of an encrypted one must not pass (L8).
  const blocks = [...pem.matchAll(/-----BEGIN ([A-Z0-9 ]+)-----/g)].map((m) => m[1]);
  if (blocks.length !== 1 || blocks[0] !== 'ENCRYPTED PRIVATE KEY') {
    throw new KeyStoreError(`the ${what} ${KEY_FORMAT_HELP}`);
  }
  // And it must not open without the passphrase: OpenSSL opens a plain PKCS#8 key relabelled as
  // ENCRYPTED PRIVATE KEY.
  let opensWithout = true;
  try {
    createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    opensWithout = false;
  }
  if (opensWithout) throw new KeyStoreError(`the ${what} ${KEY_FORMAT_HELP}`);
  try {
    return createPrivateKey({ key: pem, format: 'pem', passphrase });
  } catch {
    throw new KeyStoreError(`the ${what} does not open with the key passphrase`);
  }
}

/**
 * The store key (D9): HKDF-SHA256 over the DER of the decrypted store key file, salted, bound to
 * the LC identity. It never touches the disk; a store file copied to another LC (another key
 * file, or the same key file under another identity) does not open there.
 */
export function deriveStoreKey(key: KeyObject, identity: string): Buffer {
  const der = key.export({ type: 'pkcs8', format: 'der' });
  try {
    return Buffer.from(hkdfSync('sha256', der, STORE_KEY_SALT, identity, 32));
  } finally {
    der.fill(0);
  }
}

/**
 * Loads the keys named by the bootstrap file (plan 7.1, D9, F1): with the `file` provider, the
 * passphrase from a container runtime secret and encrypted PKCS#8 key files; the `pkcs11`
 * provider is not in this build and fails loud (LCD-21).
 */
export async function loadKeys(bootstrap: Bootstrap): Promise<LoadedKeys> {
  const keys = bootstrap.keys;
  if (keys.provider === 'pkcs11') {
    throw new KeyStoreError(
      `the PKCS#11 key provider (module ${keys.module}, token ${keys.tokenLabel}) is not available in this build; use the file provider`,
    );
  }
  const passphrase = (await readText(keys.passphraseFile, 'key passphrase')).replace(/\r?\n$/, '');
  if (passphrase.length === 0) throw new KeyStoreError('the key passphrase file is empty');
  const storeKeyObject = openEncryptedKey(
    await readText(keys.storeKeyFile, 'store key'),
    passphrase,
    'store key file',
  );
  const storeKey = deriveStoreKey(storeKeyObject, bootstrap.identity);
  const csmsCa =
    bootstrap.csmsRootCaFile === undefined
      ? undefined
      : await readText(bootstrap.csmsRootCaFile, 'CSMS root CA');
  const stationKey = await readText(bootstrap.stationTls.keyFile, 'station TLS key');
  openEncryptedKey(stationKey, passphrase, 'station TLS key file');
  const stationTls = {
    cert: await readText(bootstrap.stationTls.certificateFile, 'station TLS certificate'),
    key: stationKey,
    passphrase,
    ...(bootstrap.stationTls.clientCaFile === undefined
      ? {}
      : { clientCa: await readText(bootstrap.stationTls.clientCaFile, 'station client CA') }),
  };
  let stationTlsRsa: { cert: string; key: string; passphrase: string } | undefined;
  const rsa = bootstrap.stationTls;
  if (rsa.rsaCertificateFile !== undefined && rsa.rsaKeyFile !== undefined) {
    const rsaKey = await readText(rsa.rsaKeyFile, 'station RSA TLS key');
    if (
      openEncryptedKey(rsaKey, passphrase, 'station RSA TLS key file').asymmetricKeyType !== 'rsa'
    )
      throw new KeyStoreError('the station RSA TLS key file holds no RSA key');
    stationTlsRsa = {
      cert: await readText(rsa.rsaCertificateFile, 'station RSA TLS certificate'),
      key: rsaKey,
      passphrase,
    };
  }
  const base = {
    storeKey,
    ...(csmsCa === undefined ? {} : { csmsCa }),
    stationTls,
    ...(stationTlsRsa === undefined ? {} : { stationTlsRsa }),
  };
  if (bootstrap.security?.profile !== 3) return base;
  const clientKey = await readText(bootstrap.security.clientKeyFile, 'LC client key');
  openEncryptedKey(clientKey, passphrase, 'LC client key file');
  return {
    ...base,
    lcClient: {
      cert: await readText(bootstrap.security.clientCertificateFile, 'LC client certificate'),
      key: clientKey,
      passphrase,
    },
  };
}
