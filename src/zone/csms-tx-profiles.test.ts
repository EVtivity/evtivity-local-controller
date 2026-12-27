// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { clearRequest } from './clear-effect.js';
import {
  CAP_LOOKAHEAD_MS,
  CSMS_TX_MEMBERS_KEY,
  CSMS_TX_PROFILES_KEY,
  CSMS_TX_STARTS_KEY,
  CsmsTxProfiles,
  HAND_BACK_ATTEMPTS,
  type MemberCircuit,
  type MemberSession,
  MAX_PROFILES_PER_MEMBER,
} from './csms-tx-profiles.js';

class Store {
  readonly values = new Map<string, string>();
  fail = false;
  getConfig(key: string): Promise<string | null> {
    return Promise.resolve(this.values.get(key) ?? null);
  }
  setConfig(entries: Record<string, string>): Promise<void> {
    if (this.fail) return Promise.reject(new Error('disk full'));
    for (const [k, v] of Object.entries(entries)) this.values.set(k, v);
    return Promise.resolve();
  }
}

const NOW = Date.parse('2026-12-19T10:00:00Z');
const AC: MemberCircuit = {
  voltageV: 230,
  phases: 3,
  evses: [
    { evseNumber: 1, kind: 'ac' },
    { evseNumber: 2, kind: 'ac' },
  ],
};
const DC: MemberCircuit = { voltageV: 400, phases: 3, evses: [{ evseNumber: 1, kind: 'dc' }] };
const SESSIONS: MemberSession[] = [
  { evseNumber: 1, transactionId: 'T1', startedAtMs: NOW - 60_000 },
  { evseNumber: 2, transactionId: 'T2', startedAtMs: NOW - 60_000 },
];
const kwOfA = (a: number): number => (a * 230 * 3) / 1000;

let store: Store;
let held: CsmsTxProfiles;
let changes: number;

function profile(
  p: Record<string, unknown> = {},
  schedule: Record<string, unknown> = {},
  evseId = 1,
): Record<string, unknown> {
  return {
    evseId,
    chargingProfile: {
      id: 11,
      stackLevel: 0,
      chargingProfilePurpose: 'TxDefaultProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          startSchedule: new Date(NOW).toISOString(),
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: 10 }],
          ...schedule,
        },
      ],
      ...p,
    },
  };
}

const set = (
  payload: Record<string, unknown>,
  circuit: MemberCircuit | null = AC,
  protocol = 'ocpp2.1',
) => held.set('CS1', protocol, payload, circuit, SESSIONS);

beforeEach(async () => {
  store = new Store();
  changes = 0;
  held = new CsmsTxProfiles({
    store,
    logger: memoryLogger().logger,
    onChange: () => {
      changes++;
    },
  });
  await held.load();
});

