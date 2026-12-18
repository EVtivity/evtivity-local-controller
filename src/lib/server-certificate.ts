// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createPrivateKey, type KeyObject } from 'node:crypto';

/** Largest certificate chain or key text the admin page takes (plan 5.4). */
export const UPLOAD_MAX_BYTES = 64 * 1024;

/** Store key of the uploaded station-facing server certificate (Universal mode, Task 10). */
export const SERVER_TLS_KEY = 'lc:serverTlsEnc';

export interface UploadedServerTls {
  /** The chain as uploaded, leaf first. */
  cert: string;
  /** The key, encrypted PKCS#8 under the controller's key passphrase. */
  key: string;
}

export type ServerTlsCheck = { ok: true; tls: UploadedServerTls } | { ok: false; problem: string };

function pemBlocks(text: string, type: string): string[] {
  const re = new RegExp(`-----BEGIN ${type}-----[\\s\\S]+?-----END ${type}-----`, 'g');
  return text.match(re) ?? [];
}

/**
 * Checks an uploaded server certificate before the station side serves it (plan 5.4, uploads):
 * PEM only and at most 64 KiB each, the chain parses, the key opens (with its passphrase when it
 * is encrypted) and matches the leaf, the leaf is valid now and names `host` (the `OcppLcUrl`
 * host). The key is stored encrypted under the controller's key passphrase; it is never shown.
 */
export function checkServerTls(o: {
  certPem: string;
  keyPem: string;
  keyPassphrase?: string;
  host: string;
  nowMs: number;
  /** The controller's key passphrase, which encrypts the stored key. */
  storePassphrase: string;
}): ServerTlsCheck {
  if (
    Buffer.byteLength(o.certPem) > UPLOAD_MAX_BYTES ||
    Buffer.byteLength(o.keyPem) > UPLOAD_MAX_BYTES
  ) {
    return { ok: false, problem: 'a file is larger than 64 KiB' };
  }
  const certs = pemBlocks(o.certPem, 'CERTIFICATE');
  if (certs.length === 0) return { ok: false, problem: 'no PEM certificate found' };
  let leaf: X509Certificate;
  let chain: X509Certificate[];
  try {
    chain = certs.map((pem) => new X509Certificate(pem));
    leaf = chain[0] as X509Certificate;
  } catch {
    return { ok: false, problem: 'the certificate does not parse' };
  }
  let key: KeyObject;
  try {
    key = createPrivateKey({
      key: o.keyPem,
      format: 'pem',
      ...(o.keyPassphrase === undefined ? {} : { passphrase: o.keyPassphrase }),
    });
  } catch {
    return { ok: false, problem: 'the key does not open' };
  }
  if (!leaf.checkPrivateKey(key))
    return { ok: false, problem: 'the key does not match the certificate' };
  const from = Date.parse(leaf.validFrom);
  const to = Date.parse(leaf.validTo);
  if (!(o.nowMs >= from && o.nowMs < to))
    return { ok: false, problem: 'the certificate is not valid now' };
  const named = /^[0-9.]+$|:/.test(o.host) ? leaf.checkIP(o.host) : leaf.checkHost(o.host);
  if (named === undefined) return { ok: false, problem: `the certificate does not name ${o.host}` };
  const encrypted = key.export({
    type: 'pkcs8',
    format: 'pem',
    cipher: 'aes-256-cbc',
    passphrase: o.storePassphrase,
  });
  return { ok: true, tls: { cert: chain.map((c) => c.toString()).join(''), key: encrypted } };
}

/** Reads a stored upload; null for none or an unreadable one (the bootstrap certificate serves). */
export function parseStoredServerTls(value: string | undefined): UploadedServerTls | null {
  if (value === undefined) return null;
  try {
    const parsed = JSON.parse(value) as Partial<UploadedServerTls>;
    return typeof parsed.cert === 'string' && typeof parsed.key === 'string'
      ? { cert: parsed.cert, key: parsed.key }
      : null;
  } catch {
    // fail-open: an unreadable upload falls back to the bootstrap certificate the station side had.
    return null;
  }
}
