// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition, RequirementRef } from '../../runner/types.js';
import { ONE_VERSION, requiresItems } from '../common.js';
import { check } from '../helpers.js';
import { budgetRequest, sendZone } from '../G/support.js';
import { actual, baseReport, itemOf, list, type ReportItem } from './support.js';

/** One Functions setting of a reporting case and what the report must show after it. */
interface Phase {
  /** Functions to set before the report; undefined: as configured (default Proxy). */
  functions?: string;
  /** The controller variable that must read true. */
  variable: 'Enabled' | 'Available';
  /** Whether the Functions actual value must contain the function. */
  inActual: boolean;
  /** Whether the Functions valuesList must contain the function. */
  inValues: boolean;
}

function value(items: ReportItem[], component: string, variable: string): string | undefined {
  return actual(itemOf(items, component, variable));
}

/**
 * The reporting cases A_09 to A_11 (LC01.FR.010, LC02.FR.010/020, LC02.FR.100/110): set Functions,
 * read a FullInventory report, check the controller component and the Functions variable.
 */
export function reportingCase(o: {
  id: string;
  name: string;
  requirements: RequirementRef[];
  component: string;
  fn: string;
  phases: Phase[];
  purpose: string;
  items: string[];
  quote: string;
  steps: { csms: string; expected: string }[];
  notes?: string[];
  /** RS-LB before a phase with LocalLoadBalancing (zone configuration and budget). */
  loadBalancing?: boolean;
}): CaseDefinition {
  return {
    id: o.id,
    name: o.name,
    module: 'A',
    requirements: o.requirements,
    doc: {
      purpose: o.purpose,
      prerequisites: ['RS-EV.'],
      configuration: {
        evtivity: 'RS-EV; Functions set on the own connection (SetVariables) before each report.',
      },
      reusableStates: o.loadBalancing === true ? ['RS-EV', 'RS-LB'] : ['RS-EV'],
      steps: o.steps,
      ...(o.notes === undefined ? {} : { notes: o.notes }),
    },
    versions: ONE_VERSION,
    applicability: requiresItems(o.items, o.quote),
    // Start bound (90 s) plus one report (at most 30 s) per phase.
    budgetMs: () => 90_000 + o.phases.length * 40_000,
    async run(ctx) {
      const lab = await Lab.create(ctx, { stations: { S1: 'station-password-A1' } });
      const own = lab.own();
      let requestId = 1;
      for (const [i, p] of o.phases.entries()) {
        const n = i + 1;
        await ctx.step(n, o.steps[i]?.expected ?? '', async () => {
          if (p.functions !== undefined) {
            await lab.setVariablesOk([['LocalController', 'Functions', undefined, p.functions]]);
            if (o.loadBalancing === true && p.functions.includes('LocalLoadBalancing')) {
              await sendZone(lab, ['S1'], 22);
              const r = await own.call('SetChargingProfile', budgetRequest([[0, 22000]], 'W'));
              check(r['status'] === 'Accepted', `budget SetChargingProfile ${String(r['status'])}`);
            }
          }
          const report = await baseReport(own, requestId++, 'FullInventory');
          check(report.status === 'Accepted', `GetBaseReport ${report.status}`);
          const v = value(report.items, o.component, p.variable);
          check(v === 'true', `${o.component}.${p.variable} reported ${String(v)}`);
          const f = itemOf(report.items, 'LocalController', 'Functions');
          const fActual = list(actual(f));
          const fValues = list(f?.variableCharacteristics?.valuesList);
          if (p.inValues)
            check(
              fValues.includes(o.fn),
              `Functions valuesList ${fValues.join(',')} lacks ${o.fn}`,
            );
          if (p.inActual)
            check(fActual.includes(o.fn), `Functions actual ${fActual.join(',')} lacks ${o.fn}`);
          return `${o.component}.${p.variable} true; Functions actual "${fActual.join(',')}", valuesList "${fValues.join(',')}"`;
        });
      }
    },
  };
}

export { QUOTES };
