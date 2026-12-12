// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REQUIRED_IDS, requirementIdsIn, testedRequirementIds } from './requirements.js';

describe('requirement list check', () => {
  it('finds requirement ids at the start of test titles only', () => {
    const source = [
      "it('LC.121 answers {} and queues', () => {});",
      'it("LC01.FR.030 intercepts a member TxProfile", () => {});',
      "it('relays LC.030 frames', () => {});",
      "describe('LC.040 replies', () => {});",
    ].join('\n');
    expect(requirementIdsIn(source)).toEqual(['LC.121', 'LC01.FR.030']);
  });

  it('every required requirement id has a named test', async () => {
    const root = join(import.meta.dirname, '..');
    const tested = await testedRequirementIds([join(root, 'src'), join(root, 'test')]);
    const missing = REQUIRED_IDS.filter((id) => !tested.has(id));
    expect(missing).toEqual([]);
  });
});
