// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { versionOf } from '../../runner/schema-check.js';
import type { CaseDefinition } from '../../runner/types.js';
import { always, ONE_VERSION, PW_A } from '../common.js';
import { check, refusal } from '../helpers.js';
import { SoftSteps } from './support.js';

interface Row {
  offers: string[];
  csms: string[];
  /** The version the CSMS selects and the station gets; undefined: no session (row 4). */
  expected: string | undefined;
}

const ROWS: Row[] = [
  {
    offers: ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'],
    csms: ['ocpp2.1', 'ocpp2.0.1', 'ocpp1.6'],
    expected: 'ocpp2.1',
  },
  { offers: ['ocpp2.0.1', 'ocpp2.1'], csms: ['ocpp2.0.1', 'ocpp1.6'], expected: 'ocpp2.0.1' },
  { offers: ['ocpp2.1', 'ocpp1.6'], csms: ['ocpp1.6'], expected: 'ocpp1.6' },
  { offers: ['ocpp2.0.1'], csms: ['ocpp2.1'], expected: undefined },
];

export const TC_LC_B_01: CaseDefinition = {
  id: 'TC_LC_B_01',
  name: 'OCPP version selection',
  module: 'B',
  requirements: [
    { id: 'LC.020', section: '4.1', page: '21' },
    { id: '4.1 introduction', section: '4.1', page: '18' },
  ],
  doc: {
    purpose:
      'The LC offers the CSMS only the highest OCPP version common to the station, the LC and the CSMS in the Sec-WebSocket-Protocol header of the connection it opens for the station (LC.020).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Defaults (Functions: Proxy in EVtivity mode, AuthorizationCache in Universal mode). Per row the runner CSMS speaks only the versions the row names and selects the highest of them the LC offers; with none it answers 400.',
    reusableStates: ['RS-EV', 'RS-UN'],
    steps: ROWS.map((r, i) => ({
      station: `Row ${String(i + 1)}: S1 connects offering ${r.offers.join(', ')} with pwA.`,
      csms: `Speaks ${r.csms.join(', ')}.`,
      expected:
        r.expected === undefined
          ? 'Every upgrade for /S1 lists one version. The station gets no session with a version the CSMS refused: its upgrade fails (no 101) and no frame is relayed.'
          : `Every upgrade for /S1 lists one version in Sec-WebSocket-Protocol; the upgrade the CSMS completes lists ${r.expected}; S1's handshake answer selects ${r.expected}.`,
    })),
    validations: [
      'The Sec-WebSocket-Protocol header of every upgrade the LC sends for S1 names exactly one version (interpretation register, LC.020 header).',
    ],
    notes: [
      'One run per row; the rows run one after the other in one bench, each with its own station connection, so the station rate limit (10 upgrades a minute per address) is kept.',
      'Interpretation item: how the LC learns the CSMS versions is open in the note (p. 18). The test checks only the header and the outcome: retried upgrades with another single version are allowed.',
      'The station versions are set per row, so the case runs once (station version column 2.1); row 3 ends with a 1.6 session.',
    ],
  },
  versions: ONE_VERSION,
  applicability: always,
  // Start (up to 90 s) plus four rows of one connection each (up to 20 s each).
  budgetMs: () => 180_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    const steps = new SoftSteps(ctx);
    for (const [i, row] of ROWS.entries()) {
      lab.csms.protocols = row.csms;
      const mark = lab.csms.upgrades.length;
      const connMark = lab.csms.connections.length;
      const first = versionOf(row.offers[0] ?? '') ?? '2.1';
      const result = await lab.tryStation('S1', { offer: row.offers, version: first });
      await steps.step(
        i + 1,
        row.expected === undefined
          ? 'one version per upgrade; no session for S1'
          : `one version per upgrade; ${row.expected} selected at the CSMS and at S1`,
        () => {
          const ups = lab.csms.upgradesOf('S1', mark);
          check(ups.length > 0, 'no upgrade for /S1 reached the CSMS');
          const headers = ups.map((u) => u.protocolHeader ?? '(none)');
          const multi = ups.filter((u) => u.offered.length !== 1);
          check(
            multi.length === 0,
            `Sec-WebSocket-Protocol lists ${multi.map((u) => `"${u.protocolHeader ?? ''}"`).join(', ')} (one version expected)`,
          );
          if (row.expected === undefined) {
            check(!result.ok, `S1 got a session (${result.ok ? result.station.version : ''})`);
            check(
              lab.csms.connectionsOf('S1', connMark).length === 0,
              'a CSMS session for S1 opened',
            );
            return `headers ${headers.join(' | ')}; S1 refused (${refusal(result)})`;
          }
          const accepted = ups.find((u) => u.answer?.startsWith('101') === true);
          check(
            accepted !== undefined,
            `the CSMS completed no upgrade (headers ${headers.join(' | ')})`,
          );
          check(
            accepted.answer === `101 ${row.expected}`,
            `the CSMS selected ${String(accepted.answer)}`,
          );
          check(result.ok, `S1 refused: ${refusal(result)}`);
          check(
            `ocpp${result.station.version}` === row.expected,
            `S1 got ocpp${result.station.version}`,
          );
          return `headers ${headers.join(' | ')}; CSMS and S1 on ${row.expected}`;
        },
      );
      if (result.ok) {
        const conn = lab.csms.connectionsOf('S1', connMark).at(-1);
        result.station.close();
        await result.station.waitClosed(10_000);
        if (conn !== undefined) await conn.waitClosed(30_000);
      }
    }
    steps.finish();
  },
};
