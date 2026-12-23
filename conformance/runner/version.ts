// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

/**
 * Every published runner version with the content hash of the suite it ran.
 * A change to `conformance/` needs a new entry with a new
 * version: the guard test fails when the content hash differs from the last entry. Update it with
 * `npx tsx conformance/runner/stamp.ts <new version>`.
 */
export const VERSION_HISTORY: readonly { version: string; contentHash: string }[] = [
  {
    version: '1.0.0',
    contentHash: '3f0e7b2c23875caeea24c207abe7f7bf27521db199eb184a197ec8124ef1b2ee',
  },
  {
    version: '1.0.1',
    contentHash: '764e777b86fae65afc465aff25a60bb4cc6ad8d48dfad662a1913ad33036cfdf',
  },
];

const last = VERSION_HISTORY.at(-1);
/** The runner version every results file names. */
export const RUNNER_VERSION = last?.version ?? '0.0.0';
/** The content hash of the suite this version names. */
export const CONTENT_HASH = last?.contentHash ?? '';

/** Files whose content the hash covers: the suite (its documents are generated from it), not this file. */
export function suiteFiles(root: string): string[] {
  const out: string[] = [];
  const entries = readdirSync(join(root, 'conformance'), { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = relative(root, join(entry.parentPath, entry.name)).split(sep).join('/');
    if (file === 'conformance/runner/version.ts') continue;
    out.push(file);
  }
  return out.sort();
}

/** SHA-256 over every suite file's path and content, in path order. */
export function contentHash(root: string): string {
  const hash = createHash('sha256');
  for (const file of suiteFiles(root)) {
    hash.update(file);
    hash.update('\0');
    hash.update(readFileSync(join(root, file)));
    hash.update('\0');
  }
  return hash.digest('hex');
}
