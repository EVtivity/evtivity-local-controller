// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { X509Certificate } from 'node:crypto';
import { derAt, derChildren } from '../lib/der-read.js';
import type { TrustView } from '../lib/station-trust.js';

/** OIDs of the extended key usages that allow a TLS client certificate (L12). */
const CLIENT_AUTH_USAGES = ['1.3.6.1.5.5.7.3.2', '2.5.29.37.0'];

/**
 * True when a client certificate may sign in a station: no extended key usage (any use, RFC 5280
 * 4.2.1.12), or one that lists clientAuth or anyExtendedKeyUsage (L12).
 */
export function clientAuthUsage(usages: readonly string[] | undefined): boolean {
  return usages === undefined || usages.some((oid) => CLIENT_AUTH_USAGES.includes(oid));
}

/** A client certificate as the TLS handshake gave it. */
export interface PresentedCertificate {
  /** OpenSSL verified the chain against the TLS context's CA at the handshake. */
  authorized: boolean;
  leaf: X509Certificate;
  /** Subject RDN values from the peer certificate: a string, or an array when repeated. */
  commonName: unknown;
  organization: unknown;
  extKeyUsage: readonly string[] | undefined;
  /** The certificates above the leaf as the handshake built the chain (intermediates first). */
  chain?: readonly X509Certificate[];
}

export type CredentialDecision =
  | {
      ok: true;
      /** The certificate that signs the member in (profile 3). */
      certificate?: { commonName: string; fingerprint256: string };
      /** The password stays usable: a profile 2 member's Basic header. */
      basic: boolean;
      /** Why the certificate it showed beside its password does not count (EVtivity mode). */
      ignored?: string;
    }
  | { ok: false; reason: string };

/** The refusal of a member the CSMS blocked. */
export const BLOCKED = 'blocked by the CSMS';

/** Most intermediates between a member certificate and a CA of the set. */
export const MAX_INTERMEDIATES = 3;

const signs = (issuer: X509Certificate, cert: X509Certificate): boolean =>
  cert.checkIssued(issuer) && cert.verify(issuer.publicKey);

const validAt = (cert: X509Certificate, nowMs: number): boolean =>
  nowMs >= cert.validFromDate.getTime() && nowMs < cert.validToDate.getTime();

const BASIC_CONSTRAINTS_OID = Buffer.from([0x55, 0x1d, 0x13]);

/**
 * The basicConstraints extension (RFC 5280 4.2.1.9) read from the DER: cA and pathLenConstraint.
 * Node gives `ca` but no path length. Null when the certificate cannot be read, which the chain
 * walk treats as no CA (fail closed).
 */
export function basicConstraints(cert: X509Certificate): { ca: boolean; pathLen?: number } | null {
  const buf = cert.raw;
  const certificate = derAt(buf, 0, buf.length);
  if (certificate?.tag !== 0x30) return null;
  const tbs = derChildren(buf, certificate)?.[0];
  if (tbs?.tag !== 0x30) return null;
  const extensions = derChildren(buf, tbs)?.find((e) => e.tag === 0xa3);
  if (extensions === undefined) return { ca: false };
  const list = derChildren(buf, extensions)?.[0];
  if (list?.tag !== 0x30) return null;
  for (const ext of derChildren(buf, list) ?? []) {
    const parts = derChildren(buf, ext);
    const oid = parts?.[0];
    if (parts === null || oid?.tag !== 0x06) return null;
    if (!buf.subarray(oid.start, oid.end).equals(BASIC_CONSTRAINTS_OID)) continue;
    const value = parts[parts.length - 1];
    if (value?.tag !== 0x04) return null;
    const seq = derAt(buf, value.start, value.end);
    if (seq?.tag !== 0x30) return null;
    let ca = false;
    let pathLen: number | undefined;
    for (const field of derChildren(buf, seq) ?? []) {
      if (field.tag === 0x01) ca = buf[field.start] === 0xff;
      else if (field.tag === 0x02) {
        if (field.end - field.start > 4 || (buf[field.start] as number) & 0x80) return null;
        pathLen = 0;
        for (let i = field.start; i < field.end; i++) pathLen = pathLen * 256 + (buf[i] as number);
      }
    }
    return pathLen === undefined ? { ca } : { ca, pathLen };
  }
  return { ca: false };
}

/**
 * True when `cert` may issue a link with `below` intermediates under it: a CA (basicConstraints
 * cA) whose pathLenConstraint, when present, is at least `below` (RFC 5280 6.1.4).
 */
function mayIssue(cert: X509Certificate, below: number): boolean {
  const bc = basicConstraints(cert);
  return bc !== null && bc.ca && (bc.pathLen === undefined || below <= bc.pathLen);
}

