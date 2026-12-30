// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createPrivateKey, createPublicKey, generateKeyPair } from 'node:crypto';
import { promisify } from 'node:util';
import { createCsr } from '../lib/csr.js';
import type { Logger } from '../lib/logger.js';
import type { OwnLink } from './boot.js';

/**
 * The LC server certificate ([OCA-LC] 3.3.3, 3.4; plan 8.3, D12). The LC requests it on its own
 * connection with a SignCertificateRequest that has no certificateType and the customData below,
 * for the DNS name of its `OcppLcUrl` only (LC.019). The CSMS operator signs it with the CA the
 * stations trust; the LC installs it from CertificateSigned and serves it to stations at once.
 * Renewal at two thirds of its life (D12). Decisions: LCD-40 to LCD-42.
 */

export const LC_CERTIFICATE_CUSTOM_DATA = {
  vendorId: 'org.openchargealliance.othercertificate',
  otherCertificateType: 'LCCertificate',
} as const;

/** Key generation off the event loop: an RSA 3072 key takes long (review L3). */
const generateKeyPairAsync = promisify(generateKeyPair);

/** Store keys (the encrypted store, LCD-40) of the EC certificate. */
export const LC_CERT_KEYS = {
  chain: 'lc:lcCertificate',
  key: 'lc:lcCertificateKey',
  pendingKey: 'lc:lcCertificatePendingKey',
  pendingAt: 'lc:lcCertificatePendingAt',
} as const;

/**
 * The key types the LC requests a certificate for (A00.FR.421: the TLS_ECDHE_ECDSA and the
 * TLS_RSA suites need one certificate each). Each has its own request and installed chain.
 */
export const LC_KEY_TYPES = ['ec', 'rsa'] as const;
export type LcKeyType = (typeof LC_KEY_TYPES)[number];

/** Store keys of the RSA certificate (plan 2026-12-21-conformance-fixes.md, section 2.3). */
export const LC_RSA_CERT_KEYS = {
  chain: 'lc:lcCertificateRsa',
  key: 'lc:lcCertificateRsaKey',
  pendingKey: 'lc:lcCertificateRsaPendingKey',
  pendingAt: 'lc:lcCertificateRsaPendingAt',
} as const;

/**
 * The curve of a generated EC key: OCA Security Advisory 2026-001 asks to move from P-256 to
 * P-384. A station without P-384 gets the RSA certificate.
 */
export const LC_EC_CURVE = 'P-384';

/** The modulus of a generated RSA key: BSI suitable for future systems (A00.FR.504). */
export const LC_RSA_BITS = 3072;

const KEYS: Record<LcKeyType, typeof LC_CERT_KEYS | typeof LC_RSA_CERT_KEYS> = {
  ec: LC_CERT_KEYS,
  rsa: LC_RSA_CERT_KEYS,
};

/** Wait before asking again while a request is open (the operator signs it by hand). */
export const PENDING_RETRY_MS = 24 * 60 * 60 * 1000;

export interface CertificateStore {
  internal(key: `lc:${string}`): string | undefined;
  setInternal(entries: Record<`lc:${string}`, string>): Promise<void>;
}

export interface LcCertificateOptions {
  store: CertificateStore;
  link: Pick<OwnLink, 'call'>;
  identity: string;
  /** The station-facing URL (`OcppLcUrl`); its host is the certificate's DNS name. */
  lcUrl: () => string;
  now: () => number;
  logger: Logger;
  /** Serves a newly installed certificate of a key type to stations. */
  apply: (tls: { cert: string; key: string }, type: LcKeyType) => void;
}

/** The host of a `wss://` URL, lowercase; null when it is no DNS name. */
export function dnsNameOf(url: string): string | null {
  const parsed = URL.parse(url);
  if (parsed == null) return null;
  const host = parsed.hostname.toLowerCase();
  if (host === '' || host.startsWith('[') || /^\d+\.\d+\.\d+\.\d+$/.test(host)) return null;
  return host;
}

/** When a certificate valid from `from` to `to` is renewed: two thirds of its life (D12). */
export function renewAt(from: number, to: number): number {
  return from + Math.floor(((to - from) * 2) / 3);
}

function leafOf(chain: string): string | null {
  const end = chain.indexOf('-----END CERTIFICATE-----');
  if (end < 0) return null;
  return chain.slice(0, end + '-----END CERTIFICATE-----'.length);
}

