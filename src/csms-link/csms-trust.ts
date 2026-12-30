// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createHash } from 'node:crypto';
import type { Logger } from '../lib/logger.js';
import { issuerAndKey } from '../lib/der-read.js';

/** The roots the CSMS installed (InstallCertificate, CSMSRootCertificate), a JSON list of PEM. */
export const CSMS_ROOTS_KEY = 'lc:csmsRoots';

/** Most roots the CSMS may install beside the one of the setup. */
export const MAX_CSMS_ROOTS = 10;

const HASHES = { SHA256: 'sha256', SHA384: 'sha384', SHA512: 'sha512' } as const;

/** OCPP CertificateHashDataType. */
export interface CertificateHash {
  hashAlgorithm: keyof typeof HASHES;
  issuerNameHash: string;
  issuerKeyHash: string;
  serialNumber: string;
}

export interface RootStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

const blocksOf = (pem: string): string[] =>
  pem.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? [];

function parse(pem: string): X509Certificate | null {
  try {
    return new X509Certificate(pem);
  } catch {
    return null;
  }
}

const selfSigned = (cert: X509Certificate): boolean =>
  cert.checkIssued(cert) && cert.verify(cert.publicKey);

const serialOf = (value: string): string => {
  const digits = value.toLowerCase().replace(/^0+/, '');
  return digits === '' ? '0' : digits;
};

/** The hash data of a root: it is its own issuer (RFC 6960, CertID). */
export function rootHash(
  cert: X509Certificate,
  hashAlgorithm: CertificateHash['hashAlgorithm'] = 'SHA256',
): CertificateHash | null {
  const parts = issuerAndKey(cert.raw);
  if (parts === null) return null;
  const hash = (data: Buffer): string =>
    createHash(HASHES[hashAlgorithm]).update(data).digest('hex');
  return {
    hashAlgorithm,
    issuerNameHash: hash(parts.issuer),
    issuerKeyHash: hash(parts.publicKeyBits),
    serialNumber: serialOf(cert.serialNumber),
  };
}

/**
 * Which roots the controller trusts the CSMS by, for its own connection and those of its members
 * (safety spec, package 7 of the CSMS plan): the ones of the setup and the ones the CSMS installed
 * beside them. The one reader and writer of its store key. Adding a root never removes another, and
 * the ones of the setup stay for good, so no change here can shut the controller out. What it lists is
 * exactly what the next connection uses: the CSMS calls a root proven by this list.
 */
export class CsmsTrust {
  readonly #setup: string;
  readonly #store: RootStore;
  readonly #logger: Logger;
  #installed: X509Certificate[] = [];

  constructor(o: { setup: string; store: RootStore; logger: Logger }) {
    this.#setup = o.setup;
    this.#store = o.store;
    this.#logger = o.logger;
    this.#load();
  }

  #load(): void {
    const text = this.#store.internal(CSMS_ROOTS_KEY);
    if (text === undefined || text === '') {
      this.#installed = [];
      return;
    }
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!Array.isArray(parsed)) throw new Error('shape');
      this.#installed = parsed.flatMap((pem) => {
        const cert = typeof pem === 'string' ? parse(pem) : null;
        return cert === null ? [] : [cert];
      });
    } catch {
      // fail-closed: a root nobody can read is not trusted; the ones of the setup stay.
      this.#installed = [];
      this.#logger.error('the installed CSMS roots do not read; the one of the setup is used');
    }
  }

  /** The trust anchors of the next connection to the CSMS. */
  ca(): string {
    return [this.#setup, ...this.#installed.map((cert) => cert.toString())].join('\n');
  }

  /** The roots among the anchors, as the controller lists them. */
  roots(): X509Certificate[] {
    const setup = blocksOf(this.#setup).flatMap((pem) => {
      const cert = parse(pem);
      return cert !== null && selfSigned(cert) ? [cert] : [];
    });
    const known = new Set(setup.map((cert) => cert.fingerprint256));
    return [...setup, ...this.#installed.filter((cert) => !known.has(cert.fingerprint256))];
  }

  /** InstallCertificate: null when it is trusted now, else why it is refused. */
  async install(pem: string, nowMs: number): Promise<string | null> {
    const blocks = blocksOf(pem);
    const cert = blocks.length === 1 ? parse(blocks[0] ?? '') : null;
    if (cert === null) return 'not one certificate';
    if (!cert.ca || !selfSigned(cert)) return 'not a root';
    if (nowMs < cert.validFromDate.getTime()) return 'not valid yet';
    if (nowMs >= cert.validToDate.getTime()) return 'expired';
    if (this.roots().some((root) => root.fingerprint256 === cert.fingerprint256)) return null;
    // Ended ones make room; one that counts never does.
    const kept = this.#installed.filter((root) => nowMs < root.validToDate.getTime());
    if (kept.length >= MAX_CSMS_ROOTS) return 'too many roots';
    await this.#write([...kept, cert]);
    return null;
  }

  /**
   * DeleteCertificate. Never one of the setup, and never the last one a connection may need: the
   * CSMS shows a certificate of `inUse` (its fingerprint, null when unknown).
   */
  async remove(
    hash: CertificateHash,
    inUse: string | null,
  ): Promise<'Accepted' | 'Failed' | 'NotFound'> {
    const matches = (cert: X509Certificate): boolean => {
      const own = rootHash(cert, hash.hashAlgorithm);
      return (
        own !== null &&
        own.issuerNameHash === hash.issuerNameHash.toLowerCase() &&
        own.issuerKeyHash === hash.issuerKeyHash.toLowerCase() &&
        own.serialNumber === serialOf(hash.serialNumber)
      );
    };
    const cert = this.roots().find(matches);
    if (cert === undefined) return 'NotFound';
    const installed = this.#installed.some((c) => c.fingerprint256 === cert.fingerprint256);
    if (!installed || inUse === null || inUse === cert.fingerprint256) return 'Failed';
    await this.#write(this.#installed.filter((c) => c.fingerprint256 !== cert.fingerprint256));
    return 'Accepted';
  }

  async #write(certs: X509Certificate[]): Promise<void> {
    await this.#store.setInternal({
      [CSMS_ROOTS_KEY]: JSON.stringify(certs.map((cert) => cert.toString())),
    });
    this.#installed = certs;
  }
}
