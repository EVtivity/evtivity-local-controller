// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { X509Certificate } from 'node:crypto';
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
    }
  | { ok: false; reason: string };

/** Most intermediates between a member certificate and a CA of the set. */
export const MAX_INTERMEDIATES = 3;

const signs = (issuer: X509Certificate, cert: X509Certificate): boolean =>
  cert.checkIssued(issuer) && cert.verify(issuer.publicKey);

const validAt = (cert: X509Certificate, nowMs: number): boolean =>
  nowMs >= cert.validFromDate.getTime() && nowMs < cert.validToDate.getTime();

/** One DER element: its tag and the bounds of its content in the buffer. */
interface Der {
  tag: number;
  start: number;
  end: number;
}

/** Reads the DER element at `at` (definite lengths only, as DER requires); null when malformed. */
function derAt(buf: Buffer, at: number, limit: number): Der | null {
  if (at + 2 > limit) return null;
  const tag = buf[at] as number;
  let length = buf[at + 1] as number;
  let start = at + 2;
  if (length & 0x80) {
    const n = length & 0x7f;
    if (n === 0 || n > 4 || start + n > limit) return null;
    length = 0;
    for (let i = 0; i < n; i++) length = length * 256 + (buf[start + i] as number);
    start += n;
  }
  const end = start + length;
  return end > limit ? null : { tag, start, end };
}

/** The child elements of a constructed element; null when one is malformed. */
function derChildren(buf: Buffer, parent: Der): Der[] | null {
  const out: Der[] = [];
  for (let at = parent.start; at < parent.end;) {
    const child = derAt(buf, at, parent.end);
    if (child === null) return null;
    out.push(child);
    at = child.end;
  }
  return out;
}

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
 * True when the leaf chains to a CA of the set (review L2): directly, or through at most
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
): boolean {
  let current = leaf;
  const used = new Set<string>();
  for (let depth = 0; depth <= MAX_INTERMEDIATES; depth++) {
    // `depth` intermediates lie below an issuer found at this step.
    if (cas.some((ca) => validAt(ca, nowMs) && mayIssue(ca, depth) && signs(ca, current)))
      return true;
    if (depth === MAX_INTERMEDIATES) return false;
    const next = chain.find(
      (c) =>
        !used.has(c.fingerprint256) && mayIssue(c, depth) && validAt(c, nowMs) && signs(c, current),
    );
    if (next === undefined) return false;
    used.add(next.fingerprint256);
    current = next;
  }
  return false;
}

/**
 * The one admission decision on a member's credential (plan
 * the design plan, invariants P1 to P3), at connect and at every
 * recheck after a trust change. A presented certificate counts only with a CA set: it must have
 * verified at the handshake, be issued by a CA of the current set (a replaced or removed CA counts
 * no more), be valid at the controller clock, carry one CN equal to the member id, allow client
 * authentication, name the configured CSO in one O (A00.FR.404) and not be denied. A certificate
 * that fails is refused, never passed over for the password. A profile 3 member signs in only
 * with a certificate.
 */
export function memberCredential(o: {
  stationId: string;
  presented: PresentedCertificate | undefined;
  /** A Basic header whose user is the station id was sent. */
  basic: boolean;
  trust: TrustView;
  nowMs: number;
}): CredentialDecision {
  const profile = o.trust.profileOf(o.stationId);
  const cert = o.trust.cas.length === 0 ? undefined : o.presented;
  if (cert !== undefined) {
    const leaf = cert.leaf;
    if (!cert.authorized) return { ok: false, reason: 'certificate does not verify' };
    if (!(o.nowMs >= leaf.validFromDate.getTime() && o.nowMs < leaf.validToDate.getTime()))
      return { ok: false, reason: 'certificate not valid now' };
    if (!chainsToSet(leaf, cert.chain ?? [], o.trust.cas, o.nowMs))
      return { ok: false, reason: 'certificate not issued by the station client CA' };
    if (typeof cert.commonName !== 'string' || cert.commonName !== o.stationId)
      return { ok: false, reason: 'certificate CN is not the station id' };
    if (!clientAuthUsage(cert.extKeyUsage))
      return { ok: false, reason: 'certificate not for client authentication' };
    if (
      o.trust.csoName !== '' &&
      (typeof cert.organization !== 'string' || cert.organization !== o.trust.csoName)
    )
      return { ok: false, reason: 'certificate O is not the CSO name' };
    if (o.trust.denied.has(leaf.fingerprint256)) return { ok: false, reason: 'certificate denied' };
    return {
      ok: true,
      certificate: { commonName: cert.commonName, fingerprint256: leaf.fingerprint256 },
      basic: profile === 2 && o.basic,
    };
  }
  if (profile === 3) return { ok: false, reason: 'profile 3 member without a valid certificate' };
  if (!o.basic) return { ok: false, reason: 'no credentials' };
  return { ok: true, basic: true };
}
