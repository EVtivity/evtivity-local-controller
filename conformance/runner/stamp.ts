// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Adds a VERSION_HISTORY entry for the current suite content:
//   npx tsx conformance/runner/stamp.ts <version>
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { contentHash, VERSION_HISTORY } from './version.js';

const version = process.argv[2];
if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) {
  console.error('usage: stamp.ts <semver>');
  process.exit(2);
}
const root = join(import.meta.dirname, '..', '..');
const hash = contentHash(root);
const file = join(import.meta.dirname, 'version.ts');
const text = readFileSync(file, 'utf8');
const entries = VERSION_HISTORY.filter((e) => e.contentHash !== 'unstamped');
if (entries.some((e) => e.version === version)) {
  console.error(`version ${version} is already published`);
  process.exit(1);
}
const list = [...entries, { version, contentHash: hash }]
  .map((e) => `  { version: '${e.version}', contentHash: '${e.contentHash}' },`)
  .join('\n');
writeFileSync(file, text.replace(/(VERSION_HISTORY[^=]*= \[\n)[\s\S]*?(\n\];)/, `$1${list}$2`));
console.log(`runner ${version} ${hash}`);
