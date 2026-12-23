// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { SHARED_ITEMS } from './shared.js';
import type { ImplementationStatement } from './types.js';

/** The implementation statement of EVtivity mode. */
export const EVTIVITY_IS: ImplementationStatement = {
  mode: 'evtivity',
  items: [
    { id: 'IS-01', description: 'Own connection to the CSMS (LC.010)', supported: true },
    { id: 'IS-02', description: 'Device model reachable over OCPP', supported: true },
    { id: 'IS-05', description: 'Local Authorization List', supported: true },
    { id: 'IS-15', description: 'LCCertificate customization (section 3.4)', supported: true },
    {
      id: 'IS-20',
      description: 'CSMS ChargingStationMaxProfile taken as the zone budget (LC01.FR.020)',
      supported: true,
      value: 'id 1000000000, stack level 1 (the EVtivity CSMS load management profile)',
    },
    ...SHARED_ITEMS,
  ],
};