describe('CSMS transaction profiles the controller holds (LC01.FR.030, U12)', () => {
  it('LC01.FR.030 stores an accepted TxDefaultProfile before it answers and keeps it over a restart', async () => {
    expect(await set(profile())).toEqual({ status: 'Accepted' });
    expect(store.values.get(CSMS_TX_PROFILES_KEY)).toContain('"id":11');
    expect(changes).toBeGreaterThan(0);
    const restarted = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await restarted.load();
    expect(restarted.evseCaps('CS1', AC, SESSIONS, NOW)).toEqual(new Map([[1, kwOfA(10)]]));
  });

  it('answers a CALLERROR path (throws) and holds nothing when the store write fails', async () => {
    store.fail = true;
    await expect(set(profile())).rejects.toThrow('disk full');
    expect(held.of('CS1')).toEqual([]);
  });

  it('refuses by the OCPP rules: no transaction, unknown EVSE, phases, DC current, kinds', async () => {
    const tx = (p: Record<string, unknown>, evse = 1) =>
      profile({ chargingProfilePurpose: 'TxProfile', ...p }, {}, evse);
    const reason = async (payload: Record<string, unknown>, circuit: MemberCircuit = AC) =>
      ((await set(payload, circuit))['statusInfo'] as { reasonCode?: string } | undefined)
        ?.reasonCode;
    expect(await reason(tx({ transactionId: 'T9' }))).toBe('TxNotFound'); // K01.FR.33
    expect(await reason(tx({}))).toBe('TxNotFound'); // K01.FR.03
    expect(await reason(tx({ transactionId: 'T1' }, 0))).toBe('InvalidProfile'); // K01.FR.16
    expect(await reason(profile({}, {}, 7))).toBe('UnknownEVSE'); // K01.FR.28
    expect(
      await reason(
        profile({}, { chargingSchedulePeriod: [{ startPeriod: 0, limit: 10, numberPhases: 1 }] }),
      ),
    ).toBe('InvalidSchedule'); // K01.FR.43
    expect(
      await reason(
        profile({}, { chargingSchedulePeriod: [{ startPeriod: 0, limit: 10, phaseToUse: 1 }] }),
      ),
    ).toBe('InvalidSchedule'); // K01.FR.48
    expect(await reason(profile(), DC)).toBe('UnsupportedRateUnit');
    expect(
      await reason(
        profile(
          {},
          {
            chargingRateUnit: 'W',
            chargingSchedulePeriod: [{ startPeriod: 0, limit: 5000, numberPhases: 3 }],
          },
        ),
        DC,
      ),
    ).toBe('NoPhaseForDC'); // K01.FR.44
    expect(await reason(profile({ chargingProfileKind: 'Dynamic' }))).toBe('InvalidSchedule');
    expect(await reason(profile({}, { startSchedule: undefined }))).toBe('InvalidSchedule'); // K01.FR.40
    expect(
      await reason(profile({}, { chargingSchedulePeriod: [{ startPeriod: 5, limit: 10 }] })),
    ).toBe('InvalidSchedule'); // K01.FR.31
    expect(
      await reason(
        profile(
          {},
          {
            chargingSchedulePeriod: [
              { startPeriod: 0, operationMode: 'CentralSetpoint', setpoint: 9 },
            ],
          },
        ),
      ),
    ).toBe('InvalidSchedule');
    expect(await reason(profile({}, { useLocalTime: true }))).toBe('InvalidSchedule');
    expect(held.of('CS1')).toEqual([]);
    // Held zone: no EVSE list to check against.
    expect(await set(profile(), null)).toEqual({ status: 'Rejected' });
  });

  it('refuses a second TxDefaultProfile at the same stack level on EVSE 0 and an EVSE (K01.FR.52, FR.53)', async () => {
    await set(profile({}, {}, 0));
    const reply = await set(profile({ id: 12 }, {}, 1));
    expect(reply).toEqual({ status: 'Rejected', statusInfo: { reasonCode: 'DuplicateProfile' } });
    // The same id replaces it (K01.FR.05).
    expect(
      await set(
        profile({ stackLevel: 0 }, { chargingSchedulePeriod: [{ startPeriod: 0, limit: 8 }] }, 1),
      ),
    ).toEqual({
      status: 'Accepted',
    });
    expect(held.of('CS1')).toHaveLength(1);
  });

  it('1.6: replaces a profile with the same stack level and purpose on the connector', async () => {
    const p16 = (id: number, limit: number) => ({
      connectorId: 1,
      csChargingProfiles: {
        chargingProfileId: id,
        stackLevel: 2,
        chargingProfilePurpose: 'TxDefaultProfile',
        chargingProfileKind: 'Relative',
        chargingSchedule: {
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ startPeriod: 0, limit }],
        },
      },
    });
    expect(await set(p16(1, 16), AC, 'ocpp1.6')).toEqual({ status: 'Accepted' });
    expect(await set(p16(2, 12), AC, 'ocpp1.6')).toEqual({ status: 'Accepted' });
    expect(held.of('CS1').map((p) => p.id)).toEqual([2]);
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).get(1)).toBeCloseTo(kwOfA(12), 6);
  });

  it('follows the schedule: periods, the lookahead, the duration, validTo and recurrence', async () => {
    await set(
      profile(
        { validTo: new Date(NOW + 3_600_000).toISOString() },
        {
          duration: 1800,
          chargingSchedulePeriod: [
            { startPeriod: 0, limit: 16 },
            { startPeriod: 600, limit: 8 },
          ],
        },
      ),
    );
    const cap = (t: number) => held.evseCaps('CS1', AC, SESSIONS, t).get(1);
    expect(cap(NOW)).toBeCloseTo(kwOfA(16), 6);
    // A limit that goes down within the lookahead counts before it applies.
    expect(cap(NOW + 600_000 - CAP_LOOKAHEAD_MS + 1)).toBeCloseTo(kwOfA(8), 6);
    expect(cap(NOW + 600_000 - CAP_LOOKAHEAD_MS - 1)).toBeCloseTo(kwOfA(16), 6);
    expect(cap(NOW + 1_799_000)).toBeCloseTo(kwOfA(8), 6);
    expect(cap(NOW + 1_800_000)).toBeUndefined(); // K01.FR.11
    await set(
      profile(
        { id: 12, stackLevel: 1, chargingProfileKind: 'Recurring', recurrencyKind: 'Daily' },
        {
          startSchedule: new Date(NOW - 86_400_000).toISOString(),
          duration: 3600,
        },
      ),
    );
    expect(cap(NOW + 86_400_000 + 60_000)).toBeCloseTo(kwOfA(10), 6);
  });

  it('TxProfile overrules TxDefaultProfile, the higher stack level leads, W limits by numberPhases', async () => {
    await set(profile({ stackLevel: 3 }, {}, 0));
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW)).toEqual(
      new Map([
        [1, kwOfA(10)],
        [2, kwOfA(10)],
      ]),
    );
    await set(
      profile(
        { id: 20, chargingProfilePurpose: 'TxProfile', transactionId: 'T1' },
        { chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: 22080 }] },
      ),
    );
    // A TxProfile above the default still leads (TxProfile overrules TxDefaultProfile).
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).get(1)).toBeCloseTo(22.08, 6);
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).get(2)).toBeCloseTo(kwOfA(10), 6);
  });

  it('a transaction end removes its TxProfile; priority charging lifts the transaction limits (K21)', async () => {
    await set(profile({ chargingProfilePurpose: 'TxProfile', transactionId: 'T1' }));
    held.observeCall('CS1', 'NotifyPriorityCharging', { transactionId: 'T1', activated: true });
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).has(1)).toBe(false);
    held.observeCall('CS1', 'NotifyPriorityCharging', { transactionId: 'T1', activated: false });
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).has(1)).toBe(true);
    held.observeCall('CS1', 'TransactionEvent', {
      eventType: 'Ended',
      transactionInfo: { transactionId: 'T1' },
    });
    expect(held.of('CS1')).toEqual([]);
  });

  it('security review M2: a station cannot fill the memory with priority charging notices', async () => {
    await set(profile({ chargingProfilePurpose: 'TxProfile', transactionId: 'T1' }));
    const notify = (transactionId: string): void => {
      held.observeCall('CS1', 'NotifyPriorityCharging', { transactionId, activated: true });
    };
    const lifted = (): boolean => !held.evseCaps('CS1', AC, SESSIONS, NOW).has(1);
    notify('T1');
    for (let i = 0; i < MAX_PROFILES_PER_MEMBER; i++) notify('x'.repeat(100) + String(i));
    expect(lifted()).toBe(true); // longer than OCPP allows: ignored
    for (let i = 0; i < MAX_PROFILES_PER_MEMBER; i++) notify(`other-${String(i)}`);
    expect(lifted()).toBe(false); // the oldest made room
    notify('T1');
    expect(lifted()).toBe(true);
  });

  it('clears by K10: a held id or the Tx purposes whatever the station says, other clears after the station', async () => {
    await set(profile({}, {}, 1));
    await set(profile({ id: 12, stackLevel: 1 }, {}, 2));
    expect(
      held.clearPlan('CS1', clearRequest(false, { chargingProfileId: 11 })).afterStation('Unknown'),
    ).toBe(1);
    expect(held.of('CS1').map((p) => p.id)).toEqual([12]);
    expect(
      held
        .clearPlan(
          'CS1',
          clearRequest(false, { chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' } }),
        )
        .afterStation('Accepted'),
    ).toBe(0);
    // An id no one holds: the station answers Unknown, then the criteria apply (K10.FR.04).
    const byId = held.clearPlan(
      'CS1',
      clearRequest(false, { chargingProfileId: 99, chargingProfileCriteria: { evseId: 2 } }),
    );
    expect(byId.afterStation('Accepted')).toBe(0);
    expect(byId.afterStation('Unknown')).toBe(1);
    expect(held.of('CS1')).toEqual([]);
  });

  it('reports the held profiles for GetChargingProfiles by its criteria (K09)', async () => {
    await set(profile({}, {}, 0));
    const reports = held.reports('CS1', { requestId: 5, chargingProfile: {} });
    expect(reports).toEqual([
      {
        chargingLimitSource: 'CSO',
        evseId: 0,
        chargingProfile: [profile({}, {}, 0)['chargingProfile']],
      },
    ]);
    expect(
      held.reports('CS1', { requestId: 5, chargingProfile: { chargingLimitSource: ['EMS'] } }),
    ).toEqual([]);
    expect(held.reports('CS1', { requestId: 5, evseId: 1, chargingProfile: {} })).toEqual([]);
  });

  it('holds only the members that held profiles while the stored list is unreadable, until the CSMS writes each (review M5)', async () => {
    await set(profile());
    await held.set('CS2', 'ocpp2.1', profile({ id: 31 }), AC, SESSIONS);
    expect(JSON.parse(store.values.get(CSMS_TX_MEMBERS_KEY) ?? '[]')).toEqual(['CS1', 'CS2']);
    store.values.set(CSMS_TX_PROFILES_KEY, '{"not":"a list"');
    const broken = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await broken.load();
    expect(broken.problem()).toContain('CS1, CS2');
    const zero = new Map([
      [1, 0],
      [2, 0],
    ]);
    expect(broken.evseCaps('CS1', AC, SESSIONS, NOW)).toEqual(zero);
    expect(broken.evseCaps('CS3', AC, SESSIONS, NOW)).toEqual(new Map());
    // A write for CS2 releases CS2 only; CS1 stays held, also over another restart.
    await broken.set('CS2', 'ocpp2.1', profile({ id: 32 }), AC, SESSIONS);
    expect(broken.evseCaps('CS1', AC, SESSIONS, NOW)).toEqual(zero);
    expect(broken.evseCaps('CS2', AC, SESSIONS, NOW).get(1)).toBe(kwOfA(10));
    const again = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await again.load();
    expect(again.evseCaps('CS1', AC, SESSIONS, NOW)).toEqual(zero);
    expect(again.evseCaps('CS2', AC, SESSIONS, NOW).get(1)).toBe(kwOfA(10));
  });

  it('holds every member when neither the list nor the member marker reads (fail closed)', async () => {
    store.values.set(CSMS_TX_PROFILES_KEY, '[{');
    const broken = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await broken.load();
    expect(broken.problem()).toContain('every member');
    expect(broken.evseCaps('CS9', AC, SESSIONS, NOW).get(1)).toBe(0);
  });

  it('hands the held profiles back to a member the controller no longer limits', async () => {
    await set(profile({}, {}, 0));
    const sent: Record<string, unknown>[] = [];
    await held.handBack('CS1', 'ocpp2.1', SESSIONS, (_a, p) => {
      sent.push(p);
      return Promise.resolve({ status: 'Accepted' });
    });
    expect(sent).toEqual([profile({}, {}, 0)]);
    expect(held.of('CS1')).toEqual([]);
  });
});