/**
 * Why a CertificateSigned chain cannot serve members, or null when it can (L13): every
 * certificate parses, each is issued and signed by the next one, and the leaf allows serverAuth
 * (no extended key usage, or one listing serverAuth or anyExtendedKeyUsage).
 */
export function chainProblem(chain: string): string | null {
  const pems = chain.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  if (pems.length === 0) return 'no certificate';
  let certs: X509Certificate[];
  try {
    certs = pems.map((pem) => new X509Certificate(pem));
  } catch {
    return 'does not parse';
  }
  for (let i = 0; i + 1 < certs.length; i++) {
    const cert = certs[i];
    const issuer = certs[i + 1];
    if (cert === undefined || issuer === undefined) continue;
    if (!cert.checkIssued(issuer) || !cert.verify(issuer.publicKey)) return 'chain broken';
  }
  const usages = certs[0]?.keyUsage;
  if (
    usages !== undefined &&
    !usages.includes('1.3.6.1.5.5.7.3.1') &&
    !usages.includes('2.5.29.37.0')
  ) {
    return 'no serverAuth';
  }
  return null;
}

/** The DNS names of a certificate; null when it names anything else (an IP, a URI, an email). */
function dnsNames(cert: X509Certificate): string[] | null {
  const san = cert.subjectAltName;
  if (san === undefined) return null;
  const items = san.split(', ');
  if (items.some((n) => !n.startsWith('DNS:'))) return null;
  return items.map((n) => n.slice(4).toLowerCase());
}

export class LcCertificate {
  readonly #o: LcCertificateOptions;
  readonly #requesting = new Set<LcKeyType>();

  constructor(options: LcCertificateOptions) {
    this.#o = options;
  }

