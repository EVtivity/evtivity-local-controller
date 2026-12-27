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

/** The CSR in PEM for `commonName` and the single DNS name `dnsName`. */
export function createCsr(o: {
  publicKey: KeyObject;
  privateKey: KeyObject;
  commonName: string;
  dnsName: string;
}): string {
  const subject = commonName(o.commonName);
  const spki = o.publicKey.export({ format: 'der', type: 'spki' });
  const san = seq(tlv(0x82, Buffer.from(o.dnsName, 'ascii')));
  const extensions = seq(seq(oid(OID.subjectAltName), tlv(0x04, san)));
  const attributes = tlv(0xa0, seq(oid(OID.extensionRequest), set(extensions)));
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