describe('a member with AC and DC EVSEs (review M2)', () => {
  const MIXED: MemberCircuit = {
    voltageV: 230,
    phases: 3,
    evses: [
      { evseNumber: 1, kind: 'ac' },
      { evseNumber: 2, kind: 'dc' },
    ],
  };

  it('applies an A limit on the AC EVSE to that EVSE only, never zeroing the DC one', async () => {
    expect(await held.set('CS1', 'ocpp2.1', profile({}, {}, 1), MIXED, SESSIONS)).toEqual({
      status: 'Accepted',
    });
    expect(held.evseCaps('CS1', MIXED, SESSIONS, NOW)).toEqual(new Map([[1, kwOfA(10)]]));
    // An A limit on every EVSE (EVSE 0) cannot be enforced on the DC one: refused.
    expect(
      await held.set('CS1', 'ocpp2.1', profile({ id: 12, stackLevel: 1 }, {}, 0), MIXED, SESSIONS),
    ).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'UnsupportedRateUnit' },
    });
  });
});

describe('relative schedules after a restart (review M3)', () => {
  const relative = profile(
    { chargingProfileKind: 'Relative' },
    {
      startSchedule: undefined,
      chargingSchedulePeriod: [
        { startPeriod: 0, limit: 10 },
        { startPeriod: 600, limit: 16 },
        { startPeriod: 1200, limit: 6 },
      ],
    },
  );
  const start = NOW - 60_000;
  const at = start + 700_000;
  // After a restart the zone state first sees the session mid-way, a moment ago.
  const midWay: MemberSession[] = [
    { evseNumber: 1, transactionId: 'T1', startedAtMs: at - 5_000, startSeen: false },
  ];

  it('counts a relative schedule from the stored transaction start, not the late sighting', async () => {
    expect(await set(relative)).toEqual({ status: 'Accepted' });
    const restarted = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await restarted.load();
    // 700 s after the real start: the 16 A period (the late sighting would give 10 A).
    expect(restarted.evseCaps('CS1', AC, midWay, at).get(1)).toBeCloseTo(kwOfA(16), 6);
  });

  it('counts the lowest remaining period when the start is unknown', async () => {
    expect(await set(relative)).toEqual({ status: 'Accepted' });
    store.values.delete(CSMS_TX_STARTS_KEY);
    const restarted = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await restarted.load();
    expect(restarted.evseCaps('CS1', AC, midWay, at).get(1)).toBeCloseTo(kwOfA(6), 6);
  });
});

