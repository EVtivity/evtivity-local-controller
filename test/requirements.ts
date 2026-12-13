// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Local Controller requirements of the whitepaper (LC.0xx, LC01, LC02, LC03) that must each
 * have a named test (plan section 13). Each task adds the ids it implements here in the same
 * change.
 */
export const REQUIRED_IDS: readonly string[] = [
  // Task 2.2: device model and own boot flow.
  'LC.011',
  'LC.012',
  'LC.014',
  'LC.015',
  'LC.016',
  'LC01.FR.010',
  'LC02.FR.010',
  'LC02.FR.020',
  'LC02.FR.100',
  'LC02.FR.110',
  'LC03.FR.030',
  // Task 2.3: station server and CSMS link.
  'LC.020',
  'LC.022',
  'LC.050',
  'LC.060',
  // Task 2.4: bridge.
  'LC.030',
  'LC.040',
  'LC01.FR.030',
  'LC02.FR.030',
  'LC03.FR.010',
  'LC03.FR.020',
  // Task 2.5: profile 2 and the credentials cache.
  'LC.051',
  'LC.052',
  'LC.053',
  'LC.054',
  'LC.055',
  // Task 2.6: profile 3.
  'LC.081',
  'LC.082',
];

/** A test name that starts with a requirement id, such as `LC.121 answers {} and queues`. */
const TEST_TITLE =
  /\bit(?:\.each\([^)]*\))?\(\s*['"`]((?:LC\.\d{3}|LC0[1-3]\.FR\.\d{3})\b[^'"`]*)['"`]/g;

/** The requirement ids named at the start of test titles in the given source text. */
export function requirementIdsIn(source: string): string[] {
  const ids: string[] = [];
  for (const match of source.matchAll(TEST_TITLE)) {
    const id = /^(LC\.\d{3}|LC0[1-3]\.FR\.\d{3})/.exec(match[1] ?? '')?.[1];
    if (id !== undefined) ids.push(id);
  }
  return ids;
}

/** Every requirement id with a test in a `*.test.ts` file under the given folders. */
export async function testedRequirementIds(roots: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const root of roots) {
    const entries = await readdir(root, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.test.ts')) continue;
      const text = await readFile(join(entry.parentPath, entry.name), 'utf8');
      for (const id of requirementIdsIn(text)) found.add(id);
    }
  }
  return found;
}
