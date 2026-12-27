// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createHash, createPrivateKey, type KeyObject } from 'node:crypto';
import { clientAuthUsage } from '../station-server/member-credential.js';
import { UPLOAD_MAX_BYTES } from './server-certificate.js';

/**
 * Store key of the controller client certificate uploaded on the admin page (Universal mode,
 * profile 3 plan, decision D1 (a)): the certificate the controller presents to the CSMS for
 * every profile 3 member (LC.082). Read and written only here (source guard).
 */
export const LC_CLIENT_KEY = 'lc:lcClientEnc';

export interface ControllerClient {
  cert: string;
  key: string;
  passphrase?: string;
}

export type ClientTlsCheck =
  | { ok: true; stored: { cert: string; key: string }; subject: string; validTo: string }
  | { ok: false; problem: string };

function pemBlocks(text: string): string[] {
  return text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
}

/**
 * Checks an uploaded controller client certificate: PEM, at most 64 KiB each, the chain parses,
 * the key opens and matches the leaf, the leaf is valid now and allows client authentication.
 * The key is stored encrypted under the controller's key passphrase and never shown.
 */
export function checkClientTls(o: {
  certPem: string;
  keyPem: string;
  keyPassphrase?: string;
  nowMs: number;
  storePassphrase: string;
}): ClientTlsCheck {
  if (
    Buffer.byteLength(o.certPem) > UPLOAD_MAX_BYTES ||
    Buffer.byteLength(o.keyPem) > UPLOAD_MAX_BYTES
  ) {
    return { ok: false, problem: 'a file is larger than 64 KiB' };
  }
  const blocks = pemBlocks(o.certPem);
  if (blocks.length === 0) return { ok: false, problem: 'no PEM certificate found' };
  let chain: X509Certificate[];
  try {
    chain = blocks.map((pem) => new X509Certificate(pem));
  } catch {
    return { ok: false, problem: 'the certificate does not parse' };
  }
  const leaf = chain[0] as X509Certificate;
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
  if (!validAt(leaf, o.nowMs)) return { ok: false, problem: 'the certificate is not valid now' };
  if (leaf.ca) return { ok: false, problem: 'the certificate is a CA certificate' };
  if (!clientAuthUsage(leaf.keyUsage))
    return { ok: false, problem: 'the certificate does not allow client authentication' };
  const encrypted = key.export({
    type: 'pkcs8',
    format: 'pem',
    cipher: 'aes-256-cbc',
    passphrase: o.storePassphrase,
  });
  return {
    ok: true,
    stored: { cert: chain.map((c) => c.toString()).join(''), key: encrypted },
    subject: leaf.subject,
    validTo: leaf.validTo,
  };
}

function validAt(cert: X509Certificate, nowMs: number): boolean {
  return nowMs >= cert.validFromDate.getTime() && nowMs < cert.validToDate.getTime();
}

export interface ClientStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

/**
 * The one reader of the controller client certificate: the bootstrap one wins, else the upload.
 * `current(nowMs)` gives it only while valid (invariant P6): an expired, not yet valid, missing
 * or unreadable certificate is never presented, and profile 3 members then wait (503).
 */
export class ControllerClientCertificate {
  readonly #store: ClientStore;
  readonly #bootstrap: ControllerClient | undefined;
  readonly #passphrase: string | undefined;

  constructor(o: { store: ClientStore; bootstrap?: ControllerClient; passphrase?: string }) {
    this.#store = o.store;
    this.#bootstrap = o.bootstrap;
    this.#passphrase = o.passphrase;
  }

  /** The edit counter of the upload, part of the Certificate page forms' version. */
  version(): string {
    return createHash('sha256')
      .update(this.#store.internal(LC_CLIENT_KEY) ?? '')
      .digest('hex')
      .slice(0, 16);
  }

  fromBootstrap(): boolean {
    return this.#bootstrap !== undefined;
  }

  #stored(): ControllerClient | null {
    if (this.#bootstrap !== undefined) return this.#bootstrap;
    const text = this.#store.internal(LC_CLIENT_KEY);
    if (text === undefined || text === '' || this.#passphrase === undefined) return null;
    try {
      const parsed = JSON.parse(text) as { cert?: unknown; key?: unknown };
      if (typeof parsed.cert !== 'string' || typeof parsed.key !== 'string') return null;
      return { cert: parsed.cert, key: parsed.key, passphrase: this.#passphrase };
    } catch {
      // fail-closed: an unreadable upload presents no certificate (profile 3 members wait).
      return null;
    }
  }

  /** The certificate to present now, or null (P6). */
  current(nowMs: number): ControllerClient | null {
    const client = this.#stored();
    if (client === null) return null;
    try {
      const leaf = new X509Certificate(pemBlocks(client.cert)[0] ?? '');
      return validAt(leaf, nowMs) ? client : null;
    } catch {
      return null;
    }
  }

  /** Subject and expiry for the page, or null. */
  describe(): { subject: string; validTo: string } | null {
    const client = this.#stored();
    if (client === null) return null;
    try {
      const leaf = new X509Certificate(pemBlocks(client.cert)[0] ?? '');
      return { subject: leaf.subject, validTo: leaf.validTo };
    } catch {
      return null;
    }
  }

  async set(stored: { cert: string; key: string }): Promise<string | null> {
    if (this.#bootstrap !== undefined)
      return 'the bootstrap file sets the controller client certificate';
    await this.#store.setInternal({ [LC_CLIENT_KEY]: JSON.stringify(stored) });
    return null;
  }
}
