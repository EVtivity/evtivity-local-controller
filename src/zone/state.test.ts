// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ZoneState, type ZoneEvent } from './state.js';

const power = (value: number | string, unit?: string) => [
  {
    sampledValue: [
      { measurand: 'Energy.Active.Import.Register', value: 100 },
      { measurand: 'Power.Active.Import', phase: 'L1', value: 999 },
      {
        measurand: 'Power.Active.Import',
        value,
        ...(unit === undefined ? {} : { unitOfMeasure: { unit } }),
      },
    ],
  },
];

describe('zone state (plan 10.2 inputs)', () => {
  it('reads 2.x sessions and their power readings', () => {
    const events: ZoneEvent[] = [];
    const state = new ZoneState((_id, e) => events.push(e));
    state.connected('CS1');
    state.observeCall(
      'CS1',
      'TransactionEvent',
      {
        eventType: 'Started',
        timestamp: '1970-01-01T00:00:01.000Z',
        transactionInfo: { transactionId: 'T1' },
        evse: { id: 2 },
        meterValue: power(7400),
      },
      5_000,
    );
    expect(state.sessions('CS1')).toEqual([
      { transactionId: 'T1', evseNumber: 2, startedAtMs: 1_000 },
    ]);
    expect(state.readings('CS1').get(2)).toEqual({ kw: 7.4, atMs: 5_000 });
    state.observeCall('CS1', 'MeterValues', { evseId: 2, meterValue: power(11, 'kW') }, 6_000);
    expect(state.readings('CS1').get(2)?.kw).toBe(11);
    state.observeCall(
      'CS1',
      'TransactionEvent',
      { eventType: 'Updated', transactionInfo: { transactionId: 'T1' } },
      7_000,
    );
    expect(state.sessions('CS1')).toHaveLength(1);
    state.observeCall(
      'CS1',
      'TransactionEvent',
      { eventType: 'Ended', transactionInfo: { transactionId: 'T1' } },
      8_000,
    );
    expect(state.sessions('CS1')).toEqual([]);
    expect(state.readings('CS1').size).toBe(0);
    expect(events).toEqual(['connection', 'session', 'session']);
  });

  it('reads 1.6 sessions with the transactionId of the CSMS reply', () => {
    const state = new ZoneState();
    state.observeCall('CS16', 'StartTransaction', { connectorId: 1 }, 1_000);
    expect(state.sessions('CS16')[0]?.transactionId).toBe('pending:1');
    state.observeReply('CS16', 'StartTransaction', { connectorId: 1 }, { transactionId: 42 });
    expect(state.sessions('CS16')[0]?.transactionId).toBe('42');
    state.observeCall(
      'CS16',
      'MeterValues',
      { connectorId: 1, meterValue: power('3.5', 'kW') },
      2_000,
    );
    expect(state.readings('CS16').get(1)?.kw).toBe(3.5);
    state.observeCall('CS16', 'StopTransaction', { transactionId: 42 }, 3_000);
    expect(state.sessions('CS16')).toEqual([]);
  });

  it('marks a boot once and tracks the station socket', () => {
    const state = new ZoneState();
    state.connected('CS1');
    expect(state.isOnline('CS1')).toBe(true);
    state.observeCall('CS1', 'BootNotification', {}, 0);
    expect(state.takeBooted()).toEqual(['CS1']);
    expect(state.takeBooted()).toEqual([]);
    state.disconnected('CS1');
    expect(state.isOnline('CS1')).toBe(false);
  });
});