describe('a held profile that no longer reads (security check)', () => {
  it('holds a session on an EVSE missing from the configuration when an EVSE 0 profile fails to read', async () => {
    expect(await set(profile({}, {}, 0))).toEqual({ status: 'Accepted' });
    // The configuration now lists a DC EVSE 1 (the A limit no longer reads) and no EVSE 3.
    const changed: MemberCircuit = {
      voltageV: 230,
      phases: 3,
      evses: [{ evseNumber: 1, kind: 'dc' }],
    };
    const sessions: MemberSession[] = [
      { evseNumber: 1, transactionId: 'T1', startedAtMs: NOW },
      { evseNumber: 3, transactionId: 'T3', startedAtMs: NOW },
    ];
    expect(held.evseCaps('CS1', changed, sessions, NOW)).toEqual(
      new Map([
        [1, 0],
        [3, 0],
      ]),
    );
  });

  it('holds the EVSE of a profile whose EVSE left the configuration', async () => {
    expect(await set(profile({}, {}, 2))).toEqual({ status: 'Accepted' });
    const without: MemberCircuit = {
      voltageV: 230,
      phases: 3,
      evses: [{ evseNumber: 1, kind: 'ac' }],
    };
    expect(held.evseCaps('CS1', without, SESSIONS, NOW).get(2)).toBe(0);
  });
});

