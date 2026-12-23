// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ONE_VERSION, requiresItems } from '../common.js';

export const TC_LC_G_03: CaseDefinition = {
  id: 'TC_LC_G_03',
  name: 'External constraints from an EMS',
  module: 'G',
  requirements: [{ id: 'LC01.FR.020 (first alternative)', section: '5.1.1', page: '27' }],
  doc: {
    purpose:
      'A ChargingStationExternalConstraints profile an EMS sets on the LC is allocated among the members.',
    prerequisites: ['An EMS input on the LC (IS-12).'],
    steps: [
      {
        expected:
          'Not applicable in both modes: the LC has no EMS input (IS-12). The three alternatives of LC01.FR.020 are joined by OR, so TC_LC_G_01 and TC_LC_G_02 cover the requirement.',
      },
    ],
  },
  versions: ONE_VERSION,
  applicability: requiresItems(['IS-12'], QUOTES.lc01fr020),
  budgetMs: () => 1000,
  run() {
    return Promise.resolve();
  },
};
