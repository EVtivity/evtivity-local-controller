// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Source guards of plan 10.4 beyond the load rules and the state model.

import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { codeFiles } from './load-rules-guard.js';

const ROOT = path.resolve(import.meta.dirname, '../..');

/** Files under src/ (tests left out) whose text names the purpose an LC must never send. */
function externalConstraintFindings(files: string[], root: string): string[] {
  return files
    .filter((file) => !file.endsWith('.test.ts'))
    .filter((file) => readFileSync(file, 'utf8').includes('ChargingStationExternalConstraints'))
    .map((file) => path.relative(root, file));
}

describe('no LC code path sends ChargingStationExternalConstraints (K03.FR.08, K14.FR.06)', () => {
  it('no source file names it', () => {
    expect(externalConstraintFindings(codeFiles(path.join(ROOT, 'src')), ROOT)).toEqual([]);
  });

  it('fails on a source that builds one (mutation check)', () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'lc-ext-')));
    try {
      const file = path.join(dir, 'limits.ts');
      writeFileSync(file, "export const purpose = 'ChargingStationExternalConstraints';\n");
      expect(externalConstraintFindings([file], dir)).toEqual(['limits.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
