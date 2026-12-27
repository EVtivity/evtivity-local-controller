// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate } from 'node:crypto';
import { isIP } from 'node:net';
import { issueCertificate } from '../lib/self-signed.js';
import type { UploadedServerTls } from '../lib/server-certificate.js';

/** Store key of the controller's own CA for its stations: the certificate and its encrypted key. */
export const STATION_CA_KEY = 'lc:stationCaEnc';
/** Stations keep the CA for their life; the server certificate is renewed by itself. */
export const STATION_CA_DAYS = 20 * 365;
export const STATION_CERTIFICATE_DAYS = 365;

const CA_NAME = 'EVtivity Local Controller Station CA';

/** The CA as stored; the key is encrypted PKCS#8 under the controller's key passphrase. */
export interface StationCa {
  cert: string;
  key: string;
}

export function parseStationCa(text: string | undefined): StationCa | null {
  if (text === undefined || text === '') return null;
  try {
    const value = JSON.parse(text) as Partial<StationCa>;
    return typeof value.cert === 'string' && typeof value.key === 'string'
      ? { cert: value.cert, key: value.key }
      : null;
  } catch {
    return null;
  }
}

/** Makes a server certificate for `host`, and the CA first when there is none yet. */
export function makeStationCertificate(o: {
  ca: StationCa | null;
  host: string;
  passphrase: string;
  nowMs: number;
}): { ca: StationCa; tls: UploadedServerTls } {
  const { passphrase, nowMs } = o;
  const ca =
    o.ca ??
    issueCertificate({ subject: CA_NAME, days: STATION_CA_DAYS, passphrase, nowMs, issuer: 'ca' });
  const tls = issueCertificate({
    subject: o.host,
    names: [o.host],
    days: STATION_CERTIFICATE_DAYS,
    passphrase,
    nowMs,
    issuer: { ...ca, subject: CA_NAME },
  });
  return { ca, tls };
}

/**
 * Whether the served certificate is one of the controller's own CA and two thirds of its life are
 * over, or it names another host. A certificate the operator uploaded is never touched.
 */
export function needsRenewal(o: {
  ca: StationCa;
  served: UploadedServerTls;
  host: string;
  nowMs: number;
}): boolean {
  const leaf = new X509Certificate(o.served.cert);
  if (!leaf.checkIssued(new X509Certificate(o.ca.cert))) return false;
  const from = Date.parse(leaf.validFrom);
  const to = Date.parse(leaf.validTo);
  const named = isIP(o.host) === 0 ? leaf.checkHost(o.host) : leaf.checkIP(o.host);
  return named === undefined || o.nowMs >= from + ((to - from) * 2) / 3;
}
