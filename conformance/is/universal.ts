// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { SHARED_ITEMS } from './shared.js';
import type { ImplementationStatement } from './types.js';

/** The implementation statement of Universal mode. */
export const UNIVERSAL_IS: ImplementationStatement = {
  mode: 'universal',
  items: [
    {
      id: 'IS-01',
      description: 'Own connection to the CSMS (LC.010)',
      supported: false,
      reason:
        'Configuration through the admin page, the separate channel the note allows (section 2, p. 3). Universal mode has no own connection.',
    },
    {
      id: 'IS-02',
      description: 'Device model reachable over OCPP',
      supported: false,
      reason: 'No own connection; the same settings are on the admin page.',
    },
    {
      id: 'IS-05',
      description: 'Local Authorization List',
      supported: false,
      reason: 'No SendLocalList can reach the controller without an own connection.',
    },
    {
      id: 'IS-15',
      description: 'LCCertificate customization (section 3.4)',
      supported: false,
      reason:
        'No own connection: the station-facing certificate comes from the bootstrap file or the admin page, never from a SignCertificateRequest.',
    },
    {
      id: 'IS-20',
      description: 'CSMS ChargingStationMaxProfile taken as the zone budget (LC01.FR.020)',
      supported: false,
      reason: 'No own connection: the budget is the panel layout capacity on the admin page.',
    },
    ...SHARED_ITEMS,
  ],
};
