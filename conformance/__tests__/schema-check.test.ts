// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ajv as ajv16 } from '@evtivity/ocpp-protocol/generated/v1_6/validators/_ajv';
import { ajv as ajv201 } from '@evtivity/ocpp-protocol/generated/v2_0_1/validators/_ajv';
import { ajv as ajv21 } from '@evtivity/ocpp-protocol/generated/v2_1/validators/_ajv';
import { describe, expect, it } from 'vitest';
import { csmsActions, fullPayload, minimalPayload, stationActions } from '../runner/payloads.js';
import { actionsOf, FrameValidator, payloadProblem } from '../runner/schema-check.js';
import type { OcppVersion, SchemaViolation } from '../runner/types.js';

const VERSIONS: OcppVersion[] = ['2.1', '2.0.1', '1.6'];

describe('strict schema check', () => {
  it('pins the Ajv options of the vendored validators: no coercion, no removal, no defaults', () => {
    for (const instance of [ajv21, ajv201, ajv16]) {
      const opts = (instance as unknown as { opts: Record<string, unknown> }).opts;
      expect(opts['coerceTypes'] ?? false).toBe(false);
      expect(opts['removeAdditional'] ?? false).toBe(false);
      expect(opts['useDefaults'] ?? false).toBe(false);
      expect(opts['allErrors']).toBe(true);
    }
  });

  it('refuses an extra property and a wrong type in every version (additionalProperties false)', () => {
    for (const v of VERSIONS) {
      expect(payloadProblem(v, 'Heartbeat', 'request', { extra: 1 })).not.toBeNull();
      expect(payloadProblem(v, 'Heartbeat', 'request', {})).toBeNull();
    }
    expect(
      payloadProblem('2.1', 'BootNotification', 'response', {
        status: 'Accepted',
        interval: '300',
        currentTime: '2026-12-01T00:00:00Z',
      }),
    ).not.toBeNull();
  });

  it('records one violation per direction and checks a CALLRESULT against its call', () => {
    const sink: SchemaViolation[] = [];
    const v = new FrameValidator('2.1', 'test', sink);
    v.inspect('[2,"a","Heartbeat",{"bad":true}]', 'toLc');
    v.inspect('[2,"b","Heartbeat",{}]', 'fromLc');
    v.inspect('[3,"b",{"currentTime":"x"}]', 'toLc');
    expect(sink.map((s) => s.direction)).toEqual(['toLc', 'toLc']);
    v.inspect('[2,"c","Heartbeat",{}]', 'toLc');
    v.inspect('[3,"c",{"currentTime":"2026-12-01T00:00:00Z"}]', 'fromLc');
    expect(sink).toHaveLength(2);
    v.inspect('[3,"zzz",{}]', 'fromLc');
    expect(sink.at(-1)?.problem).toBe('CALLRESULT for no outstanding call');
    expect(sink.at(-1)?.direction).toBe('fromLc');
  });

  it('checks CALLERROR shape and codes per version', () => {
    const sink: SchemaViolation[] = [];
    const v16 = new FrameValidator('1.6', 'x', sink);
    v16.inspect('[2,"a","Heartbeat",{}]', 'toLc');
    v16.inspect('[4,"a","FormationViolation","",{}]', 'fromLc');
    expect(sink).toHaveLength(0);
    const v21 = new FrameValidator('2.1', 'x', sink);
    v21.inspect('[4,"a","FormationViolation","",{}]', 'fromLc');
    v21.inspect('[4,"b","InternalError",""]', 'fromLc');
    expect(sink).toHaveLength(2);
  });

  it('skips the frames a case sends outside the schema on purpose (outsideSchema)', () => {
    const sink: SchemaViolation[] = [];
    const v = new FrameValidator('2.1', 'x', sink);
    v.outsideSchema('raw-1');
    v.inspect('[2,"raw-1","NoSuchAction",{"x":1}]', 'toLc');
    expect(sink).toHaveLength(0);
    v.inspect('[2,"raw-2","NoSuchAction",{"x":1}]', 'toLc');
    expect(sink).toHaveLength(1);
  });

  it('validates the 2.1 SEND message NotifyPeriodicEventStream', () => {
    const sink: SchemaViolation[] = [];
    const v = new FrameValidator('2.1', 'x', sink);
    v.inspect(JSON.stringify([6, 's', 'NotifyPeriodicEventStream', minimalNotify()]), 'toLc');
    expect(sink).toHaveLength(0);
    v.inspect('[6,"t","NotifyPeriodicEventStream",{}]', 'toLc');
    expect(sink).toHaveLength(1);
  });
});

function minimalNotify(): Record<string, unknown> {
  return { id: 1, pending: 0, basetime: '2026-12-01T00:00:00Z', data: [{ t: 0, v: '1' }] };
}

describe('generated payloads (TC_LC_B_08 fixtures, default replies)', () => {
  it.each(VERSIONS)('every minimal and full payload of OCPP %s is valid', (v) => {
    const problems: string[] = [];
    for (const action of actionsOf(v)) {
      for (const kind of ['request', 'response'] as const) {
        for (const make of [minimalPayload, fullPayload]) {
          const p = payloadProblem(v, action, kind, make(v, action, kind));
          if (p !== null) problems.push(p);
        }
      }
    }
    expect(problems).toEqual([]);
  });

  it.each(VERSIONS)(
    'the action lists of OCPP %s cover every action once (DataTransfer both)',
    (v) => {
      const all = actionsOf(v);
      const cs = stationActions(v);
      const csms = csmsActions(v);
      expect([...new Set([...cs, ...csms])].sort()).toEqual([...all].sort());
      expect(cs.filter((a) => csms.includes(a))).toEqual(['DataTransfer']);
    },
  );
});
