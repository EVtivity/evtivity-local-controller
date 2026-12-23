// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab, OWN_ID } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { waitUntil } from '../../runner/wait.js';
import { always, ONE_VERSION, PW_A } from '../common.js';
import { check } from '../helpers.js';
import { storeLayout } from '../B/support.js';

/** The Functions value the admin page Offline form shows (Universal mode). */
async function adminFunctions(lab: Lab): Promise<string> {
  const page = await lab.admin.send('GET', '/offline');
  const m = /name="LocalController\.Functions"[^>]*value="([^"]*)"/.exec(page.body);
  check(m?.[1] !== undefined, 'the Offline page shows no Functions value');
  return m[1];
}

/** True when a Functions value combines Proxy with another function. */
function combined(value: string): boolean {
  const items = value.split(',').map((v) => v.trim());
  return items.includes('Proxy') && items.length > 1;
}

/**
 * EVtivity: a GetBaseReport(FullInventory) on the own connection, and the Actual value of
 * LocalController.Functions in its NotifyReport messages.
 */
async function reportedFunctions(lab: Lab, requestId: number): Promise<string> {
  const own = lab.own();
  const mark = own.mark();
  const reply = await own.call('GetBaseReport', { requestId, reportBase: 'FullInventory' });
  check(reply['status'] === 'Accepted', `GetBaseReport answered ${String(reply['status'])}`);
  const reports = (): Record<string, unknown>[] =>
    own
      .calls('NotifyReport', mark)
      .map((c) => c.payload)
      .filter((p) => p['requestId'] === requestId);
  await waitUntil(() => reports().some((p) => p['tbc'] !== true), 'the last NotifyReport', 30_000);
  for (const p of reports()) {
    for (const item of (p['reportData'] ?? []) as Record<string, unknown>[]) {
      const component = item['component'] as { name?: string };
      const variable = item['variable'] as { name?: string };
      if (component.name !== 'LocalController' || variable.name !== 'Functions') continue;
      const attrs = (item['variableAttribute'] ?? []) as { type?: string; value?: string }[];
      const actual = attrs.find((a) => a.type === undefined || a.type === 'Actual');
      return actual?.value ?? '(no value)';
    }
  }
  return '(not reported)';
}

export const TC_LC_I_03: CaseDefinition = {
  id: 'TC_LC_I_03',
  name: 'Proxy never combined',
  module: 'I',
  requirements: [
    { id: 'LC03.FR.030', section: '5.3.1', page: '29' },
    { id: 'LocalController.Functions', section: '7', page: '33' },
  ],
  doc: {
    purpose:
      'The value "Proxy" of LocalController.Functions is never used together with any other function (LC03.FR.030).',
    prerequisites: ['RS-EV or RS-UN with member S1.'],
    configuration:
      'EVtivity: SetVariables and GetBaseReport on the own connection. Universal: the admin page Offline form and Panel Layout page.',
    reusableStates: ['RS-EV', 'RS-UN'],
    steps: [
      {
        csms: 'EVtivity: SetVariablesRequest LocalController.Functions = "Proxy,AuthorizationCache". Universal: the same value posted on the admin page Offline form.',
        expected:
          'EVtivity: Rejected, value unchanged. Universal: refused with a field error, value unchanged.',
      },
      {
        csms: 'Functions "Proxy" (SetVariables or the admin page).',
        expected:
          'Accepted (EVtivity) or stored without a problem (Universal); the value reads Proxy.',
      },
      {
        csms: 'Universal: a panel layout with S1 is stored on the admin page while Functions is Proxy.',
        expected: 'Functions holds LocalLoadBalancing and no longer Proxy (never both).',
      },
      {
        csms: 'EVtivity: GetBaseReportRequest(FullInventory) after step 1 and after step 2 (the TC_LC_A_02 report).',
        expected:
          'The Actual value of LocalController.Functions in the NotifyReportRequests never combines Proxy with another function.',
      },
    ],
    notes: [
      'Step 3 is Universal only (EVtivity sets LocalLoadBalancing through SetVariables like any other value, covered by step 1 and 2). Step 4 is EVtivity only (Universal has no device model report, IS-02); in Universal step 4 reads the Offline page value after every step instead.',
      'Step 4 checks the reports this case requests itself. TC_LC_A_02 and TC_LC_A_03 own the other reports.',
      'Versions: one run, the function setting does not depend on the station version.',
    ],
  },
  versions: ONE_VERSION,
  applicability: always,
  // Start (up to 90 s), a few settings and two full reports.
  budgetMs: () => 150_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    const seen: string[] = [];
    const read = async (): Promise<string> => {
      const value =
        lab.mode === 'evtivity'
          ? ((await lab.getVariable('LocalController', 'Functions')).value ?? '')
          : await adminFunctions(lab);
      seen.push(value);
      return value;
    };
    const before = await read();
    await ctx.step(1, 'Proxy,AuthorizationCache refused, value unchanged', async () => {
      if (lab.mode === 'evtivity') {
        const [status] = await lab.setVariables([
          ['LocalController', 'Functions', undefined, 'Proxy,AuthorizationCache'],
        ]);
        check(status === 'Rejected', `SetVariables answered ${String(status)}`);
        const after = await read();
        check(after === before, `value changed from ${before} to ${after}`);
        return `Rejected; value stays ${after}`;
      }
      const problems = await lab.admin.post('/offline', {
        'LocalController.Functions': 'Proxy,AuthorizationCache',
      });
      check(
        problems.length > 0,
        'the admin page stored Proxy,AuthorizationCache without a problem',
      );
      const after = await read();
      check(after === before, `value changed from ${before} to ${after}`);
      return `refused (${problems.join('; ')}); value stays ${after}`;
    });
    let report1 = '';
    if (lab.mode === 'evtivity') report1 = await reportedFunctions(lab, 101);
    await ctx.step(2, 'Functions Proxy accepted', async () => {
      if (lab.mode === 'evtivity') {
        const [status] = await lab.setVariables([
          ['LocalController', 'Functions', undefined, 'Proxy'],
        ]);
        check(status === 'Accepted', `SetVariables answered ${String(status)}`);
      } else {
        const problems = await lab.admin.post('/offline', { 'LocalController.Functions': 'Proxy' });
        check(problems.length === 0, `admin page: ${problems.join('; ')}`);
      }
      const value = await read();
      check(value === 'Proxy', `value reads ${value}`);
      return 'Proxy stored';
    });
    if (lab.mode === 'universal') {
      await ctx.step(3, 'layout stored: LocalLoadBalancing in place of Proxy', async () => {
        const problems = await storeLayout(lab, ['S1']);
        check(problems.length === 0, `layout refused: ${problems.join('; ')}`);
        const value = await read();
        check(!combined(value), `Functions ${value} combines Proxy`);
        check(
          value
            .split(',')
            .map((x) => x.trim())
            .includes('LocalLoadBalancing'),
          `Functions ${value} lacks LocalLoadBalancing`,
        );
        return `Functions ${value}`;
      });
    }
    await ctx.step(4, 'Proxy never combined in any value read or reported', async () => {
      const reports = lab.mode === 'evtivity' ? [report1, await reportedFunctions(lab, 102)] : [];
      const all = [...seen, ...reports];
      const bad = all.filter(combined);
      check(bad.length === 0, `combined values ${bad.join(' | ')}`);
      return lab.mode === 'evtivity'
        ? `reports (${OWN_ID}) ${reports.join(', ')}; reads ${seen.join(', ')}`
        : `Offline page values ${seen.join(', ')}`;
    });
  },
};
