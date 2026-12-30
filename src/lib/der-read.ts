// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** The few DER rules the controller needs to read what Node.js does not give of a certificate. */

/** One DER element: its tag and the bounds of its content in the buffer. */
export interface Der {
  tag: number;
  start: number;
  end: number;
}

/** Reads the DER element at `at` (definite lengths only, as DER requires); null when malformed. */
export function derAt(buf: Buffer, at: number, limit: number): Der | null {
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
export function derChildren(buf: Buffer, parent: Der): Der[] | null {
  const out: Der[] = [];
  for (let at = parent.start; at < parent.end;) {
    const child = derAt(buf, at, parent.end);
    if (child === null) return null;
    out.push(child);
    at = child.end;
  }
  return out;
}

/** The DER of the issuer name and the bits of the public key (RFC 6960, CertID); null when malformed. */
export function issuerAndKey(raw: Buffer): { issuer: Buffer; publicKeyBits: Buffer } | null {
  const certificate = derAt(raw, 0, raw.length);
  const tbs = certificate === null ? undefined : derChildren(raw, certificate)?.[0];
  const fields = tbs === undefined ? null : derChildren(raw, tbs);
  if (fields === null) return null;
  // version [0], serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo
  const at = fields[0]?.tag === 0xa0 ? 1 : 0;
  const [issuer, spki] = [fields[at + 2], fields[at + 5]];
  const previous = fields[at + 1];
  const bits = spki === undefined ? undefined : derChildren(raw, spki)?.[1];
  if (issuer?.tag !== 0x30 || previous === undefined || bits?.tag !== 0x03) return null;
  return {
    issuer: raw.subarray(previous.end, issuer.end),
    // The first byte counts the unused bits.
    publicKeyBits: raw.subarray(bits.start + 1, bits.end),
  };
}
