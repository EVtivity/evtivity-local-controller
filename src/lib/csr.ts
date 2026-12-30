// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { sign, type KeyObject } from 'node:crypto';
import { commonName, oid, pemBlock, seq, set, tlv } from './der.js';

/**
 * A PKCS#10 certificate signing request (RFC 2986) for an EC P-384 key (signed with ECDSA SHA-384)
 * or an RSA key (signed with RSA PKCS#1 v1.5 SHA-256, RFC 4055) with one subject common name and
 * one DNS subject alternative name. Written with the few DER rules it needs, so the LC carries no
 * X.509 library (LCD-41). The RSA form serves the TLS_RSA suites of OCPP 2.1 A00.FR.421.
 */

const OID = {
  extensionRequest: '1.2.840.113549.1.9.14',
  subjectAltName: '2.5.29.17',
  ecdsaWithSha384: '1.2.840.10045.4.3.3',
  sha256WithRsaEncryption: '1.2.840.113549.1.1.11',
};

/** The attribute that asks for one DNS name. */
function dnsRequest(dnsName: string): Buffer {
  const san = seq(tlv(0x82, Buffer.from(dnsName, 'ascii')));
  const extensions = seq(seq(oid(OID.subjectAltName), tlv(0x04, san)));
  return seq(oid(OID.extensionRequest), set(extensions));
}

/** The CSR in PEM for `commonName`, with the single DNS name `dnsName` of a server certificate. */
export function createCsr(o: {
  publicKey: KeyObject;
  privateKey: KeyObject;
  commonName: string;
  organization?: string;
  /** Left out for a client certificate. */
  dnsName?: string;
}): string {
  const subject = commonName(o.commonName, o.organization);
  const spki = o.publicKey.export({ format: 'der', type: 'spki' });
  const attributes = tlv(0xa0, o.dnsName === undefined ? Buffer.alloc(0) : dnsRequest(o.dnsName));
  const info = seq(tlv(0x02, Buffer.from([0])), subject, spki, attributes);
  const rsa = o.privateKey.asymmetricKeyType === 'rsa';
  const signature = rsa
    ? sign('sha256', info, o.privateKey)
    : sign('sha384', info, { key: o.privateKey, dsaEncoding: 'der' });
  // RFC 4055 section 5: sha256WithRSAEncryption carries NULL parameters; ECDSA none (RFC 5758).
  const algorithm = rsa
    ? seq(oid(OID.sha256WithRsaEncryption), Buffer.from([0x05, 0x00]))
    : seq(oid(OID.ecdsaWithSha384));
  const der = seq(info, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature])));
  return pemBlock('CERTIFICATE REQUEST', der);
}
