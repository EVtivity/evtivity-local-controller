// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab, OWN_ID } from '../../lab.js';
import { QUOTES } from '../../requirements/quotes.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, PENDING_16_OFFLINE, PW_A, requiresItems } from '../common.js';
import { check, expectForwarded, expectReplyForwarded } from '../helpers.js';
import {
  expectLocal,
  expectUnknownToken,
  localListVersion,
  NO_ANSWER_MS,
  sendLocalList,
  TOKEN,
} from './support.js';

/** Bound for the own connection after the CSMS returns: the backoff of a short outage. */
const RETURN_MS = 120_000;

export const TC_LC_H_06: CaseDefinition = {
  id: 'TC_LC_H_06',
  name: 'SendLocalList and GetLocalListVersion',
  module: 'H',
  requirements: [
    { id: 'LC02.FR.130', section: '5.2.1', page: '28' },
    { id: 'OCPP 2.1 D01, D02', section: 'D01, D02', page: 'OCPP 2.1 Part 2' },
  ],
  doc: {
    purpose:
      'The LC updates its Local Authorization List from SendLocalListRequest on its own connection and answers (LC02.FR.130, D01), reports its version (D02), and forwards a SendLocalListRequest addressed to a station (LC.030).',
    prerequisites: ['RS-EV with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions LocalAuthorizationList, OfflineTxForUnknownIdEnabled false (SetVariables).',
    reusableStates: ['RS-EV', 'RS-ON', 'RS-OFF(refused)'],
    steps: [
      {
        csms: 'SendLocalListRequest(versionNumber 1, Full, A and B Accepted) on the own connection; then GetLocalListVersionRequest.',
        expected: 'SendLocalListResponse Accepted; GetLocalListVersionResponse versionNumber 1.',
      },
      {
        csms: 'SendLocalListRequest(versionNumber 2, Differential, add C Accepted, remove B); GetLocalListVersionRequest; then goes offline.',
        station: 'Offline: AuthorizeRequest for A, C and B.',
        expected:
          'Accepted, version 2; offline A and C answered Accepted (listed), B unknown: answered per IS-14 without accepting it, or not answered (LC.125).',
      },
      {
        csms: 'Back online: SendLocalListRequest(versionNumber 1, Differential, add D).',
        expected:
          'SendLocalListResponse VersionMismatch; GetLocalListVersion still 2 (list unchanged).',
      },
      {
        csms: 'SendLocalListRequest(versionNumber 3, Full, empty list).',
        expected: 'Accepted; GetLocalListVersion 3.',
      },
      {
        csms: "SendLocalListRequest on /S1 (the station's own list, with A Accepted).",
        expected: 'Forwarded to S1 unaltered (LC.030); the answer of S1 reaches the CSMS.',
      },
      {
        csms: 'Goes offline.',
        station: 'AuthorizeRequest for A and C.',
        expected:
          "Neither is accepted (answered per IS-14 without accepting, or not answered): the list is empty after step 4, and step 5's station list did not change the LC's list.",
      },
    ],
    notes: [
      'A local answer expected from the cache or list is probed once a second for up to 5 s: the LC stores the entry asynchronously after it relayed the CSMS answer (like the credentials cache write, lab.connectWithin). A probe that accepts a refused token fails at once.',
      'Step 6 is the offline check of step 4 ("list empty"); it runs after step 5 so one more offline phase also shows the forwarded station list did not reach the LC list.',
      'Step 3 checks "list unchanged" through the version: the list content after step 3 is checked offline only at step 6 (after step 4 replaced it).',
      `No-answer window: ${String(NO_ANSWER_MS)} ms per token. The own connection returns within ${String(RETURN_MS / 1000)} s after a short outage (reconnect backoff).`,
      'OCPP 1.6 (extension): step 1 runs; the run stops before the first offline step, because the OCPP 1.6 offline behavior is not documented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: requiresItems(['IS-05'], QUOTES.lc02fr120),
  // Start (up to 90 s), two offline phases, the own connection return (up to 120 s) and the
  // member reopen for step 5.
  budgetMs: () => 360_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: 'LocalAuthorizationList', offlineTxForUnknownId: false });
    let { station } = await lab.online('S1');
    await ctx.step(1, 'Full v1 Accepted; version 1', async () => {
      const st = await sendLocalList(lab, 1, 'Full', [
        { token: TOKEN.A, status: 'Accepted' },
        { token: TOKEN.B, status: 'Accepted' },
      ]);
      check(st === 'Accepted', `SendLocalList answered ${st}`);
      const v = await localListVersion(lab);
      check(v === 1, `version ${String(v)}`);
      return 'Accepted, version 1';
    });
    if (ctx.version === '1.6') ctx.pending(PENDING_16_OFFLINE);
    await ctx.step(2, 'Differential v2: A and C listed, B unknown', async () => {
      const st = await sendLocalList(lab, 2, 'Differential', [
        { token: TOKEN.C, status: 'Accepted' },
        { token: TOKEN.B },
      ]);
      check(st === 'Accepted', `SendLocalList answered ${st}`);
      const v = await localListVersion(lab);
      check(v === 2, `version ${String(v)}`);
      await lab.goOffline('refused');
      check(station.open, 'the LC closed S1 when the CSMS went offline');
      const out = [
        await expectLocal(station, TOKEN.A, 'Accepted'),
        await expectLocal(station, TOKEN.C, 'Accepted'),
        await expectUnknownToken(station, TOKEN.B),
      ];
      return `Accepted, version 2; offline ${out.join(', ')}`;
    });
    const from = lab.csms.connections.length;
    await lab.goOnline();
    await lab.csms.waitConnection(OWN_ID, RETURN_MS, from);
    await ctx.step(3, 'Differential v1: VersionMismatch, version still 2', async () => {
      const st = await sendLocalList(lab, 1, 'Differential', [
        { token: TOKEN.D, status: 'Accepted' },
      ]);
      check(st === 'VersionMismatch', `SendLocalList answered ${st}`);
      const v = await localListVersion(lab);
      check(v === 2, `version ${String(v)}`);
      return 'VersionMismatch, version 2';
    });
    await ctx.step(4, 'Full v3 empty: Accepted, version 3', async () => {
      const st = await sendLocalList(lab, 3, 'Full', []);
      check(st === 'Accepted', `SendLocalList answered ${st}`);
      const v = await localListVersion(lab);
      check(v === 3, `version ${String(v)}`);
      return 'Accepted, version 3';
    });
    await ctx.step(5, 'SendLocalList on /S1 forwarded unaltered', async () => {
      if (!station.open) station = (await lab.online('S1')).station;
      const csms = await lab.csms.waitConnection('S1', RETURN_MS, from);
      const payload =
        station.version === '1.6'
          ? {
              listVersion: 7,
              updateType: 'Full',
              localAuthorizationList: [{ idTag: TOKEN.A, idTagInfo: { status: 'Accepted' } }],
            }
          : {
              versionNumber: 7,
              updateType: 'Full',
              localAuthorizationList: [
                {
                  idToken: { idToken: TOKEN.A, type: 'ISO14443' },
                  idTokenInfo: { status: 'Accepted' },
                },
              ],
            };
      const { id } = await expectForwarded(csms, station, 'SendLocalList', payload);
      await expectReplyForwarded(station, csms, id);
      return 'forwarded unchanged; the answer of S1 reached the CSMS';
    });
    await lab.goOffline('refused');
    await ctx.step(6, 'offline: A and C not accepted (list empty)', async () => {
      check(station.open, 'the LC closed S1 when the CSMS went offline');
      return [
        await expectUnknownToken(station, TOKEN.A),
        await expectUnknownToken(station, TOKEN.C),
      ].join(', ');
    });
  },
};
