// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { QUOTES, reportingCase } from './reporting.js';

export const TC_LC_A_10 = reportingCase({
  id: 'TC_LC_A_10',
  name: 'Authorization Cache reporting',
  requirements: [
    { id: 'LC02.FR.010', section: '5.2.1', page: '28' },
    { id: 'LC02.FR.020', section: '5.2.1', page: '28' },
  ],
  purpose:
    'An LC with an authorization cache reports AuthCacheCtrlr.Available true, and Enabled true with AuthorizationCache in Functions once it is enabled.',
  component: 'AuthCacheCtrlr',
  fn: 'AuthorizationCache',
  items: ['IS-01'],
  quote: QUOTES.lc02fr010,
  phases: [
    { variable: 'Available', inValues: false, inActual: false },
    { functions: 'AuthorizationCache', variable: 'Enabled', inValues: false, inActual: true },
    {
      functions: 'LocalLoadBalancing,AuthorizationCache',
      variable: 'Enabled',
      inValues: false,
      inActual: true,
    },
  ],
  steps: [
    { csms: 'GetBaseReportRequest(FullInventory).', expected: 'AuthCacheCtrlr.Available true.' },
    {
      csms: 'Sets Functions AuthorizationCache. GetBaseReportRequest(FullInventory).',
      expected:
        'AuthCacheCtrlr.Enabled true; the Functions actual value contains AuthorizationCache.',
    },
    {
      csms: 'Sets Functions LocalLoadBalancing,AuthorizationCache. GetBaseReportRequest(FullInventory).',
      expected: 'As step 2.',
    },
  ],
});
