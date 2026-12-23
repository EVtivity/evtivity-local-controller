// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { QUOTES, reportingCase } from './reporting.js';

export const TC_LC_A_09 = reportingCase({
  id: 'TC_LC_A_09',
  name: 'Smart charging reporting',
  requirements: [{ id: 'LC01.FR.010', section: '5.1.1', page: '27' }],
  purpose:
    'A load balancing LC reports SmartChargingCtrlr.Enabled true and LocalLoadBalancing in Functions.',
  component: 'SmartChargingCtrlr',
  fn: 'LocalLoadBalancing',
  items: ['IS-01'],
  quote: QUOTES.lc01fr010,
  loadBalancing: true,
  phases: [
    { variable: 'Enabled', inValues: true, inActual: false },
    { functions: 'LocalLoadBalancing', variable: 'Enabled', inValues: true, inActual: true },
  ],
  steps: [
    {
      csms: 'With Functions Proxy (the default), GetBaseReportRequest(FullInventory).',
      expected:
        'SmartChargingCtrlr.Enabled reported true; the Functions valuesList contains LocalLoadBalancing.',
    },
    {
      csms: 'Sets Functions LocalLoadBalancing (RS-LB: SetVariables, the ZoneConfig DataTransfer with S1 and a 22 kW root, the 22000 W budget ChargingStationMaxProfile on EVSE 0). GetBaseReportRequest(FullInventory) again.',
      expected:
        'SmartChargingCtrlr.Enabled true; the Functions actual value contains LocalLoadBalancing.',
    },
  ],
  notes: [
    'Interpretation item: step 1 reads "supports" as "the build supports it", so Enabled is true and the function is offered while it is not active.',
  ],
});
