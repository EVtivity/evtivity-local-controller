// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { codeFiles } from './load-rules-guard.js';
import { stateFieldFindings } from './state-model-guard.js';

const ROOT = path.resolve(import.meta.dirname, '../..');
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('budget and limit records are read only through their state functions (10.2)', () => {
  it('no LC source outside the store writers and the state functions reaches the raw fields', () => {
    expect(stateFieldFindings(codeFiles(path.join(ROOT, 'src')), ROOT)).toEqual([]);
  });

  it('fails on a module that reads the budget or the records itself (mutation check)', () => {
    const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'lc-state-')));
    dirs.push(dir);
    const file = path.join(dir, 'src/load-balancer/cycle.ts');
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(
      file,
      [
        'declare const store: { readBudgetRecord(): Promise<unknown> };',
        'export const budget = store.readBudgetRecord();',
        "export const sql = 'SELECT records FROM zone_records';",
      ].join('\n'),
    );
    expect(stateFieldFindings([file], dir)).toEqual([
      'src/load-balancer/cycle.ts reads readBudgetRecord',
      'src/load-balancer/cycle.ts reads zone_records',
    ]);
  });
});
