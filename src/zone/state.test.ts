// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  PENDING_START_TIMEOUT_MS,
  READING_CLOCK_SKEW_MS,
  ZoneState,
  readingAtMs,
  type ZoneEvent,
} from './state.js';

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
  it('keeps that a session had a share, over later events and the 1.6 transactionId (U15)', () => {
    const state = new ZoneState();
    state.observeCall('CS16', 'StartTransaction', { connectorId: 1 }, 1_000);
    expect(state.sessions('CS16')[0]?.hadShare).toBeUndefined();
    state.gaveShare('CS16', 'pending:1');
    state.observeReply('CS16', 'StartTransaction', { connectorId: 1 }, { transactionId: 7 });
    expect(state.sessions('CS16')).toEqual([
      {
        transactionId: '7',
        evseNumber: 1,
        startedAtMs: 1_000,
        startSeenAtMs: 1_000,
        hadShare: true,
      },
    ]);
    const event = (eventType: string, transactionId: string): void => {
      state.observeCall(
        'CS21',
        'TransactionEvent',
        { eventType, transactionInfo: { transactionId }, evse: { id: 1 } },
        1_000,
      );
    };
    event('Started', 'T1');
    state.gaveShare('CS21', 'T1');
    event('Updated', 'T1');
    expect(state.sessions('CS21')[0]?.hadShare).toBe(true);
    // The next car starts without one.
    event('Started', 'T2');
    expect(state.sessions('CS21')[0]?.hadShare).toBeUndefined();
  });

  it('reads 2.x sessions and their power readings', () => {
    const events: ZoneEvent[] = [];
    const state = new ZoneState((_id, e) => events.push(e));
    state.setCeilings(new Map([['CS1', new Map([[2, 22]])]]));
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
    // startedAtMs from the station's timestamp, startSeenAtMs from the controller's own clock.
    expect(state.sessions('CS1')).toEqual([
      { transactionId: 'T1', evseNumber: 2, startedAtMs: 1_000, startSeenAtMs: 5_000 },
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
    // A later event keeps the first sighting.
    expect(state.sessions('CS1')).toEqual([
      { transactionId: 'T1', evseNumber: 2, startedAtMs: 1_000, startSeenAtMs: 5_000 },
    ]);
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
    state.setCeilings(new Map([['CS16', new Map([[1, 22]])]]));
    state.observeCall('CS16', 'StartTransaction', { connectorId: 1 }, 1_000);
    expect(state.sessions('CS16')[0]?.transactionId).toBe('pending:1');
    state.observeReply('CS16', 'StartTransaction', { connectorId: 1 }, { transactionId: 42 });
    expect(state.sessions('CS16')[0]?.transactionId).toBe('42');
    expect(state.sessions('CS16')[0]?.startSeenAtMs).toBe(1_000);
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

  it('marks only a session seen starting, by the controller clock (LCD-76)', () => {
    const state = new ZoneState();
    // First seen mid-way (a controller restart): no start sighting, so it never waits.
    state.observeCall(
      'CS1',
      'TransactionEvent',
      { eventType: 'Updated', transactionInfo: { transactionId: 'T1' }, evse: { id: 1 } },
      2_000,
    );
    expect(state.sessions('CS1')).toEqual([
      { transactionId: 'T1', evseNumber: 1, startedAtMs: 2_000 },
    ]);
    // A station clock far behind or ahead does not move the sighting.
    state.observeCall(
      'CS1',
      'TransactionEvent',
      {
        eventType: 'Started',
        timestamp: '1970-01-01T00:00:00.500Z',
        transactionInfo: { transactionId: 'T2' },
        evse: { id: 2 },
      },
      90_000,
    );
    state.observeCall(
      'CS1',
      'TransactionEvent',
      {
        eventType: 'Started',
        timestamp: '2099-01-01T00:00:00.000Z',
        transactionInfo: { transactionId: 'T3' },
        evse: { id: 3 },
      },
      91_000,
    );
    expect(state.sessions('CS1').map((s) => [s.transactionId, s.startSeenAtMs])).toEqual([
      ['T1', undefined],
      ['T2', 90_000],
      ['T3', 91_000],
    ]);
    // A new transaction on the same EVSE is a new sighting.
    state.observeCall(
      'CS1',
      'TransactionEvent',
      { eventType: 'Started', transactionInfo: { transactionId: 'T4' }, evse: { id: 2 } },
      95_000,
    );
    expect(state.sessions('CS1').find((s) => s.evseNumber === 2)?.startSeenAtMs).toBe(95_000);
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

describe('readings the LC cannot trust (review 2026-12-15, LCD-58)', () => {
  const sv = (extra: Record<string, unknown>) => [
    { sampledValue: [{ measurand: 'Power.Active.Import', value: 5000, ...extra }] },
  ];
  const read = (meterValue: unknown, evseId = 1): number | undefined => {
    const state = new ZoneState();
    state.setCeilings(new Map([['CS1', new Map([[1, 22]])]]));
    state.observeCall('CS1', 'MeterValues', { evseId, meterValue }, 1);
    return state.readings('CS1').get(evseId)?.kw;
  };

  it('skips malformed entries without throwing', () => {
    for (const bad of [
      null,
      [null],
      [1],
      [{ sampledValue: [null, 3, 'x'] }],
      [{ sampledValue: 'x' }],
    ]) {
      expect(() => read(bad)).not.toThrow();
      expect(read(bad)).toBeUndefined();
    }
  });

  it('counts a value it cannot trust at the EVSE ceiling, never lower (fail closed)', () => {
    expect(read(sv({}))).toBe(5);
    for (const extra of [
      { unitOfMeasure: { multiplier: 4 } },
      { unitOfMeasure: { multiplier: -4 } },
      { unitOfMeasure: { multiplier: 0.5 } },
      { unitOfMeasure: { multiplier: '1' } },
      { unitOfMeasure: { unit: 'Wh' } },
      { value: -100 },
      { value: 'Infinity' },
      { value: 'NaN' },
      { value: 1e9 },
    ]) {
      expect(read(sv(extra)), JSON.stringify(extra)).toBe(22);
    }
    expect(read(sv({ unitOfMeasure: { multiplier: 3 } }))).toBe(22);
    expect(read(sv({ unitOfMeasure: { multiplier: -3 } }))).toBe(0.005);
  });

  it('drops a reading of an EVSE the zone configuration does not list', () => {
    expect(read(sv({}), 9)).toBeUndefined();
    const state = new ZoneState();
    state.observeCall('CS1', 'MeterValues', { evseId: 1, meterValue: sv({}) }, 1);
    expect(state.readings('CS1').size).toBe(0);
  });
});

describe('a 1.6 start without its transactionId (I11)', () => {
  it('stops counting for the U2 checks after PENDING_START_TIMEOUT_MS; the cycle keeps it', () => {
    const state = new ZoneState();
    state.observeCall('CS1', 'StartTransaction', { connectorId: 1 }, 1000);
    expect(state.chargingSessions('CS1', 1000 + PENDING_START_TIMEOUT_MS)).toHaveLength(1);
    expect(state.chargingSessions('CS1', 1001 + PENDING_START_TIMEOUT_MS)).toHaveLength(0);
    expect(state.sessions('CS1')).toHaveLength(1);
    // A session with its id keeps counting whatever its age.
    state.observeReply('CS1', 'StartTransaction', { connectorId: 1 }, { transactionId: 7 });
    expect(state.chargingSessions('CS1', 10 * PENDING_START_TIMEOUT_MS)).toHaveLength(1);
  });
});

describe('the time of a power reading (review Info)', () => {
  const mv = (timestamp: string | undefined) => [
    {
      ...(timestamp === undefined ? {} : { timestamp }),
      sampledValue: [{ measurand: 'Power.Active.Import', value: '1000' }],
    },
  ];
  const NOW = Date.parse('2026-12-18T12:00:00Z');

  it('takes the reading time from its own timestamp when it is plausible', () => {
    expect(readingAtMs(mv('2026-12-18T11:50:00Z'), NOW)).toBe(NOW - 600_000);
  });

  it('counts a time ahead within the clock skew, or none, as now', () => {
    expect(readingAtMs(mv('2026-12-18T12:00:30Z'), NOW)).toBe(NOW);
    expect(readingAtMs(mv(undefined), NOW)).toBe(NOW);
    expect(readingAtMs(mv('not a time'), NOW)).toBe(NOW);
  });

  it('counts a time far ahead of the controller as now', () => {
    expect(readingAtMs(mv('2026-12-18T12:00:00Z'), NOW - READING_CLOCK_SKEW_MS - 1)).toBe(
      NOW - READING_CLOCK_SKEW_MS - 1,
    );
  });

  it('a buffered reading sent late keeps its own time in the zone state', () => {
    const state = new ZoneState();
    state.setCeilings(new Map([['CS1', new Map([[1, 22]])]]));
    state.observeCall(
      'CS1',
      'MeterValues',
      { evseId: 1, meterValue: mv('2026-12-18T11:50:00Z') },
      NOW,
    );
    expect(state.readings('CS1').get(1)).toEqual({ kw: 1, atMs: NOW - 600_000 });
  });
});
