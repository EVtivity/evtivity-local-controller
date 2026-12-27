// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { X509Certificate, createPrivateKey } from 'node:crypto';

/**
 * The station-facing server certificates (the design plan,
 * section 2.3, safety spec T1 and T2). OCPP 2.1 A00.FR.421 asks the CSMS role for the
 * TLS_ECDHE_ECDSA and the TLS_RSA suites, which "will have to provide 2 different certificates".
 * The station port serves up to one pair per key type; OpenSSL picks the one the ClientHello
 * supports.
 */

/** One certificate chain (leaf first) with its key; the passphrase when the key is encrypted. */
export interface ServerPair {
  cert: string;
  key: string;
  passphrase?: string;
}

/** A pair the station port serves, with its key type and leaf. */
export interface ServedPair extends ServerPair {
  /** The key type (`ec`, `rsa`, ...), one pair of each at most. */
  type: string;
  subject: string;
  validTo: string;
  /** Signed by itself, as the one an installation starts with. */
  selfSigned: boolean;
}

function leafOf(chain: string): X509Certificate | null {
  const pem = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/.exec(chain)?.[0];
  if (pem === undefined) return null;
  try {
    return new X509Certificate(pem);
  } catch {
    return null;
  }
}

/** The pair's key type when its key opens and matches its leaf (T2); null otherwise. */
export function pairOf(pair: ServerPair): ServedPair | null {
  const leaf = leafOf(pair.cert);
  if (leaf === null) return null;
  try {
    const key = createPrivateKey({
      key: pair.key,
      format: 'pem',
      ...(pair.passphrase === undefined ? {} : { passphrase: pair.passphrase }),
    });
    const type = key.asymmetricKeyType;
    if (type === undefined || !leaf.checkPrivateKey(key)) return null;
    const selfSigned = leaf.subject === leaf.issuer;
    return { ...pair, type, subject: leaf.subject, validTo: leaf.validTo, selfSigned };
  } catch {
    // fail-closed: a key that does not open is never served.
    return null;
  }
}

/**
 * `servedServerPairs` of the safety spec (T1): the candidates in their fixed order (Universal
 * uploads, installed LCCertificates, bootstrap pairs), the first usable pair of each key type.
 * An RSA pair never takes the place of the EC pair, and the reverse.
 */
export function servedServerPairs(
  candidates: readonly (ServerPair | null | undefined)[],
): ServedPair[] {
  const served: ServedPair[] = [];
  for (const candidate of candidates) {
    if (candidate == null) continue;
    const pair = pairOf(candidate);
    if (pair === null || served.some((s) => s.type === pair.type)) continue;
    served.push(pair);
  }
  return served;
}

/** The TLS options of the served pairs (Node takes arrays of keys and certificates). */
export function tlsOptionsOf(pairs: readonly ServerPair[]): {
  cert: string[];
  key: { pem: string; passphrase?: string }[];
} {
  return {
    cert: pairs.map((p) => p.cert),
    key: pairs.map((p) =>
      p.passphrase === undefined ? { pem: p.key } : { pem: p.key, passphrase: p.passphrase },
    ),
  };
}

/**
 * The station port's cipher list (T3): the ECDHE-ECDSA GCM suites first, so a client that offers
 * both key types gets the EC pair, then Node's default, with RSA key exchange limited to the two
 * GCM suites OCPP 2.1 A00.FR.421 names (TLS_RSA_WITH_AES_128_GCM_SHA256 and
 * TLS_RSA_WITH_AES_256_GCM_SHA384). `-kRSA` removes every RSA key exchange suite; the two are
 * added back by name.
 */
export function stationCiphers(defaults: string): string {
  return `ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES256-GCM-SHA384:${defaults}:-kRSA:AES128-GCM-SHA256:AES256-GCM-SHA384`;
}
