// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { QUOTES, reportingCase } from './reporting.js';

export const TC_LC_A_11 = reportingCase({
  id: 'TC_LC_A_11',
  name: 'Local Authorization List reporting',
  requirements: [
    { id: 'LC02.FR.100', section: '5.2.1', page: '28' },
    { id: 'LC02.FR.110', section: '5.2.1', page: '28' },
  ],
  purpose:
    'An LC with a local authorization list reports LocalAuthListCtrlr.Available true, and Enabled true with LocalAuthorizationList in Functions once it is enabled.',
  component: 'LocalAuthListCtrlr',
  fn: 'LocalAuthorizationList',
  items: ['IS-01', 'IS-05'],
  quote: QUOTES.lc02fr100,
  phases: [
    { variable: 'Available', inValues: false, inActual: false },
    { functions: 'LocalAuthorizationList', variable: 'Enabled', inValues: false, inActual: true },
    {
      functions: 'LocalLoadBalancing,LocalAuthorizationList',
      variable: 'Enabled',
      inValues: false,
      inActual: true,
    },
  ],
  steps: [
    {
      csms: 'GetBaseReportRequest(FullInventory).',
      expected: 'LocalAuthListCtrlr.Available true.',
    },
    {
      csms: 'Sets Functions LocalAuthorizationList. GetBaseReportRequest(FullInventory).',
      expected:
        'LocalAuthListCtrlr.Enabled true; the Functions actual value contains LocalAuthorizationList.',
    },
    {
      csms: 'Sets Functions LocalLoadBalancing,LocalAuthorizationList. GetBaseReportRequest(FullInventory).',
      expected: 'As step 2.',
    },
  ],
});