describe('a forwarded start profile (review M1)', () => {
  const startProfile = {
    id: 70,
    stackLevel: 0,
    chargingProfilePurpose: 'TxProfile',
    chargingProfileKind: 'Relative',
    chargingSchedule: [
      { id: 1, chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit: 3000 }] },
    ],
  };

  it('2.x: holds the RequestStartTransaction profile for its transaction below a higher TxDefault', async () => {
    await set(
      profile({ stackLevel: 0 }, { chargingSchedulePeriod: [{ startPeriod: 0, limit: 16 }] }, 0),
    );
    held.startAccepted('CS1', 'ocpp2.1', {
      remoteStartId: 9,
      evseId: 1,
      chargingProfile: startProfile,
    });
    held.observeCall('CS1', 'TransactionEvent', {
      eventType: 'Started',
      transactionInfo: { transactionId: 'T1', remoteStartId: 9 },
      evse: { id: 1 },
    });
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).get(1)).toBeCloseTo(3, 6);
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).get(2)).toBeCloseTo(kwOfA(16), 6);
    expect(held.of('CS1').find((p) => p.id === 70)?.transactionId).toBe('T1');
  });

  it('1.6: holds the RemoteStartTransaction profile once the transaction has its id', () => {
    held.startAccepted('CS1', 'ocpp1.6', {
      connectorId: 1,
      idTag: 'TAG1',
      chargingProfile: {
        chargingProfileId: 71,
        stackLevel: 0,
        chargingProfilePurpose: 'TxProfile',
        chargingProfileKind: 'Relative',
        chargingSchedule: {
          chargingRateUnit: 'A',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: 8 }],
        },
      },
    });
    held.observeCall('CS1', 'StartTransaction', { connectorId: 1, idTag: 'TAG1' });
    const pending: MemberSession[] = [
      { evseNumber: 1, transactionId: 'pending:1', startedAtMs: NOW },
    ];
    expect(held.evseCaps('CS1', AC, pending, NOW).size).toBe(0);
    const started: MemberSession[] = [{ evseNumber: 1, transactionId: '42', startedAtMs: NOW }];
    expect(held.evseCaps('CS1', AC, started, NOW).get(1)).toBeCloseTo(kwOfA(8), 6);
  });
});

describe('a clear by an id the controller does not hold (review L2)', () => {
  it('goes to the station even with a Tx purpose, which may hold that id (K10.FR.03)', async () => {
    await set(profile());
    const plan = held.clearPlan(
      'CS1',
      clearRequest(false, {
        chargingProfileId: 99,
        chargingProfileCriteria: { chargingProfilePurpose: 'TxDefaultProfile' },
      }),
    );
    expect(held.of('CS1')).toHaveLength(1);
    // The station held id 99: K10.FR.03, the held profile stays.
    expect(plan.afterStation('Accepted')).toBe(0);
  });
});

