// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { sign, type KeyObject } from 'node:crypto';

/**
 * A PKCS#10 certificate signing request (RFC 2986) for an EC P-256 key with one subject common
 * name and one DNS subject alternative name, signed with ECDSA SHA-256. Written with the few DER
 * rules it needs, so the LC carries no X.509 library (docs/decisions.md LCD-41).
 */

function length(n: number): Buffer {
  if (n < 0x80) return Buffer.from([n]);
  const bytes: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) bytes.unshift(v & 0xff);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag: number, value: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), length(value.length), value]);
}

const seq = (...items: Buffer[]): Buffer => tlv(0x30, Buffer.concat(items));
const set = (...items: Buffer[]): Buffer => tlv(0x31, Buffer.concat(items));

function oid(dotted: string): Buffer {
  const parts = dotted.split('.').map(Number);
  const first = parts[0] ?? 0;
  const second = parts[1] ?? 0;
  const bytes: number[] = [first * 40 + second];
  for (const part of parts.slice(2)) {
    const chunk: number[] = [part & 0x7f];
    for (let v = Math.floor(part / 128); v > 0; v = Math.floor(v / 128)) {
      chunk.unshift((v & 0x7f) | 0x80);
    }
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

const OID = {
  commonName: '2.5.4.3',
  extensionRequest: '1.2.840.113549.1.9.14',
  subjectAltName: '2.5.29.17',
  ecdsaWithSha256: '1.2.840.10045.4.3.2',
};

/** Characters a PrintableString takes (RFC 5280 appendix B); others go as UTF8String. */
const PRINTABLE = /^[A-Za-z0-9 '()+,\-./:=?]*$/;

/** The CSR in PEM for `commonName` and the single DNS name `dnsName`. */
export function createCsr(o: {
  publicKey: KeyObject;
  privateKey: KeyObject;
  commonName: string;
  dnsName: string;
}): string {
  const cnValue = Buffer.from(o.commonName, 'utf8');
  const subject = seq(
    set(seq(oid(OID.commonName), tlv(PRINTABLE.test(o.commonName) ? 0x13 : 0x0c, cnValue))),
  );
  const spki = o.publicKey.export({ format: 'der', type: 'spki' });
  const san = seq(tlv(0x82, Buffer.from(o.dnsName, 'ascii')));
  const extensions = seq(seq(oid(OID.subjectAltName), tlv(0x04, san)));
  const attributes = tlv(0xa0, seq(oid(OID.extensionRequest), set(extensions)));
  const info = seq(tlv(0x02, Buffer.from([0])), subject, spki, attributes);
  const signature = sign('sha256', info, { key: o.privateKey, dsaEncoding: 'der' });
  const der = seq(
    info,
    seq(oid(OID.ecdsaWithSha256)),
    tlv(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const body = der
    .toString('base64')
    .replace(/(.{64})/g, '$1\n')
    .trimEnd();
  return `-----BEGIN CERTIFICATE REQUEST-----\n${body}\n-----END CERTIFICATE REQUEST-----\n`;
}
