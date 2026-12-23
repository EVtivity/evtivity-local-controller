// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { IsItem } from './types.js';

/**
 * Items both modes declare the same way. "As implemented" items are filled
 * from the controller's behavior and checked by the cases that read them.
 */
export const SHARED_ITEMS: readonly IsItem[] = [
  {
    id: 'IS-03',
    description: 'Local load balancing',
    supported: true,
  },
  {
    id: 'IS-04',
    description: 'Authorization Cache',
    supported: true,
  },
  {
    id: 'IS-06',
    description: 'Security profile 1 for stations (OcppLcPort)',
    supported: false,
    reason:
      'The station port is TLS only (bootstrap file `stationListen`, no ws:// switch); OcppLcPort is not a variable of the controller.',
  },
  {
    id: 'IS-07',
    description: 'Member security profiles 2 and 3',
    supported: true,
  },
  {
    id: 'IS-08',
    description: 'Member OCPP versions 2.1, 2.0.1, 1.6',
    supported: true,
  },
  {
    id: 'IS-09',
    description: 'Closes member sockets offline without load balancing (LC.100)',
    supported: false,
    reason:
      'The MAY of LC.100 is not taken. The controller supports load balancing, so it keeps the member sockets open with every function (LC.110). Only when the disk is full does it close one station whose TransactionEvent it cannot store, so the station keeps the event itself.',
  },
  {
    id: 'IS-10',
    description: 'Drops droppable TransactionEvents at the store quota (LC.140)',
    supported: true,
    value: 'thinned from the middle of each transaction (OCPP 2.1 E12.FR.05)',
    reason:
      'At the store quota (EVtivityLocalController.StoreQuotaMB) the controller drops stored Updated events without a limit trigger reason, never the first one of a transaction, and stores every new event. Stations stay connected.',
  },
  {
    id: 'IS-11',
    description: 'Safe minimum TxDefaultProfile (LC01.FR.040)',
    supported: true,
    value: '0 W on EVSE 0',
  },
  {
    id: 'IS-12',
    description: 'EMS ChargingStationExternalConstraints input (LC01.FR.020)',
    supported: false,
    reason: 'The controller has no EMS input; no ChargingStationExternalConstraints profile.',
  },
  {
    id: 'IS-13',
    description: 'MonitoringCtrlr.OfflineQueuingSeverity',
    supported: false,
    reason:
      'As implemented: the variable does not exist, so every NotifyEvent is answered and queued offline (LC.122, "if the variable does not exist").',
  },
  {
    id: 'IS-14',
    description: 'Request actions answered locally offline (LC.124)',
    supported: true,
    value: ['BootNotification', 'Heartbeat', 'Authorize'],
    reason:
      'Beside StatusNotification, TransactionEvent and NotifyEvent (LC.120 to LC.122): BootNotification (LC.063, LC.090 to LC.092), Heartbeat (the controller clock), Authorize (from the Authorization Cache or the Local Authorization List, or the unknown-token option: while one of them is active, a token it does not hold is answered Unknown; with none active, Authorize is not answered, LC.125).',
  },
  {
    id: 'IS-16',
    description: 'Answers a cached or listed Accepted token locally while online',
    supported: false,
    reason: 'As implemented: online, every AuthorizeRequest is forwarded to the CSMS.',
  },
  {
    id: 'IS-17',
    description: 'Limit reaction allowance for load balancing checks',
    supported: true,
    value: 3,
    reason:
      'Zone cycles after a budget or session change before the sum of member limits must be within the new budget (a lowered limit counts three cycles before it starts, the architecture notes).',
  },
  {
    id: 'IS-18',
    description: 'Delay before a guarded forward that could lift the LC limit',
    supported: true,
    value: 'up to MessageTimeout less a margin',
    reason:
      'A call that could lift the controller limit goes out once the zone counts that member at its rating, at the latest by the CSMS deadline (the architecture notes, Member command guard).',
  },
  {
    id: 'IS-19',
    description: 'Host security: secure boot and hardware-backed key storage (LC.018)',
    supported: false,
    reason:
      'Secure boot and a TPM are host properties. The controller encrypts its store and needs encrypted key files; it does not use a TPM or check secure boot (the architecture notes, Deviations).',
  },
];