/**
 * The CA of the set the leaf chains to, or null (review L2): directly, or through at most
 * MAX_INTERMEDIATES intermediates from the presented chain, each a CA certificate valid now that
 * signed the link below it. Every issuer, the CA of the set too, must be a CA whose
 * pathLenConstraint allows the intermediates below it, so a recheck after a CA change applies the
 * same rules as the handshake. Only a CA of the set ends a path: a self-signed certificate the
 * station sent, or a system root, never does. `checkIssued` checks the issuers' key usage.
 */
function chainsToSet(
  leaf: X509Certificate,
  chain: readonly X509Certificate[],
  cas: readonly X509Certificate[],
  nowMs: number,
): X509Certificate | null {
  let current = leaf;
  const used = new Set<string>();
  for (let depth = 0; depth <= MAX_INTERMEDIATES; depth++) {
    // `depth` intermediates lie below an issuer found at this step.
    const end = cas.find((ca) => validAt(ca, nowMs) && mayIssue(ca, depth) && signs(ca, current));
    if (end !== undefined) return end;
    if (depth === MAX_INTERMEDIATES) return null;
    const next = chain.find(
      (c) =>
        !used.has(c.fingerprint256) && mayIssue(c, depth) && validAt(c, nowMs) && signs(c, current),
    );
    if (next === undefined) return null;
    used.add(next.fingerprint256);
    current = next;
  }
  return null;
}

type CredentialInput = {
  stationId: string;
  presented: PresentedCertificate | undefined;
  /** A Basic header whose user is the station id was sent. */
  basic: boolean;
  trust: TrustView;
  nowMs: number;
  /**
   * The connection is open already. In EVtivity mode the day a certificate expires ends none (safety
   * rule S24): the station renews over it.
   */
  open?: boolean;
};

/** Why a presented certificate signs the member in, or not. */
function certificateProblem(cert: PresentedCertificate, o: CredentialInput): string | null {
  const { leaf } = cert;
  const { trust, nowMs } = o;
  if (!cert.authorized) return 'certificate does not verify';
  const stays = o.open === true && trust.csmsDecides;
  if (!stays && !validAt(leaf, nowMs)) return 'certificate not valid now';
  const authority = chainsToSet(leaf, cert.chain ?? [], trust.cas, nowMs);
  if (authority === null) return 'certificate not issued by the station client CA';
  if (typeof cert.commonName !== 'string' || !trust.namesOf(o.stationId).has(cert.commonName))
    return 'certificate CN is not the station id';
  if (!clientAuthUsage(cert.extKeyUsage)) return 'certificate not for client authentication';
  // The CSMS signed it for this station with its own organization in it. The name the operator set
  // is for the certificates of other authorities.
  const asksForCso = trust.csoName !== '' && !trust.csmsAuthorities.has(authority.fingerprint256);
  if (asksForCso && (typeof cert.organization !== 'string' || cert.organization !== trust.csoName))
    return 'certificate O is not the CSO name';
  return trust.denied.has(leaf.fingerprint256) ? 'certificate denied' : null;
}

/**
 * The one admission decision on a member's credential (plan
 * the design plan, invariants P1 to P3), at connect and at every
 * recheck after a trust change. A presented certificate counts only with a CA set: it must have
 * verified at the handshake, be issued by a CA of the current set (a replaced or removed CA counts
 * no more), be valid at the controller clock, carry one CN that is a name of the member (its id, or
 * its serial number where the CSMS says so, OCPP 2.1 A00.FR.511), allow client
 * authentication, name the configured CSO in one O (A00.FR.404) and not be denied. A profile 3 member
 * signs in only with a certificate. A member the CSMS blocked signs in with nothing.
 *
 * In Universal mode a certificate that fails is refused, never passed over for the password. In
 * EVtivity mode the CSMS knows the security profile of the station and decides about its password
 * (safety rule S26): many stations show a certificate whenever a server asks, so one that does not
 * count is left out and the password goes to the CSMS alone, which refuses it on profile 3.
 */
export function memberCredential(o: CredentialInput): CredentialDecision {
  const { trust } = o;
  if (trust.blocked.has(o.stationId)) return { ok: false, reason: BLOCKED };
  const profile = trust.profileOf(o.stationId);
  const cert = trust.cas.length === 0 ? undefined : o.presented;
  const problem = cert === undefined ? null : certificateProblem(cert, o);
  if (cert !== undefined && problem === null) {
    return {
      ok: true,
      certificate: {
        commonName: String(cert.commonName),
        fingerprint256: cert.leaf.fingerprint256,
      },
      basic: profile === 2 && o.basic,
    };
  }
  if (problem !== null && !(trust.csmsDecides && o.basic && profile === 2))
    return { ok: false, reason: problem };
  if (profile === 3) return { ok: false, reason: 'profile 3 member without a valid certificate' };
  if (!o.basic) return { ok: false, reason: 'no credentials' };
  return { ok: true, basic: true, ...(problem === null ? {} : { ignored: problem }) };
}
