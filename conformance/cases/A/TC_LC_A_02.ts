// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ONE_VERSION, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import {
  actual,
  baseReport,
  checkNoStationComponents,
  checkSequence,
  FUNCTIONS,
  list,
  requireItem,
  type ReportItem,
} from './support.js';

/** Step 3: LocalController.Functions as LC.012 and section 7 define it. */
function checkFunctions(items: ReportItem[]): string {
  const f = requireItem(items, 'LocalController', 'Functions');
  const value = actual(f);
  check(value !== undefined, 'Functions has no Actual value');
  const ch = f.variableCharacteristics;
  check(ch?.dataType === 'MemberList', `Functions dataType ${String(ch?.dataType)}`);
  const values = list(ch.valuesList);
  check(values.length > 0, 'Functions valuesList empty');
  check(
    values.every((v) => FUNCTIONS.includes(v)),
    `Functions valuesList ${String(ch.valuesList)} not a subset of ${FUNCTIONS.join(',')}`,
  );
  check(
    list(value).every((v) => values.includes(v)),
    `Functions actual ${value} not a subset of the valuesList ${String(ch.valuesList)}`,
  );
  return `Functions Actual "${value}", MemberList, valuesList "${String(ch.valuesList)}"`;
}

export const TC_LC_A_02: CaseDefinition = {
  id: 'TC_LC_A_02',
  name: 'Device model report shows a Local Controller',
  module: 'A',
  requirements: [
    { id: 'LC.011', section: '4.1', page: '21' },
    { id: 'LC.012', section: '4.1', page: '21' },
    { id: 'Section 7', section: '7', page: '31' },
  ],
  doc: {
    purpose:
      'The report carries the LocalController component with Functions and no ChargingStation, EVSE or Connector component (context of LC.014, p. 21).',
    prerequisites: ['RS-EV.'],
    configuration: { evtivity: 'RS-EV, no station.' },
    reusableStates: ['RS-EV'],
    steps: [
      {
        csms: 'GetBaseReportRequest(requestId 1, reportBase FullInventory).',
        expected: 'GetBaseReportResponse(status Accepted).',
      },
      {
        lc: 'NotifyReportRequest frames until tbc is false.',
        expected:
          'requestId 1, seqNo from 0 without gaps; no reportData with component name ChargingStation, EVSE or Connector, and no component with an evse field.',
      },
      {
        expected:
          'Component LocalController with variable Functions: an Actual variableAttribute with a value, variableCharacteristics.dataType MemberList, valuesList non-empty and a subset of LocalLoadBalancing, AuthorizationCache, LocalAuthorizationList, Proxy, and the Actual value a subset of the valuesList.',
      },
      {
        csms: 'Steps 1 to 3 again with ConfigurationInventory (requestId 2) and SummaryInventory (requestId 3).',
        expected:
          'Accepted, gapless sequences, no ChargingStation, EVSE or Connector component in either. Functions appears in ConfigurationInventory as in step 3.',
      },
      {
        csms: 'GetReportRequest(requestId 4, componentVariable [{component {name ChargingStation}}]).',
        expected: 'GetReportResponse(status EmptyResultSet).',
      },
    ],
  },
  versions: ONE_VERSION,
  applicability: requiresItems(['IS-01', 'IS-02'], QUOTES.lc011Condition),
  // Start-up bound (90 s) plus four report exchanges of at most 30 s each.
  budgetMs: () => 240_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: {} });
    const own = lab.own();
    const full = await baseReport(own, 1, 'FullInventory');
    await ctx.step(1, 'GetBaseReportResponse Accepted', () => {
      check(full.status === 'Accepted', `status ${full.status}`);
      return 'Accepted';
    });
    await ctx.step(2, 'gapless NotifyReport sequence without station components', () => {
      const seq = checkSequence(full.frames, 1);
      checkNoStationComponents(full.items);
      return `${seq}, ${String(full.items.length)} items, no station components`;
    });
    await ctx.step(3, 'LocalController.Functions MemberList with a valid valuesList', () =>
      checkFunctions(full.items),
    );
    await ctx.step(4, 'ConfigurationInventory and SummaryInventory', async () => {
      const config = await baseReport(own, 2, 'ConfigurationInventory');
      check(config.status === 'Accepted', `ConfigurationInventory ${config.status}`);
      checkSequence(config.frames, 2);
      checkNoStationComponents(config.items);
      const functions = checkFunctions(config.items);
      const summary = await baseReport(own, 3, 'SummaryInventory');
      check(summary.status === 'Accepted', `SummaryInventory ${summary.status}`);
      checkSequence(summary.frames, 3);
      checkNoStationComponents(summary.items);
      return `ConfigurationInventory ${String(config.items.length)} items (${functions}); SummaryInventory ${String(summary.items.length)} items; no station components`;
    });
    await ctx.step(5, 'GetReport ChargingStation answered EmptyResultSet', async () => {
      const r = await own.call('GetReport', {
        requestId: 4,
        componentVariable: [{ component: { name: 'ChargingStation' } }],
      });
      check(r['status'] === 'EmptyResultSet', `status ${String(r['status'])}`);
      return 'EmptyResultSet';
    });
  },
};
