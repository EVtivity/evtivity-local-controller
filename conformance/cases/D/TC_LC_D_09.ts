// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { holdWindow, waitUntil } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { expectForwarded, expectReplyForwarded } from '../helpers.js';
import { Pacer } from '../C/support.js';
import { bootOnBehalf } from './on-behalf.js';
import { gotId } from './support.js';

export const TC_LC_D_09: CaseDefinition = {
  id: 'TC_LC_D_09',
  name: 'Trigger rejected, the LC boots on behalf of the station',
  module: 'D',
  requirements: [
    { id: 'LC.097', section: '4.1', page: '24' },
    { id: 'OCPP 2.1 F06.FR.17', section: 'Part 2 F06', page: 'F06' },
  ],
  doc: {
    purpose:
      'When the station rejects the BootNotification trigger after the CSMS returned (it cannot boot again, F06.FR.17), the LC sends a BootNotificationRequest on behalf of the station with the station data the station sent (LC.097), keeps the answer to its own call (LC.040), and relays the station afterwards.',
    prerequisites: [
      'RS-EV or RS-UN with member S1 known to the CSMS with password pwA; profile 3 runs set up the station client CA and the LC client certificate.',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, LocalBootNotificationResponse Accepted, AcceptConnectionWithoutAuthentication false. EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-CACHED', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'RS-CACHED, then offline (RS-OFF refused).',
        station:
          'Connects with its credentials and sends BootNotificationRequest (recorded); TC_LC_D_01 steps 1 and 2.',
        expected: '101 and BootNotificationResponse(Accepted).',
      },
      {
        csms: 'Comes online and accepts /S1.',
        station: 'Answers the trigger Rejected (its last boot answer was Accepted, F06.FR.17).',
        expected:
          'The LC opens /S1 with the credentials S1 presented and sends TriggerMessageRequest(requestedMessage BootNotification) to S1.',
      },
      {
        expected:
          "The LC sends BootNotificationRequest on /S1 with S1's station data from step 1, each present field equal and none added (2.x chargingStation: model, vendorName, serialNumber, firmwareVersion, modem; 1.6: chargePointVendor, chargePointModel, chargePointSerialNumber, chargeBoxSerialNumber, firmwareVersion, iccid, imsi, meterType, meterSerialNumber). The reason value is recorded.",
      },
      {
        csms: 'Answers BootNotificationResponse(Accepted).',
        station: 'Sends HeartbeatRequest.',
        expected:
          'For 3 s after the answer S1 receives no BootNotificationResponse to the LC call and no ResetRequest; the HeartbeatRequest is forwarded unchanged and its answer reaches S1.',
      },
    ],
    notes: [
      'Step 4 window: the LC sends its Reset (LC.099) right after a non-Accepted answer, with no wait, so 3 s after an Accepted answer shows none follows.',
      'OCPP 1.6 (extension): RS-CACHED runs, then the run stops Pending before the first offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  profiles: [2, 3],
  applicability: always,
  // Start (90 s) + RS-CACHED (30 s) + offline admission and boot (25 s) + reopen (2 x 25 s +
  // 4 s + 45 s) + trigger and boot (60 s) + 3 s window and heartbeat (20 s) = 325 s.
  budgetMs: () => 325_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, {
      stations: { S1: PW_A },
      ...(ctx.profile === 3 ? { profile3: true } : {}),
    });
    await lab.configure({
      functions: OFFLINE_FUNCTION,
      localBoot: 'Accepted',
      acceptWithoutAuth: false,
    });
    const pacer = new Pacer();
    await pacer.before();
    await lab.cached('S1');
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    const { station: s1, csms, boot } = await bootOnBehalf(lab, pacer, true);
    await ctx.step(
      4,
      'answer kept by the LC, no Reset, the next HeartbeatRequest forwarded',
      async () => {
        await waitUntil(
          () =>
            csms.frames.some(
              (f) => f.dir === 'out' && f.message?.[0] === 3 && f.message[1] === boot.id,
            ),
          'the CSMS answer to the LC boot',
          10_000,
        );
        await holdWindow(3000, () => {
          if (gotId(s1, boot.id)) return 'S1 received the answer to the LC call';
          if (s1.calls('Reset').length > 0) return 'S1 received a ResetRequest';
          return null;
        });
        const { id } = await expectForwarded(s1, csms, 'Heartbeat', {});
        await expectReplyForwarded(csms, s1, id);
        return 'no answer to the LC call and no Reset at S1 within 3 s; HeartbeatRequest and its answer forwarded';
      },
    );
  },
};
