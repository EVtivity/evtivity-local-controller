// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { UpgradeDecision } from '../../actors/csms.js';
import { Lab } from '../../lab.js';
import type { CaseDefinition } from '../../runner/types.js';
import { holdWindow } from '../../runner/wait.js';
import { ALL_VERSIONS, always, OFFLINE_FUNCTION, PENDING_16_OFFLINE, PW_A } from '../common.js';
import { check, refusal } from '../helpers.js';
import { attempt, Pacer } from '../C/support.js';

/** One run per CSMS answer, each with its own station id (refused password checks are per id). */
const RUNS: { id: string; answer: string; decision: UpgradeDecision; openAdmission?: true }[] = [
  { id: 'S1', answer: 'HTTP 401', decision: { status: 401 } },
  { id: 'S2', answer: 'HTTP 403', decision: { status: 403 } },
  { id: 'S3', answer: 'HTTP 404', decision: { status: 404 } },
  { id: 'S4', answer: 'a TCP close before the HTTP answer', decision: { close: true } },
  { id: 'S5', answer: 'HTTP 401', decision: { status: 401 }, openAdmission: true },
  { id: 'S6', answer: 'HTTP 403', decision: { status: 403 }, openAdmission: true },
];

export const TC_LC_B_03: CaseDefinition = {
  id: 'TC_LC_B_03',
  name: 'Online admission refused',
  module: 'B',
  requirements: [
    { id: 'LC.051', section: '4.1', page: '22' },
    { id: 'LC.055', section: '4.1', page: '22' },
  ],
  doc: {
    purpose:
      'When the CSMS does not authenticate the station, the LC closes the station websocket (LC.051) and caches nothing (LC.055).',
    prerequisites: [
      'RS-EV or RS-UN with members S1 to S6, each known to the CSMS with password pwA.',
    ],
    configuration: `Functions ${OFFLINE_FUNCTION}, AcceptConnectionWithoutAuthentication false (true in steps 5 and 6). EVtivity: SetVariables on the own connection. Universal: the admin page Offline form.`,
    reusableStates: ['RS-EV', 'RS-UN', 'RS-OFF(refused)'],
    steps: [
      ...RUNS.map((r) => ({
        station: `${r.id} connects with pwA${r.openAdmission === true ? ', with AcceptConnectionWithoutAuthentication true' : ''}.`,
        csms: `Refuses /${r.id} with ${r.answer}.`,
        expected: `${r.id}'s upgrade fails (no 101), or the LC closes it before any OCPP frame is answered.`,
      })),
      {
        csms: 'Goes offline (RS-OFF refused). AcceptConnectionWithoutAuthentication is false.',
        station: 'S1 to S6 connect with pwA, one after the other.',
        expected: 'Each is refused (no 101): nothing was cached.',
      },
    ],
    notes: [
      'Each run uses its own member id (S1 to S6) so the refused password check limit (3 per station id and address) cannot turn a later refusal into a 429 lockout. The runs share one bench and are paced under 10 upgrades a minute.',
      'Step 4 is not a refused login: a CSMS that closes the connection without an answer is not available (LC.060). The station is refused because AcceptConnectionWithoutAuthentication is false.',
      'Steps 5 and 6: AcceptConnectionWithoutAuthentication applies only while the CSMS is not available (LC.061), so a login the CSMS refuses stays refused.',
      'Step 7 checks all runs together after the CSMS went offline once.',
      'An accepted upgrade passes step 1 only when the LC closes it before answering an OCPP frame: the station then sends a BootNotificationRequest and the run waits 5 s for an answer or a close.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s), six refusals, the offline switch and six refused connects,
  // paced (one wait of up to 61 s).
  budgetMs: () => 260_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, {
      stations: Object.fromEntries(RUNS.map((r) => [r.id, PW_A])),
    });
    await lab.configure({ functions: OFFLINE_FUNCTION, acceptWithoutAuth: false });
    lab.csms.policy = (u) => {
      const run = RUNS.find((r) => r.id === u.identity);
      return run === undefined ? lab.csms.defaultDecision(u) : run.decision;
    };
    const pacer = new Pacer();
    for (const [i, run] of RUNS.entries()) {
      if (run.openAdmission === true) await lab.configure({ acceptWithoutAuth: true });
      const mark = lab.csms.upgrades.length;
      await ctx.step(i + 1, `${run.id} refused after the CSMS answered ${run.answer}`, async () => {
        const r = await attempt(lab, pacer, run.id);
        const up = lab.csms.upgradesOf(run.id, mark)[0];
        check(up !== undefined, `no upgrade for /${run.id} reached the CSMS`);
        if (!r.ok) return `CSMS ${String(up.answer)}; ${run.id} refused (${refusal(r)})`;
        const id = r.station.boot();
        let answered = false;
        await holdWindow(
          5000,
          () => {
            answered = r.station.replyTo(id) !== undefined;
            return answered ? `the LC answered a frame of ${run.id}` : null;
          },
          () => r.station.closed,
        );
        check(r.station.closed, `${run.id} kept a session after the CSMS refused it`);
        return `CSMS ${String(up.answer)}; ${run.id} closed before any answer`;
      });
    }
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await lab.configure({ acceptWithoutAuth: false });
    await lab.goOffline('refused');
    await ctx.step(RUNS.length + 1, 'offline: S1 to S6 refused (nothing cached)', async () => {
      const out: string[] = [];
      for (const run of RUNS) {
        const r = await attempt(lab, pacer, run.id);
        check(!r.ok, `${run.id} was accepted offline`);
        out.push(`${run.id} ${refusal(r)}`);
      }
      return out.join(', ');
    });
  },
};
