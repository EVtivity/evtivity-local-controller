// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  REQUIRED_IDS,
  REQUIREMENTS,
  requirementIdsIn,
  testedRequirementIds,
} from './requirements.js';

describe('requirement list check', () => {
  it('finds requirement ids at the start of test titles only', () => {
    const source = [
      "it('LC.121 answers {} and queues', () => {});",
      'it("LC02.FR.030 fills the shared cache", () => {});',
      "it('relays LC.030 frames', () => {});",
      "describe('LC.040 replies', () => {});",
    ].join('\n');
    expect(requirementIdsIn(source)).toEqual(['LC.121', 'LC02.FR.030']);
  });

  it('counts every id of a title that lists ids or names a range', () => {
    const source = [
      "it('LC.063 and LC.064 answer an unverified station', () => {});",
      "it('LC.090 to LC.092 answer the configured boot status', () => {});",
      "it('LC.051, LC.094 close the station socket', () => {});",
      "it('LC01.FR.020 to LC01.FR.040 allocate', () => {});",
      "it('LC.121 answers to LC.150 later', () => {});",
      "it('LC.099 to LC01.FR.010 is no range', () => {});",
    ].join('\n');
    expect(requirementIdsIn(source)).toEqual([
      'LC.063',
      'LC.064',
      'LC.090',
      'LC.091',
      'LC.092',
      'LC.051',
      'LC.094',
      'LC01.FR.020',
      'LC01.FR.021',
      'LC01.FR.022',
      'LC01.FR.023',
      'LC01.FR.024',
      'LC01.FR.025',
      'LC01.FR.026',
      'LC01.FR.027',
      'LC01.FR.028',
      'LC01.FR.029',
      'LC01.FR.030',
      'LC01.FR.031',
      'LC01.FR.032',
      'LC01.FR.033',
      'LC01.FR.034',
      'LC01.FR.035',
      'LC01.FR.036',
      'LC01.FR.037',
      'LC01.FR.038',
      'LC01.FR.039',
      'LC01.FR.040',
      'LC.121',
    ]);
  });

  it('lists each v1.0 requirement id once, with its wording and status', () => {
    const ids = REQUIREMENTS.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.filter((id) => id.startsWith('LC.'))).toHaveLength(56);
    expect(ids.filter((id) => /^LC0[1-3]\.FR\./.test(id))).toHaveLength(14);
    for (const r of REQUIREMENTS) expect(r.text.length).toBeGreaterThan(0);
    const status = (id: string) => REQUIREMENTS.find((r) => r.id === id)?.status;
    expect(status('LC.014')).toBe('csms');
    expect(status('LC.083')).toBe('csms');
    for (const id of ['LC.067', 'LC.080', 'LC.084']) expect(status(id)).toBe('station');
    for (const r of REQUIREMENTS) {
      if (r.status === 'partly' || r.status === 'not-met') expect(r.note).toBeDefined();
    }
  });

  it('does not count the example titles of this file as tests', async () => {
    // LC01.FR.021 appears only in the range example above.
    const tested = await testedRequirementIds([import.meta.dirname]);
    expect(tested.has('LC01.FR.021')).toBe(false);
  });

  it('every required requirement id has a named test', async () => {
    const root = join(import.meta.dirname, '..');
    const tested = await testedRequirementIds([join(root, 'src'), join(root, 'test')]);
    const missing = REQUIRED_IDS.filter((id) => !tested.has(id));
    expect(missing).toEqual([]);
  });
});