  /** The installed certificate and key of a key type, while valid; null otherwise. */
  installed(
    type: LcKeyType = 'ec',
  ): { cert: string; key: string; notBefore: number; notAfter: number } | null {
    const keys = KEYS[type];
    const chain = this.#o.store.internal(keys.chain);
    const key = this.#o.store.internal(keys.key);
    const leaf = chain === undefined ? null : leafOf(chain);
    if (chain === undefined || key === undefined || key === '' || leaf === null) return null;
    try {
      const cert = new X509Certificate(leaf);
      const notBefore = Date.parse(cert.validFrom);
      const notAfter = Date.parse(cert.validTo);
      if (!(notAfter > this.#o.now())) return null;
      return { cert: chain, key, notBefore, notAfter };
    } catch (err) {
      this.#o.logger.warn(
        { err, type },
        'stored LC certificate does not parse; the bootstrap one is used',
      );
      return null;
    }
  }

  /**
   * Requests a certificate of the key type when none is installed or the installed one is past
   * two thirds of its life, unless a request of that type is open for less than a day. Called
   * for each type after every Accepted own boot and on a timer.
   */
  async maybeRequest(
    type: LcKeyType = 'ec',
  ): Promise<'requested' | 'refused' | 'not-needed' | 'waiting' | 'no-dns-name'> {
    if (this.#requesting.has(type)) return 'waiting';
    const now = this.#o.now();
    const current = this.installed(type);
    if (current !== null && now < renewAt(current.notBefore, current.notAfter)) return 'not-needed';
    const pendingAt = Number(this.#o.store.internal(KEYS[type].pendingAt) ?? '0');
    if (now - pendingAt < PENDING_RETRY_MS) return 'waiting';
    return this.#request(now, type);
  }

  /** True when `OcppLcUrl` names a DNS name, so a certificate can be requested (LC.019). */
  canRequest(): boolean {
    return dnsNameOf(this.#o.lcUrl()) !== null;
  }

  /**
   * The CSMS triggered the LCCertificate (TriggerMessage SignChargingStationCertificate with the
   * LCCertificate customData, LCD-53): a new request of the key type at once, whatever the
   * installed certificate and an open request say; its key replaces the open request's key.
   * A request already being sent is not doubled ('waiting').
   */
  forceRequest(
    type: LcKeyType = 'ec',
  ): Promise<'requested' | 'refused' | 'waiting' | 'no-dns-name'> {
    if (this.#requesting.has(type)) return Promise.resolve('waiting');
    return this.#request(this.#o.now(), type);
  }

  async #request(now: number, type: LcKeyType): Promise<'requested' | 'refused' | 'no-dns-name'> {
    const dnsName = dnsNameOf(this.#o.lcUrl());
    if (dnsName === null) {
      this.#o.logger.error(
        { lcUrl: this.#o.lcUrl() },
        'OcppLcUrl names no DNS name; no LC certificate can be requested',
      );
      return 'no-dns-name';
    }
    this.#requesting.add(type);
    try {
      const { publicKey, privateKey } =
        type === 'rsa'
          ? await generateKeyPairAsync('rsa', { modulusLength: LC_RSA_BITS })
          : await generateKeyPairAsync('ec', { namedCurve: LC_EC_CURVE });
      const csr = createCsr({ publicKey, privateKey, commonName: this.#o.identity, dnsName });
      const pkcs8 = privateKey.export({ format: 'pem', type: 'pkcs8' });
      // Stored before the request leaves (I3 for keys): a CertificateSigned that answers it
      // always finds its key, also after a restart.
      await this.#o.store.setInternal({
        [KEYS[type].pendingKey]: pkcs8,
        [KEYS[type].pendingAt]: String(now),
      });
      const reply = await this.#o.link.call('SignCertificate', {
        csr,
        customData: { ...LC_CERTIFICATE_CUSTOM_DATA },
      });
      this.#o.logger.info({ status: reply['status'], dnsName, type }, 'LC certificate requested');
      if (reply['status'] !== 'Accepted') {
        // No request is open, so the next check asks again. The key stays: the answer to a request
        // before this one may still come.
        await this.#o.store.setInternal({ [KEYS[type].pendingAt]: '' });
        return 'refused';
      }
      return 'requested';
    } finally {
      this.#requesting.delete(type);
    }
  }

  /**
   * CertificateSigned with the LCCertificate customData: installs the chain into the key type
   * whose open request's key its leaf carries (safety spec T5), when it names only the LC's DNS
   * name and is valid now. The other type's request and installed chain stay.
   */
  async onCertificateSigned(req: {
    certificateChain: string;
    certificateType?: string;
    customData?: unknown;
  }): Promise<{ status: 'Accepted' | 'Rejected'; reason?: string }> {
    const custom = req.customData as
      { vendorId?: unknown; otherCertificateType?: unknown } | undefined;
    if (
      req.certificateType !== undefined ||
      custom?.vendorId !== LC_CERTIFICATE_CUSTOM_DATA.vendorId ||
      custom.otherCertificateType !== LC_CERTIFICATE_CUSTOM_DATA.otherCertificateType
    ) {
      return { status: 'Rejected', reason: 'not an LCCertificate' };
    }
    const pending = LC_KEY_TYPES.flatMap((type) => {
      const pem = this.#o.store.internal(KEYS[type].pendingKey);
      return pem === undefined || pem === '' ? [] : [{ type, pem }];
    });
    if (pending.length === 0) return { status: 'Rejected', reason: 'no open request' };
    const leafPem = leafOf(req.certificateChain);
    if (leafPem === null) return { status: 'Rejected', reason: 'no certificate' };
    let leaf: X509Certificate;
    try {
      leaf = new X509Certificate(leafPem);
    } catch (err) {
      this.#o.logger.warn({ err }, 'CertificateSigned chain does not parse');
      return { status: 'Rejected', reason: 'does not parse' };
    }
    const match = pending.find((p) =>
      leaf.publicKey.equals(createPublicKey(createPrivateKey(p.pem))),
    );
    if (match === undefined) return { status: 'Rejected', reason: 'key mismatch' };
    const dnsName = dnsNameOf(this.#o.lcUrl());
    const names = dnsNames(leaf);
    if (dnsName === null || names?.length !== 1 || names[0] !== dnsName) {
      return { status: 'Rejected', reason: 'DNS name mismatch' };
    }
    const now = this.#o.now();
    const notBefore = Date.parse(leaf.validFrom);
    const notAfter = Date.parse(leaf.validTo);
    if (leaf.ca || notBefore > now || notAfter <= now) {
      return { status: 'Rejected', reason: 'not valid now' };
    }
    // L13: a broken chain would replace the working certificate and fail every member handshake.
    const problem = chainProblem(req.certificateChain);
    if (problem !== null) return { status: 'Rejected', reason: problem };
    const keys = KEYS[match.type];
    await this.#o.store.setInternal({
      [keys.chain]: req.certificateChain,
      [keys.key]: match.pem,
      [keys.pendingKey]: '',
      [keys.pendingAt]: '0',
    });
    this.#o.apply({ cert: req.certificateChain, key: match.pem }, match.type);
    this.#o.logger.info(
      { dnsName, type: match.type, notAfter: new Date(notAfter).toISOString() },
      'LC certificate installed',
    );
    return { status: 'Accepted' };
  }
}
