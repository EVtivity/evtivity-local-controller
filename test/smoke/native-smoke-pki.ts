// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Writes the throwaway test PKI of the package smoke test as one file: the hosts have no openssl.
// Usage: native-smoke-pki.ts <file>

import { rmSync, writeFileSync } from 'node:fs';
import { createTestPki } from '../../src/testing/pki.js';

const file = process.argv[2];
if (file === undefined) throw new Error('usage: native-smoke-pki.ts <file>');
const pki = createTestPki();
const { caCert, csmsCert, csmsKey, lcServerCert, lcServerKey } = pki;
writeFileSync(file, JSON.stringify({ caCert, csmsCert, csmsKey, lcServerCert, lcServerKey }));
rmSync(pki.dir, { recursive: true, force: true });
