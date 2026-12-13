// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Source guards of plan 10.4 beyond the load rules and the state model.

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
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

/**
 * Files allowed to read a `.password` property (I8, LC.053): the bootstrap (the LC's own
 * commissioning password), the controller (the LC's own Basic header), the station server
 * (parsing what a station presents), member admission (handing it to the cache) and the
 * credentials cache (which hashes it).
 */
const PASSWORD_READERS = new Set([
  'src/lib/bootstrap.ts',
  'src/controller.ts',
  'src/station-server/index.ts',
  'src/bridge/members.ts',
  'src/credentials-cache/index.ts',
  // Names credential fields to mask; it reads none.
  'src/lib/logger.ts',
]);

function passwordReadFindings(files: string[], root: string): string[] {
  const findings: string[] = [];
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    if (rel.endsWith('.test.ts') || rel.startsWith('src/testing/') || PASSWORD_READERS.has(rel))
      continue;
    if (/\.password\b|\['password'\]/.test(readFileSync(file, 'utf8'))) findings.push(rel);
  }
  return findings;
}

describe('no path persists a plaintext password (I8, LC.053)', () => {
  it('only the listed modules read a password, and the store holds hashes only', () => {
    expect(passwordReadFindings(codeFiles(path.join(ROOT, 'src')), ROOT)).toEqual([]);
    const store = readFileSync(path.join(ROOT, 'src/store/core.ts'), 'utf8');
    expect(store).not.toMatch(/password/i);
  });

  it('fails on another module that reads a password (mutation check)', () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'lc-pw-')));
    try {
      const file = path.join(dir, 'src/bridge/session.ts');
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, 'export const leak = (c: { password: string }) => c.password;\n');
      expect(passwordReadFindings([file], dir)).toEqual(['src/bridge/session.ts']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
