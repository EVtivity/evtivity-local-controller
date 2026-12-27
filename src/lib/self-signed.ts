// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
} from 'node:crypto';
import { isIP } from 'node:net';
import { commonName, oid, pemBlock, seq, tlv } from './der.js';

/** How long the certificate of a new install is valid: one the operator has time to replace. */
export const SELF_SIGNED_DAYS = 365;

/** UTCTime until 2049, GeneralizedTime after it (RFC 5280 4.1.2.5). */
function time(ms: number): Buffer {
  const text = `${new Date(ms).toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
  return ms < Date.UTC(2050, 0)
    ? tlv(0x17, Buffer.from(text.slice(2), 'ascii'))
    : tlv(0x18, Buffer.from(text, 'ascii'));
}

function alternativeName(name: string): Buffer {
  const family = isIP(name);
  if (family === 0) return tlv(0x82, Buffer.from(name, 'ascii'));
  if (family === 4) return tlv(0x87, Buffer.from(name.split('.').map(Number)));
  const parts = new URL(`https://[${name}]`).hostname.slice(1, -1).split('::');
  const words = (part: string | undefined): number[] =>
    (part ?? '')
      .split(':')
      .filter((w) => w !== '')
      .map((w) => parseInt(w, 16));
  const [head, tail] = [words(parts[0]), words(parts[1])];
  const all = [...head, ...Array<number>(8 - head.length - tail.length).fill(0), ...tail];
  return tlv(0x87, Buffer.from(all.flatMap((w) => [w >> 8, w & 0xff])));
}

/** RFC 5280 4.2.1.2 (1): the SHA-1 of the public key, which names it and protects nothing. */
function keyId(spki: Buffer): Buffer {
  // An EC P-256 key: the last 65 bytes are the public point.
  return createHash('sha1').update(spki.subarray(-65)).digest();
}

/**
 * Makes an ECDSA P-256 certificate with SHA-256 and its key, encrypted PKCS#8 under the
 * controller's key passphrase. `issuer`: `self`, a server certificate that signs itself; `ca`, a
 * CA; else the CA that signs it.
 */
export function issueCertificate(o: {
  subject: string;
  names?: string[];
  days: number;
  passphrase: string;
  nowMs: number;
  issuer: 'self' | 'ca' | { cert: string; key: string; subject: string };
}): { cert: string; key: string } {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const signer =
    typeof o.issuer === 'string'
      ? { key: privateKey, name: o.subject, id: keyId(spki) }
      : {
          key: createPrivateKey({ key: o.issuer.key, passphrase: o.passphrase }),
          name: o.issuer.subject,
          id: keyId(createPublicKey(o.issuer.cert).export({ format: 'der', type: 'spki' })),
        };
  const ca = o.issuer === 'ca';
  const algorithm = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  // Positive and not zero (RFC 5280 4.1.2.2).
  const serial = randomBytes(16);
  serial[0] = ((serial[0] ?? 0) & 0x7f) | 0x40;
  const extension = (id: string, value: Buffer, critical = false): Buffer =>
    seq(oid(id), ...(critical ? [Buffer.from([0x01, 0x01, 0xff])] : []), tlv(0x04, value));
  const extensions = [
    extension('2.5.29.19', ca ? seq(Buffer.from([0x01, 0x01, 0xff])) : seq(), true),
    // A CA: keyCertSign and cRLSign. A server: digitalSignature.
    extension(
      '2.5.29.15',
      Buffer.from(ca ? [0x03, 0x02, 0x01, 0x06] : [0x03, 0x02, 0x07, 0x80]),
      true,
    ),
    extension('2.5.29.14', tlv(0x04, keyId(spki))),
    extension('2.5.29.35', seq(tlv(0x80, signer.id))),
    ...(ca ? [] : [extension('2.5.29.37', seq(oid('1.3.6.1.5.5.7.3.1')))]), // serverAuth
    ...(o.names === undefined
      ? []
      : [extension('2.5.29.17', seq(...o.names.map(alternativeName)))]),
  ];
  const tbs = seq(
    tlv(0xa0, Buffer.from([0x02, 0x01, 0x02])), // v3
    tlv(0x02, serial),
    algorithm,
    commonName(signer.name),
    // One hour back: a browser or station whose clock is a little behind accepts it.
    seq(time(o.nowMs - 3_600_000), time(o.nowMs + o.days * 86_400_000)),
    commonName(o.subject),
    spki,
    tlv(0xa3, seq(...extensions)),
  );
  const signature = sign('sha256', tbs, { key: signer.key, dsaEncoding: 'der' });
  return {
    cert: pemBlock(
      'CERTIFICATE',
      seq(tbs, algorithm, tlv(0x03, Buffer.concat([Buffer.from([0]), signature]))),
    ),
    key: privateKey.export({
      type: 'pkcs8',
      format: 'pem',
      cipher: 'aes-256-cbc',
      passphrase: o.passphrase,
    }),
  };
}

/**
 * The station-facing certificate a new native install starts with: it signs itself for `names` (the
 * first is the common name). The admin page is reachable with it, and stations connect once the
 * operator set up a certificate they trust or the CSMS signed one.
 */
export function createSelfSigned(o: { names: string[]; passphrase: string; nowMs: number }): {
  cert: string;
  key: string;
} {
  const subject = o.names[0];
  if (subject === undefined) throw new Error('a certificate needs a name');
  return issueCertificate({ ...o, subject, days: SELF_SIGNED_DAYS, issuer: 'self' });
}
