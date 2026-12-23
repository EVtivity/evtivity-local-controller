// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { EVTIVITY_IS } from '../is/evtivity.js';
import { UNIVERSAL_IS } from '../is/universal.js';
import { requiresItems } from '../cases/common.js';
import { runVariant } from '../runner/executor.js';
import { buildResults, resultsSchema, worst } from '../runner/results.js';
import { runLine, runSuite, variantsOf } from '../runner/runner.js';
import { check, type CaseContext, type CaseDefinition, type RunVariant } from '../runner/types.js';

const V: RunVariant = { mode: 'evtivity', version: '2.1', profile: 2 };

function fake(
  run: (ctx: CaseContext) => Promise<void>,
  extra: Partial<CaseDefinition> = {},
): CaseDefinition {
  return {
    id: 'TC_LC_Z_01',
    name: 'fake',
    module: 'B',
    requirements: [{ id: 'LC.030', section: '4.1', page: '21' }],
    doc: { purpose: 'x', prerequisites: [], steps: [{ expected: 'x' }] },
    versions: ['2.1', '1.6'],
    applicability: () => ({ applies: true }),
    budgetMs: () => 2000,
    run,
    ...extra,
  };
}

describe('executor statuses', () => {
  it('passes when every step checked a real condition', async () => {
    const r = await runVariant(
      fake(async (ctx) => {
        await ctx.step(1, 'one', () => 'ok');
      }),
      V,
      EVTIVITY_IS,
      'linux/test',
    );
    expect(r.status).toBe('Passed');
    expect(r.steps).toEqual([{ n: 1, expected: 'one', actual: 'ok', status: 'Passed' }]);
  });

  it('fails a run with no step, a failed step, a schema violation or an internal error', async () => {
    expect(
      (
        await runVariant(
          fake(() => Promise.resolve()),
          V,
          EVTIVITY_IS,
          'x',
        )
      ).status,
    ).toBe('Failed');
    const failed = await runVariant(
      fake(async (ctx) => {
        await ctx.step(1, 'one', () => {
          check(false, 'nope');
          return '';
        });
      }),
      V,
      EVTIVITY_IS,
      'x',
    );
    expect(failed.status).toBe('Failed');
    expect(failed.steps[0]?.actual).toBe('nope');
    const schema = await runVariant(
      fake(async (ctx) => {
        ctx.violations.push({ connection: 'c', direction: 'fromLc', frame: '[]', problem: 'bad' });
        await ctx.step(1, 'one', () => 'ok');
      }),
      V,
      EVTIVITY_IS,
      'x',
    );
    expect(schema.status).toBe('Failed');
    const internal = await runVariant(
      fake(() => Promise.reject(new Error('boom'))),
      V,
      EVTIVITY_IS,
      'x',
    );
    expect(internal).toMatchObject({ status: 'Failed', message: 'boom' });
  });

  it('ends Pending with the reason and runs every cleanup in reverse order', async () => {
    const order: number[] = [];
    const r = await runVariant(
      fake(async (ctx) => {
        ctx.defer(() => {
          order.push(1);
        });
        ctx.defer(() => {
          order.push(2);
        });
        await ctx.step(1, 'one', () => 'ok');
        ctx.pending('cannot run black-box');
      }),
      V,
      EVTIVITY_IS,
      'x',
    );
    expect(r).toMatchObject({ status: 'Pending', message: 'cannot run black-box' });
    expect(order).toEqual([2, 1]);
  });

  it('fails a run past its budget by more than 50 percent', async () => {
    const r = await runVariant(
      fake(
        (ctx) =>
          new Promise((resolve) => {
            ctx.signal.addEventListener('abort', () => {
              resolve();
            });
          }),
        {
          budgetMs: () => 20,
        },
      ),
      V,
      EVTIVITY_IS,
      'x',
    );
    expect(r.status).toBe('Failed');
    expect(r.message).toMatch(/budget/);
  });

  it('is Not applicable through an unsupported IS item, with its reason and quote, without running', async () => {
    let ran = false;
    const r = await runVariant(
      fake(
        () => {
          ran = true;
          return Promise.resolve();
        },
        { applicability: requiresItems(['IS-01'], 'the quote') },
      ),
      { ...V, mode: 'universal' },
      UNIVERSAL_IS,
      'x',
    );
    expect(ran).toBe(false);
    expect(r.status).toBe('NotApplicable');
    expect(r.notApplicable).toMatchObject({ item: 'IS-01', quote: 'the quote' });
  });

  it('marks 1.6 runs and extension cases as extension results', async () => {
    const def = fake(async (ctx) => {
      await ctx.step(1, 'one', () => 'ok');
    });
    expect((await runVariant(def, { ...V, version: '1.6' }, EVTIVITY_IS, 'x')).extension).toBe(
      true,
    );
    expect((await runVariant(def, V, EVTIVITY_IS, 'x')).extension).toBe(false);
  });
});

describe('runner and results', () => {
  it('runs every version and profile variant and prints the OCTT-style line with the mode', async () => {
    const def = fake(
      async (ctx) => {
        await ctx.step(1, 'one', () => 'ok');
      },
      { profiles: [2, 3] },
    );
    expect(variantsOf(def, 'evtivity')).toHaveLength(4);
    expect(variantsOf(def, 'evtivity', { noExtension: true })).toHaveLength(2);
    const runs = await runSuite({
      mode: 'evtivity',
      is: EVTIVITY_IS,
      cases: [def],
      platform: 'p',
      concurrency: 2,
    });
    const list = runs.get(def.id) ?? [];
    expect(list).toHaveLength(4);
    expect(runLine(def, list[0] ?? (undefined as never))).toMatch(/^\[PASS\] TC_LC_Z_01 evtivity /);
  });

  it('publishes the worst run, Failed over Pending over Passed', () => {
    expect(worst(['Passed', 'Pending'])).toBe('Pending');
    expect(worst(['Pending', 'Failed', 'Passed'])).toBe('Failed');
    expect(worst([])).toBe('NotApplicable');
  });

  it('builds a results file that matches its schema, with v1.0 and extension counts apart', async () => {
    const def = fake(async (ctx) => {
      await ctx.step(1, 'one', () => 'ok');
    });
    const runs = await runSuite({ mode: 'evtivity', is: EVTIVITY_IS, cases: [def], platform: 'p' });
    const file = buildResults(
      {
        mode: 'evtivity',
        controller: {
          version: '0.0.0',
          commit: 'abc',
          image: 'img',
          imageDigests: { p: 'sha256:1' },
        },
        runner: { version: '1.0.0', contentHash: 'h' },
        schemasVersion: '0.1.55',
        runDate: new Date().toISOString(),
      },
      EVTIVITY_IS,
      [def],
      runs,
    );
    expect(resultsSchema.safeParse(file).success).toBe(true);
    expect(file.summary.v1.Passed).toBe(1);
    expect(file.summary.extension.Passed).toBe(1);
    expect(file.results[0]?.status).toBe('Passed');
    expect(file.requirements.find((r) => r.id === 'LC.083')?.status).toBe('NotApplicable');
  });
});
