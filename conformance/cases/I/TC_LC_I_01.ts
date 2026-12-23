// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Lab } from '../../lab.js';
import { csmsActions, minimalPayload, stationActions } from '../../runner/payloads.js';
import type { CaseDefinition } from '../../runner/types.js';
import { ALL_VERSIONS, always, PW_A } from '../common.js';
import { check } from '../helpers.js';
import {
  fixtures,
  frameAt,
  invalidReset,
  replied,
  UNKNOWN_ACTION,
  unusualCall,
  unusualError,
  unusualResult,
} from './support.js';

export const TC_LC_I_01: CaseDefinition = {
  id: 'TC_LC_I_01',
  name: 'Proxy: CSMS messages unaltered',
  module: 'I',
  requirements: [
    { id: 'LC03.FR.010', section: '5.3.1', page: '29' },
    { id: '5.3', section: '5.3', page: '29' },
  ],
  doc: {
    purpose:
      'With Functions Proxy the LC passes every message from the CSMS to the station without any alteration (LC03.FR.010), "as-is, without inspection or alteration" (section 5.3).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions Proxy (EVtivity: SetVariables; Universal: the admin page Offline form).',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON'],
    steps: [
      {
        csms: 'Sends on /S1 every CSMS to CS request action of the version twice (minimal, and every optional field with each string at its maximum length) as raw frames of unusual valid JSON: extra whitespace and line breaks, keys in reverse order, the first character of each string as a \\u escape, integers written 6.0 and 6e0.',
        expected: 'S1 receives byte-identical frames with the same message ids.',
      },
      {
        station: 'Sends every CS to CSMS request action of the version (minimal).',
        csms: 'Answers each with a raw frame of unusual valid JSON: CALLRESULT for every other request, CALLERROR GenericError with an escaped description and details for the rest.',
        expected: 'S1 receives byte-identical CALLRESULT and CALLERROR frames.',
      },
      {
        csms: `Sends a request with an action the version does not define (${UNKNOWN_ACTION}) and a ResetRequest with a schema-invalid payload, both marked outside the schema.`,
        expected: 'S1 receives both byte-identical ("without inspection", p. 29).',
      },
      {
        expected:
          'Over the case: S1 receives no request the CSMS did not send, except the connection-process calls the note defines (TriggerMessageRequest(BootNotification), LC.066, LC.095, LC.099).',
      },
    ],
    notes: [
      'Each call waits for its reply before the next one is sent (OCPP-J 4.1.1); the bound per frame is 15 s.',
      'The step 3 frames are recorded as outside the schema on the CSMS and the station endpoints, like OCTT outsideSchema; S1 answers the unknown action with CALLERROR NotImplemented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s), RS-ON and about 170 frames (2.1) of tens of ms each.
  budgetMs: () => 200_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: 'Proxy' });
    const { station, csms } = await lab.online('S1');
    const v = ctx.version;
    const csmsSent = new Set<string>();
    const stationMark = station.mark();
    await ctx.step(1, 'every CSMS request byte-identical at S1', async () => {
      const failures: string[] = [];
      let n = 0;
      for (const action of csmsActions(v)) {
        for (const [label, payload] of fixtures(v, action, 'request')) {
          const { id, text } = unusualCall(action, payload);
          csmsSent.add(id);
          const from = station.mark();
          csms.sendRaw(text);
          n++;
          const got = await frameAt(station, id, from, 2);
          if (got === undefined) failures.push(`${action} (${label}) not received`);
          else if (got !== text)
            failures.push(`${action} (${label}) altered: ${got.slice(0, 120)}`);
          if (!(await replied(csms, id))) failures.push(`${action} (${label}) no reply`);
        }
      }
      check(failures.length === 0, failures.join('; '));
      return `${String(n)} frames byte-identical`;
    });
    await ctx.step(2, 'CSMS CALLRESULT and CALLERROR frames byte-identical at S1', async () => {
      const expected = new Map<string, string>();
      let k = 0;
      const remove = csms.handle((action, _payload, id) => {
        const raw =
          k++ % 2 === 0
            ? unusualResult(id, minimalPayload(v, action, 'response'))
            : unusualError(id);
        expected.set(id, raw);
        return { raw };
      });
      const failures: string[] = [];
      try {
        for (const action of stationActions(v)) {
          const from = station.mark();
          const id = station.send(action, minimalPayload(v, action, 'request'));
          const got = await frameAt(station, id, from, [3, 4]);
          if (got === undefined) failures.push(`${action}: no reply`);
          else if (got !== expected.get(id))
            failures.push(`${action}: reply altered: ${got.slice(0, 120)}`);
        }
      } finally {
        remove();
      }
      check(failures.length === 0, failures.join('; '));
      return `${String(expected.size)} replies byte-identical (${String(Math.ceil(expected.size / 2))} CALLRESULT, ${String(Math.floor(expected.size / 2))} CALLERROR)`;
    });
    await ctx.step(
      3,
      'unknown action and schema-invalid payload byte-identical at S1',
      async () => {
        const bad = invalidReset();
        const frames = [
          unusualCall(UNKNOWN_ACTION, { field: 'value' }),
          unusualCall(bad.action, bad.payload),
        ];
        const ids = new Set(frames.map((f) => f.id));
        const remove = station.handle((action, _p, id) =>
          ids.has(id) && action === UNKNOWN_ACTION
            ? { error: 'NotImplemented', description: 'unknown action', details: {} }
            : undefined,
        );
        try {
          const out: string[] = [];
          for (const f of frames) {
            csms.validator.outsideSchema(f.id);
            station.validator.outsideSchema(f.id);
            csmsSent.add(f.id);
            const from = station.mark();
            csms.sendRaw(f.text);
            const got = await frameAt(station, f.id, from, 2);
            check(got !== undefined, `frame ${f.id} not received by S1`);
            check(got === f.text, `frame altered: ${got.slice(0, 120)}`);
            await replied(csms, f.id);
            out.push(f.text.includes(UNKNOWN_ACTION) ? UNKNOWN_ACTION : `${bad.action} (invalid)`);
          }
          return `${out.join(' and ')} byte-identical`;
        } finally {
          remove();
        }
      },
    );
    await ctx.step(4, 'S1 got no request the CSMS did not send', () => {
      const extra = station
        .calls(undefined, stationMark)
        .filter((c) => !csmsSent.has(c.id))
        .filter(
          (c) =>
            !(
              c.action === 'TriggerMessage' && c.payload['requestedMessage'] === 'BootNotification'
            ),
        );
      check(extra.length === 0, `S1 received ${extra.map((c) => c.action).join(', ')}`);
      return 'none';
    });
  },
};
