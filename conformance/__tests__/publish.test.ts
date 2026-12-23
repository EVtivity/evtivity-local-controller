// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { EVTIVITY_IS } from '../is/evtivity.js';
import { PARTLY_MET } from '../requirements/partly.js';
import { gateProblems, mergeResults } from '../runner/publish.js';
import { buildResults, requirementResult, type ResultsFile } from '../runner/results.js';
import { runSuite } from '../runner/runner.js';
import { check, type CaseDefinition, type Status } from '../runner/types.js';

function def(id: string, outcome: Status): CaseDefinition {
  return {
    id,
    name: id,
    module: 'B',
    requirements: [{ id: 'LC.030', section: '4.1', page: '21' }],
    doc: { purpose: 'x', prerequisites: [], steps: [{ expected: 'x' }] },
    versions: ['2.1'],
    applicability: () => ({ applies: true }),
    budgetMs: () => 1000,
    async run(ctx) {
      if (outcome === 'Pending') ctx.pending('later');
      await ctx.step(1, 'x', () => {
        check(outcome === 'Passed', 'broken');
        return 'ok';
      });
    },
  };
}

async function file(platform: string, outcomes: Record<string, Status>): Promise<ResultsFile> {
  const cases = Object.entries(outcomes).map(([id, s]) => def(id, s));
  const runs = await runSuite({ mode: 'evtivity', is: EVTIVITY_IS, cases, platform });
  return buildResults(
    {
      mode: 'evtivity',
      controller: {
        version: '1',
        commit: 'c',
        image: 'i',
        imageDigests: { [platform]: `d-${platform}` },
      },
      runner: { version: '1.0.0', contentHash: 'h' },
      schemasVersion: '1',
      runDate: new Date().toISOString(),
    },
    EVTIVITY_IS,
    cases,
    runs,
  );
}

describe('release merge and gate', () => {
  it('merges the platforms of one mode: runs joined, the worst status, both digests and the index', async () => {
    const amd = await file('linux/amd64', { TC_LC_B_01: 'Passed', TC_LC_B_02: 'Passed' });
    const arm = await file('linux/arm64', { TC_LC_B_01: 'Passed', TC_LC_B_02: 'Failed' });
    const merged = mergeResults([amd, arm], { indexDigest: 'sha256:idx', tag: 'v1' });
    expect(merged.results.find((r) => r.id === 'TC_LC_B_02')?.status).toBe('Failed');
    expect(merged.results.find((r) => r.id === 'TC_LC_B_01')?.runs).toHaveLength(2);
    expect(merged.controller.imageDigests).toEqual({
      'linux/amd64': 'd-linux/amd64',
      'linux/arm64': 'd-linux/arm64',
    });
    expect(merged.controller).toMatchObject({ indexDigest: 'sha256:idx', tag: 'v1' });
    expect(merged.summary.v1).toMatchObject({ Passed: 1, Failed: 1 });
  });

  it('a stable release needs zero Failed and zero Pending; a prerelease only no regression from Passed', async () => {
    const now = await file('p', {
      TC_LC_B_01: 'Pending',
      TC_LC_B_02: 'Failed',
      TC_LC_B_03: 'Passed',
    });
    expect(gateProblems([now], { stable: true })).toHaveLength(2);
    const before = await file('p', {
      TC_LC_B_01: 'Passed',
      TC_LC_B_02: 'Failed',
      TC_LC_B_03: 'Passed',
    });
    expect(gateProblems([now], { stable: false, previous: [before] })).toEqual([
      'evtivity p: TC_LC_B_01 regressed from Passed to Pending',
    ]);
    expect(gateProblems([now], { stable: false, previous: [] })).toEqual([]);
  });

  it('a listed requirement is Partly met when its cases pass, never Passed; a failing case fails it', async () => {
    const [id, modes, reason] = PARTLY_MET[0] ?? ['', [], ''];
    const mode = modes[0] ?? 'evtivity';
    expect(requirementResult(id, mode, ['Passed'])).toEqual({
      status: 'PartlyMet',
      partlyMet: reason,
    });
    for (const s of ['Failed', 'Pending', 'NotApplicable'] as const)
      expect(requirementResult(id, mode, ['NotApplicable', s])).toEqual({ status: s });
    expect(requirementResult('LC.010', mode, ['Passed'])).toEqual({ status: 'Passed' });
    const merged = mergeResults([
      await file('a', { TC_LC_A_01: 'Passed' }),
      await file('b', { TC_LC_A_01: 'Passed' }),
    ]);
    const statuses = merged.requirements.map((r) => r.status);
    const counts = merged.summary.requirements;
    expect(counts.Passed).toBe(statuses.filter((s) => s === 'Passed').length);
    expect(counts.PartlyMet).toBe(statuses.filter((s) => s === 'PartlyMet').length);
    expect(Object.values(counts).reduce((a, b) => a + b)).toBe(statuses.length);
    expect(gateProblems([merged], { stable: true })).toEqual([]);
  });
});
