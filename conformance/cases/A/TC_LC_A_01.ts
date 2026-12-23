// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab, OWN_ID } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { holdWindow } from '../../runner/wait.js';
import { ONE_VERSION, requiresItems } from '../common.js';
import { basic, check } from '../helpers.js';

/** The own credentials of the RS-EV bootstrap file (lab.ts `security.password`). */
export const OWN_PASSWORD = 'lc-own-credentials-1';

/** Window after the own boot was Accepted in which no second BootNotificationRequest may come. */
const NO_REBOOT_WINDOW_MS = 10_000;

export const TC_LC_A_01: CaseDefinition = {
  id: 'TC_LC_A_01',
  name: 'Own connection with its own identity',
  module: 'A',
  requirements: [
    { id: 'LC.010', section: '4.1', page: '20' },
    { id: 'Section 2', section: '2', page: '2 to 3' },
  ],
  doc: {
    purpose:
      'The LC opens a websocket to the CSMS with its own identity, which the CSMS can use to configure it.',
    prerequisites: ['Container started, CSMS online, no station connected.'],
    configuration: { evtivity: 'Bootstrap of RS-EV (identity LC01, profile 2 own credentials).' },
    reusableStates: ['RS-EV'],
    steps: [
      {
        lc: 'Opens a websocket to the CSMS.',
        expected:
          'Path /ocpp/LC01 (the bootstrap identity LC01 appended to the bootstrap csmsUrl, no station identity), subprotocol ocpp2.1 offered and selected, Authorization: Basic LC01:<bootstrap own password>.',
      },
      {
        lc: 'Sends BootNotificationRequest.',
        expected:
          'A valid OCPP 2.1 BootNotificationRequest with chargingStation.model and chargingStation.vendorName present.',
      },
      {
        csms: 'Answers BootNotificationResponse(status Accepted, interval 300), then sends GetVariablesRequest(LocalController.Functions) on the same connection.',
        expected:
          'No second BootNotificationRequest in the 10 s window after the Accepted answer (the interval is 300 s, and after Accepted no new boot is due), and a GetVariablesResponse with attributeStatus Accepted for Functions (the CSMS can configure the LC).',
      },
    ],
    notes: [
      'Window arithmetic, step 3: the Accepted answer is the start, the window is 10 s, far below the 300 s interval, so any BootNotificationRequest in it breaks B01.',
    ],
  },
  versions: ONE_VERSION,
  applicability: requiresItems(['IS-01'], QUOTES.lc010),
  // Start-up bound (90 s) plus the 10 s window plus the exchanges.
  budgetMs: () => 150_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: {} });
    await ctx.step(1, `own websocket /ocpp/${OWN_ID}, ocpp2.1, own Basic credentials`, () => {
      const u = lab.csms.upgradesOf(OWN_ID)[0];
      check(u !== undefined, 'no own upgrade');
      check(u.path === `/ocpp/${OWN_ID}`, `path ${u.path}`);
      check(u.offered.includes('ocpp2.1'), `offered ${u.offered.join(', ')}`);
      check(u.answer === '101 ocpp2.1', `CSMS answer ${String(u.answer)}`);
      check(
        u.authorization === basic(OWN_ID, OWN_PASSWORD),
        `Authorization ${String(u.authorization)}`,
      );
      return `upgrade ${u.path}, offered ${u.offered.join(',')}, ${u.answer}, own Basic header`;
    });
    const own = lab.own();
    await ctx.step(2, 'BootNotificationRequest with chargingStation.model and vendorName', () => {
      const boot = own.calls('BootNotification')[0];
      check(boot !== undefined, 'no BootNotificationRequest');
      const cs = boot.payload['chargingStation'] as Record<string, unknown> | undefined;
      check(typeof cs?.['model'] === 'string' && cs['model'] !== '', 'model missing');
      check(typeof cs['vendorName'] === 'string' && cs['vendorName'] !== '', 'vendorName missing');
      return `model "${cs['model']}", vendorName "${cs['vendorName']}"`;
    });
    await ctx.step(3, 'no second boot after Accepted; GetVariables answered', async () => {
      const boots = (): number =>
        lab.csms.connectionsOf(OWN_ID).reduce((n, c) => n + c.calls('BootNotification').length, 0);
      await holdWindow(NO_REBOOT_WINDOW_MS, () =>
        boots() > 1 ? 'a second BootNotificationRequest after Accepted' : null,
      );
      const r = await lab.getVariable('LocalController', 'Functions');
      check(r.status === 'Accepted', `GetVariables Functions ${r.status}`);
      return `one boot in the 10 s window; Functions Accepted (${String(r.value)})`;
    });
  },
};
