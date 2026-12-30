// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  X509Certificate,
  createPrivateKey,
  createPublicKey,
  generateKeyPair,
  type KeyObject,
} from 'node:crypto';
import { promisify } from 'node:util';
import type { OwnSignIn } from '../csms-link/own-sign-in.js';
import { createCsr } from '../lib/csr.js';
import type { Logger } from '../lib/logger.js';
import { clientAuthUsage } from '../station-server/member-credential.js';
import type { OwnLink } from './boot.js';
import { LC_EC_CURVE, type CertificateStore } from './lc-certificate.js';

const generateKeyPairAsync = promisify(generateKeyPair);

/** The CSMS may answer any of the last requests: a trigger can reach the controller twice. */
const REQUESTS_MAX = 3;
/** The wait before the controller signs in with a renewed certificate (A02.FR.08). */
export const RENEWED_RECONNECT_MS = 2_000;

/** One signed by hand may start this minute, by a clock a little ahead of the one here. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** The private keys of the open requests for a client certificate, a JSON list, oldest first. */
export const OWN_REQUESTS_KEY = 'lc:ownCertificateRequests';

const CERTIFICATE = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g;

function parseKeys(text: string | undefined): string[] {
  if (text === undefined || text === '') return [];
  try {
    const parsed = JSON.parse(text) as unknown;
    return Array.isArray(parsed) ? parsed.filter((k) => typeof k === 'string') : [];
  } catch {
    // The CSMS triggers a new request when nothing fits.
    return [];
  }
}

export interface OwnCertificatesOptions {
  store: CertificateStore;
  link: Pick<OwnLink, 'call'>;
  signIn: Pick<OwnSignIn, 'add' | 'newest'>;
  identity: string;
  /** `SecurityCtrlr.OrganizationName`, which the CSMS sets before it asks (A00.FR.509). */
  organization: () => string;
  /** The CSMS roots the controller trusts: one of them signs its certificate (A02.FR.06). */
  roots: () => X509Certificate[];
  now: () => number;
  /** Opens the own connection anew after a wait. */
  reconnect: (afterMs: number) => void;
  logger: Logger;
}

/**
 * The client certificate of the controller's own connection (OCPP 2.1 A02, ChargingStationCertificate):
 * its request, and the check of what the CSMS signed. `OwnSignIn` keeps it and decides when it is used.
 */
export class OwnCertificates {
  readonly #o: OwnCertificatesOptions;

  constructor(options: OwnCertificatesOptions) {
    this.#o = options;
  }

  /** Answers a TriggerMessage SignChargingStationCertificate. */
  async request(): Promise<void> {
    const { publicKey, privateKey } = await generateKeyPairAsync('ec', { namedCurve: LC_EC_CURVE });
    const csr = createCsr({
      publicKey,
      privateKey,
      commonName: this.#o.identity,
      organization: this.#o.organization(),
    });
    const pem = privateKey.export({ format: 'pem', type: 'pkcs8' });
    // Stored before the request leaves: the certificate that answers it always finds its key.
    const open = [...parseKeys(this.#o.store.internal(OWN_REQUESTS_KEY)), pem].slice(-REQUESTS_MAX);
    await this.#o.store.setInternal({ [OWN_REQUESTS_KEY]: JSON.stringify(open) });
    const reply = await this.#o.link.call('SignCertificate', {
      csr,
      certificateType: 'ChargingStationCertificate',
    });
    this.#o.logger.info({ status: reply['status'] }, 'client certificate requested');
  }

  async onCertificateSigned(
    chain: string,
  ): Promise<{ status: 'Accepted' | 'Rejected'; reason?: string }> {
    const rejected = (reason: string) => ({ status: 'Rejected', reason }) as const;
    // The answer to the first one was lost.
    if (this.#o.signIn.newest()?.cert === chain) return { status: 'Accepted' };
    let certs: X509Certificate[];
    try {
      certs = (chain.match(CERTIFICATE) ?? []).map((pem) => new X509Certificate(pem));
    } catch {
      return rejected('does not parse');
    }
    const [leaf] = certs;
    if (leaf === undefined) return rejected('no certificate');
    const keys = parseKeys(this.#o.store.internal(OWN_REQUESTS_KEY));
    const spki = (publicKey: KeyObject): string =>
      publicKey.export({ format: 'der', type: 'spki' }).toString('hex');
    const signed = spki(leaf.publicKey);
    const at = keys.findIndex((pem) => spki(createPublicKey(createPrivateKey(pem))) === signed);
    const key = keys[at];
    if (key === undefined) return rejected('key mismatch');
    const now = this.#o.now();
    if (
      leaf.ca ||
      now < leaf.validFromDate.getTime() - CLOCK_SKEW_MS ||
      now >= leaf.validToDate.getTime()
    ) {
      return rejected('not valid now');
    }
    const names = leaf.toLegacyObject().subject as { CN?: unknown };
    if (names.CN !== this.#o.identity) return rejected('name mismatch');
    if (!clientAuthUsage(leaf.keyUsage)) return rejected('no clientAuth');
    if (!this.#leadsToRoot(certs)) return rejected('unknown authority');
    // A newer request may still be answered; the older ones are over.
    const newer = keys.slice(at + 1);
    const next = await this.#o.signIn.add(
      { cert: chain, key },
      { [OWN_REQUESTS_KEY]: newer.length === 0 ? '' : JSON.stringify(newer) },
    );
    this.#o.logger.info(
      { notAfter: leaf.validToDate.toISOString(), used: next },
      'client certificate installed',
    );
    if (next) this.#o.reconnect(RENEWED_RECONNECT_MS);
    return { status: 'Accepted' };
  }

  #leadsToRoot([leaf, ...above]: X509Certificate[]): boolean {
    const signs = (issuer: X509Certificate, cert: X509Certificate): boolean =>
      issuer.ca && cert.checkIssued(issuer) && cert.verify(issuer.publicKey);
    let current = leaf;
    const open = [...above];
    while (current !== undefined) {
      const cert = current;
      if (this.#o.roots().some((root) => signs(root, cert))) return true;
      const at = open.findIndex((c) => signs(c, cert));
      current = at === -1 ? undefined : open.splice(at, 1)[0];
    }
    return false;
  }
}
