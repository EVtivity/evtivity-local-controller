// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION } from '../common.js';
import { retryBudget, retryScenario } from './support.js';

export const TC_LC_F_02: CaseDefinition = {
  id: 'TC_LC_F_02',
  name: 'TransactionEvent retried after a CALLERROR',
  module: 'F',
  requirements: [{ id: 'LC.220', section: '4.3', page: '26' }],
  doc: {
    purpose:
      'A TransactionEventRequest from the offline queue that the CSMS answers with a CALLERROR is retried as OCPP E13 defines: after MessageAttemptInterval times the transmissions so far, at most MessageAttempts times, before the next message of the station (LC.220; E13.FR.02 to E13.FR.04).',
    prerequisites: ['RS-EV or RS-UN with member S1 (pwA) known to the CSMS.'],
    configuration: {
      evtivity: `SetVariables LocalController.Functions = ${OFFLINE_FUNCTION}; OCPPCommCtrlr.MessageAttempts[TransactionEvent] 3, MessageAttemptInterval[TransactionEvent] 2, MessageTimeout[Default] 3, WebSocketPingInterval 5.`,
      universal: `Admin page Offline form: Functions ${OFFLINE_FUNCTION}. Timers keep their defaults (MessageAttempts 3, MessageAttemptInterval 60 s, MessageTimeout 30 s): the waits below scale with them.`,
    },
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'Goes offline: refused. RS-OFF reached by a StatusNotificationRequest probe of S1.',
        station:
          'S1 sends TransactionEventRequest Started (seqNo 0) and Updated (seqNo 1) of one transaction.',
        expected: 'Each answered {}. Then the CSMS comes back and the LC reopens /S1.',
      },
      {
        csms: 'Answers the first forwarded Started with CALLERROR InternalError.',
        expected:
          'The same Started is resent 1 x interval after the CALLERROR (EVtivity 2 s, Universal 60 s), not before.',
      },
      {
        csms: 'Answers it with CALLERROR InternalError again.',
        expected: 'Resent 2 x interval after the second CALLERROR (EVtivity 4 s, Universal 120 s).',
      },
      {
        csms: 'Answers the third with CALLERROR InternalError.',
        expected:
          'The Started is given up (E13.FR.04), then the Updated is sent; the Updated never arrives before the third Started was resolved, and no fourth Started follows within MessageAttempts x interval + 2 s (EVtivity 8 s, Universal 182 s).',
      },
    ],
    validations: ['No frame on any connection breaks the strict schema of its version.'],
    notes: [
      'Waits are measured from the time the CSMS sent its CALLERROR: 1 x interval, then 2 x interval (E13.FR.03).',
      'Timing allowances: "not before" 150 ms (timer granularity); "not much later" 3 s + 10 percent of the wait.',
      'After the last attempt the LC takes the message out of the queue (E13.FR.04). It keeps a copy for the operator and sends it again only when the CSMS or the operator asks for it: a new request, not a retry.',
      'OCPP 1.6 (extension): the run stops Pending before step 1 (PENDING_16_OFFLINE).',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  budgetMs: ({ mode }) => retryBudget(mode, 'error'),
  run: (ctx) => retryScenario(ctx, 'error'),
};