describe('a refused hand-back (review L5)', () => {
  it('keeps the profile for another try, hands it back on an Accepted, drops it after the last try', async () => {
    await set(profile({}, {}, 0));
    const replies = ['Rejected', 'Accepted'];
    const left = await held.handBack('CS1', 'ocpp2.1', SESSIONS, () =>
      Promise.resolve({ status: replies.shift() }),
    );
    expect(left).toBe(true);
    expect(held.of('CS1')).toHaveLength(1);
    expect(
      await held.handBack('CS1', 'ocpp2.1', SESSIONS, () =>
        Promise.resolve({ status: replies.shift() }),
      ),
    ).toBe(false);
    expect(held.of('CS1')).toEqual([]);
    await set(profile({ id: 12 }, {}, 0));
    for (let i = 1; i < HAND_BACK_ATTEMPTS; i++) {
      await held.handBack('CS1', 'ocpp2.1', SESSIONS, () => Promise.reject(new Error('timeout')));
      expect(held.of('CS1')).toHaveLength(1);
    }
    await held.handBack('CS1', 'ocpp2.1', SESSIONS, () => Promise.reject(new Error('timeout')));
    expect(held.of('CS1')).toEqual([]);
  });
});

describe('a new transaction on the EVSE (review L6)', () => {
  it('removes the held TxProfile of the transaction it replaced', async () => {
    await set(profile({ chargingProfilePurpose: 'TxProfile', transactionId: 'T1' }));
    held.observeCall('CS1', 'TransactionEvent', {
      eventType: 'Updated',
      transactionInfo: { transactionId: 'T1' },
      evse: { id: 1 },
    });
    expect(held.of('CS1')).toHaveLength(1);
    held.observeCall('CS1', 'TransactionEvent', {
      eventType: 'Started',
      transactionInfo: { transactionId: 'T5' },
      evse: { id: 1 },
    });
    expect(held.of('CS1')).toEqual([]);
  });
});

describe('validity, expiry and offline duration (review Info)', () => {
  it('purges a held profile once it can never apply again', async () => {
    await set(profile({ validTo: new Date(NOW + 1_000).toISOString() }));
    await set(profile({ id: 12, stackLevel: 1 }, { duration: 60 }));
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW + 2_000).get(1)).toBeCloseTo(kwOfA(10), 6);
    expect(held.of('CS1').map((p) => p.id)).toEqual([12]);
    held.evseCaps('CS1', AC, SESSIONS, NOW + 61_000);
    expect(held.of('CS1')).toEqual([]);
  });

  it('refuses a duplicate stack level only while the two are valid at the same time (K01.FR.06)', async () => {
    const at = (from: number, to: number) => ({
      validFrom: new Date(from).toISOString(),
      validTo: new Date(to).toISOString(),
    });
    expect(await set(profile({ ...at(NOW, NOW + 3_600_000) }))).toEqual({ status: 'Accepted' });
    expect(await set(profile({ id: 12, ...at(NOW + 3_600_000, NOW + 7_200_000) }))).toEqual({
      status: 'Accepted',
    });
    expect(await set(profile({ id: 13, ...at(NOW + 1_800_000, NOW + 5_400_000) }))).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'DuplicateProfile' },
    });
  });

  it('skips a profile while the member is offline past its maxOfflineDuration, and drops it with invalidAfterOfflineDuration', async () => {
    await set(profile({ maxOfflineDuration: 60 }));
    await set(
      profile(
        { id: 12, stackLevel: 1, maxOfflineDuration: 60, invalidAfterOfflineDuration: true },
        {},
        2,
      ),
    );
    const offline = NOW - 120_000;
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW, NOW - 30_000).size).toBe(2);
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW, offline).size).toBe(0);
    expect(held.of('CS1').map((p) => p.id)).toEqual([11]);
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW, null).get(1)).toBeCloseTo(kwOfA(10), 6);
  });
});

describe('validTo within the lookahead (review Info)', () => {
  it('never counts a period that starts after validTo', async () => {
    await set(
      profile(
        { validTo: new Date(NOW + 10_000).toISOString() },
        {
          chargingSchedulePeriod: [
            { startPeriod: 0, limit: 16 },
            { startPeriod: 20, limit: 6 },
          ],
        },
      ),
    );
    expect(held.evseCaps('CS1', AC, SESSIONS, NOW).get(1)).toBeCloseTo(kwOfA(16), 6);
  });
});
