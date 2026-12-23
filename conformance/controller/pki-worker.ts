// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The case PKI in a child process (conformance/controller/pki.ts): createTestPki and its methods
// run blocking openssl calls, which must not stall the runner process that times every case.
// Protocol: the first stdout line is the PKI's data; then one JSON request per stdin line,
// { id, method, args }, and one JSON reply per stdout line, { id, result } or { id, error }.

import { createInterface } from 'node:readline';
import { createTestPki } from '../../src/testing/pki.js';

const pki = createTestPki(process.argv[2] ?? 'LC01');

/** Runs one PKI method by name. */
function run(method: string, a: unknown[]): unknown {
  const id = String(a[0]);
  switch (method) {
    case 'station':
      return pki.station(id);
    case 'rogueStation':
      return pki.rogueStation(id);
    case 'stationUnderNonCa':
      return pki.stationUnderNonCa(id);
    case 'intermediateStation':
      return pki.intermediateStation(id);
    case 'stationWith':
      return pki.stationWith(id, a[1] as Parameters<typeof pki.stationWith>[1]);
    case 'encryptedKeyFile':
      return pki.encryptedKeyFile(id, String(a[1]), String(a[2]));
    default:
      throw new Error(`unknown PKI method ${method}`);
  }
}

const data = {
  dir: pki.dir,
  caCert: pki.caCert,
  csmsCert: pki.csmsCert,
  csmsKey: pki.csmsKey,
  lcServerCert: pki.lcServerCert,
  lcServerKey: pki.lcServerKey,
  lcClientCert: pki.lcClientCert,
  lcClientKey: pki.lcClientKey,
  rogueCaCert: pki.rogueCaCert,
  rootPathLenZeroCert: pki.rootPathLenZeroCert,
  intermediateCaCert: pki.intermediateCaCert,
  files: pki.files,
  lcServerRsaCert: pki.lcServerRsaCert,
  lcServerRsaKey: pki.lcServerRsaKey,
};
process.stdout.write(`${JSON.stringify(data)}\n`);
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, args } = JSON.parse(line) as { id: number; method: string; args: unknown[] };
  try {
    process.stdout.write(`${JSON.stringify({ id, result: run(method, args) })}\n`);
  } catch (err) {
    process.stdout.write(
      `${JSON.stringify({ id, error: err instanceof Error ? err.message : String(err) })}\n`,
    );
  }
}
