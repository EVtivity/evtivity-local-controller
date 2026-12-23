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
  replied,
  UNKNOWN_ACTION,
  unusualCall,
  unusualError,
  unusualJson,
  unusualResult,
} from './support.js';

/** The 2.1 SEND message in the unusual form. */
const STREAM = {
  id: 1,
  pending: 0,
  basetime: '2026-12-01T12:00:00.000Z',
  data: [{ t: 0, v: 'x1' }],
};

export const TC_LC_I_02: CaseDefinition = {
  id: 'TC_LC_I_02',
  name: 'Proxy: station messages unaltered',
  module: 'I',
  requirements: [{ id: 'LC03.FR.020', section: '5.3.1', page: '29' }],
  doc: {
    purpose:
      'With Functions Proxy the LC passes every message from the station to the CSMS without any alteration (LC03.FR.020).',
    prerequisites: ['RS-EV or RS-UN with member S1 known to the CSMS with password pwA.'],
    configuration:
      'Functions Proxy (EVtivity: SetVariables; Universal: the admin page Offline form).',
    reusableStates: ['RS-EV', 'RS-UN', 'RS-ON'],
    steps: [
      {
        station:
          'Sends every CS to CSMS request action of the version twice (minimal, and every optional field with each string at its maximum length) as raw frames of unusual valid JSON (extra whitespace, keys in reverse order, \\u escapes, integers written 6.0 and 6e0); on 2.1 also the SEND NotifyPeriodicEventStream.',
        expected: 'The CSMS receives byte-identical frames with the same message ids.',
      },
      {
        csms: 'Sends every CSMS to CS request action of the version (minimal) on /S1.',
        station:
          'Answers each with a raw frame of unusual valid JSON: CALLRESULT for every other request, CALLERROR GenericError with an escaped description and details for the rest.',
        expected: 'The CSMS receives byte-identical CALLRESULT and CALLERROR frames.',
      },
      {
        station: `Sends a request with an action the version does not define (${UNKNOWN_ACTION}) and a HeartbeatRequest with a schema-invalid payload, both marked outside the schema.`,
        expected: 'The CSMS receives both byte-identical ("without inspection", p. 29).',
      },
      {
        expected: 'Over the case: the CSMS receives on /S1 no request S1 did not send.',
      },
    ],
    notes: [
      'Each call waits for its reply before the next one is sent; the bound per frame is 15 s.',
      'The step 3 frames are recorded as outside the schema on both endpoints; the CSMS answers the unknown action with CALLERROR NotImplemented.',
    ],
  },
  versions: ALL_VERSIONS,
  applicability: always,
  // Start (up to 90 s), RS-ON and about 140 frames (2.1) of tens of ms each.
  budgetMs: () => 200_000,
  async run(ctx) {
    const lab = await Lab.create(ctx, { stations: { S1: PW_A } });
    await lab.configure({ functions: 'Proxy' });
    const { station, csms } = await lab.online('S1');
    const v = ctx.version;
    const stationSent = new Set<string>();
    const csmsMark = csms.mark();
    await ctx.step(1, 'every station request byte-identical at the CSMS', async () => {
      const failures: string[] = [];
      let n = 0;
      for (const action of stationActions(v)) {
        for (const [label, payload] of fixtures(v, action, 'request')) {
          const { id, text } = unusualCall(action, payload);
          stationSent.add(id);
          const from = csms.mark();
          station.sendRaw(text);
          n++;
          const got = await frameAt(csms, id, from, 2);
          if (got === undefined) failures.push(`${action} (${label}) not received`);
          else if (got !== text)
            failures.push(`${action} (${label}) altered: ${got.slice(0, 120)}`);
          if (!(await replied(station, id))) failures.push(`${action} (${label}) no reply`);
        }
      }
      if (v === '2.1') {
        const id = `send-${String(Date.now())}`;
        const text = `[ 6 , "${id}" , "NotifyPeriodicEventStream" ,\n${unusualJson(STREAM)} ]`;
        stationSent.add(id);
        const from = csms.mark();
        station.sendRaw(text);
        n++;
        const got = await frameAt(csms, id, from, 6);
        if (got !== text)
          failures.push(
            `NotifyPeriodicEventStream ${got === undefined ? 'not received' : 'altered'}`,
          );
      }
      check(failures.length === 0, failures.join('; '));
      return `${String(n)} frames byte-identical`;
    });
    await ctx.step(
      2,
      'station CALLRESULT and CALLERROR frames byte-identical at the CSMS',
      async () => {
        const expected = new Map<string, string>();
        let k = 0;
        const remove = station.handle((action, _payload, id) => {
          const raw =
            k++ % 2 === 0
              ? unusualResult(id, minimalPayload(v, action, 'response'))
              : unusualError(id);
          expected.set(id, raw);
          return { raw };
        });
        const failures: string[] = [];
        try {
          for (const action of csmsActions(v)) {
            const from = csms.mark();
            const id = csms.send(action, minimalPayload(v, action, 'request'));
            const got = await frameAt(csms, id, from, [3, 4]);
            if (got === undefined) failures.push(`${action}: no reply`);
            else if (got !== expected.get(id))
              failures.push(`${action}: reply altered: ${got.slice(0, 120)}`);
          }
        } finally {
          remove();
        }
        check(failures.length === 0, failures.join('; '));
        return `${String(expected.size)} replies byte-identical`;
      },
    );
    await ctx.step(
      3,
      'unknown action and schema-invalid payload byte-identical at the CSMS',
      async () => {
        const frames = [
          unusualCall(UNKNOWN_ACTION, { field: 'value' }),
          unusualCall('Heartbeat', { unexpected: 42 }),
        ];
        const ids = new Set(frames.map((f) => f.id));
        const remove = csms.handle((action, _p, id) =>
          ids.has(id) && action === UNKNOWN_ACTION
            ? { error: 'NotImplemented', description: 'unknown action', details: {} }
            : undefined,
        );
        try {
          for (const f of frames) {
            csms.validator.outsideSchema(f.id);
            station.validator.outsideSchema(f.id);
            stationSent.add(f.id);
            const from = csms.mark();
            station.sendRaw(f.text);
            const got = await frameAt(csms, f.id, from, 2);
            check(got !== undefined, `frame ${f.id} not received by the CSMS`);
            check(got === f.text, `frame altered: ${got.slice(0, 120)}`);
            await replied(station, f.id);
          }
          return `${UNKNOWN_ACTION} and an invalid Heartbeat byte-identical`;
        } finally {
          remove();
        }
      },
    );
    await ctx.step(4, 'the CSMS got no request S1 did not send', () => {
      const extra = csms.calls(undefined, csmsMark).filter((c) => !stationSent.has(c.id));
      check(extra.length === 0, `the CSMS received ${extra.map((c) => c.action).join(', ')}`);
      return 'none';
    });
  },
};
