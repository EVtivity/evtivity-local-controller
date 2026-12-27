// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Forwarded CSMS station maximums as caps of a member (redesign plan 2026-12-20, Task 6, U14,
// F12, F22, F33).

import { beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { clearRequest } from './clear-effect.js';
import {
  CAP_LOOKAHEAD_MS,
  CSMS_STATION_CAP_MEMBERS_KEY,
  CSMS_STATION_CAPS_KEY,
  CSMS_TX_MEMBERS_KEY,
  MAX_PROFILES_PER_MEMBER,
  CsmsTxProfiles,
  type MemberCircuit,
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

const NOW = Date.parse('2026-12-20T10:00:00Z');
const AC: MemberCircuit = {
  voltageV: 230,
  phases: 3,
  evses: [
    { evseNumber: 1, kind: 'ac' },
    { evseNumber: 2, kind: 'ac' },
  ],
};

function stationMax(
  id: number,
  periods: { startPeriod: number; limit: number }[],
  extra: Record<string, unknown> = {},
  unit = 'W',
): Record<string, unknown> {
  return {
    evseId: 0,
    chargingProfile: {
      id,
      stackLevel: 0,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          startSchedule: new Date(NOW).toISOString(),
          chargingRateUnit: unit,
          chargingSchedulePeriod: periods,
        },
      ],
      ...extra,
    },
  };
}

let store: Store;
let held: CsmsTxProfiles;

beforeEach(async () => {
  store = new Store();
  held = new CsmsTxProfiles({ store, logger: memoryLogger().logger, onChange: () => undefined });
  await held.load();
});

describe('CSMS station maximums as member caps (redesign Task 6, U14)', () => {
  it('F12: a forwarded station maximum caps the member from before the forward, and a refusal removes it', async () => {
    expect(held.stationCapKw('CS1', AC, NOW)).toBeNull();
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(7);
    expect(store.values.get(CSMS_STATION_CAPS_KEY)).toContain('"id":5');
    held.stationMaxReply('CS1', 5, 'Rejected');
    expect(held.stationCapKw('CS1', AC, NOW)).toBeNull();
  });

  it('F12: a lost reply keeps the cap; an Accepted one keeps it too', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    held.stationMaxReply('CS1', 5, 'timeout');
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(7);
    held.stationMaxReply('CS1', 5, 'Accepted');
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(7);
  });

  it('a profile with the same id replaces the earlier cap (K01.FR.05); the lowest cap counts', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 9000 }]));
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(9);
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(6, [{ startPeriod: 0, limit: 4000 }]));
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(4);
  });

  it('security review L1: a refused replacement leaves the cap the station still holds', async () => {
    const send = (limit: number) =>
      held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit }]));
    await send(4000);
    held.stationMaxReply('CS1', 5, 'Accepted');
    for (const status of ['Rejected', 'error'] as const) {
      await send(6000);
      expect(held.stationCapKw('CS1', AC, NOW)).toBe(4);
      held.stationMaxReply('CS1', 5, status);
      expect(held.stationCapKw('CS1', AC, NOW)).toBe(4);
    }
    // Not answered: either may be in force, so the lower one counts.
    await send(6000);
    held.stationMaxReply('CS1', 5, 'timeout');
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(4);
    await send(8000);
    held.stationMaxReply('CS1', 5, 'Accepted');
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(8);
  });

  it('keeps a replacement that waits for its answer when the cap it replaces expires', async () => {
    const send = (limit: number, extra = {}) =>
      held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit }], extra));
    await send(4000, { validTo: new Date(NOW + 60_000).toISOString() });
    held.stationMaxReply('CS1', 5, 'Accepted');
    await send(6000);
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(4);
    expect(held.stationCapKw('CS1', AC, NOW + 120_000)).toBe(6);
    expect(held.stationCapKw('CS1', AC, NOW + 120_000)).toBe(6);
  });

  it('security review L2: a member has at most MAX_PROFILES_PER_MEMBER station maximums', async () => {
    const send = (id: number) =>
      held.stationMaxSent('CS1', 'ocpp2.1', stationMax(id, [{ startPeriod: 0, limit: 7000 }]));
    for (let id = 1; id <= MAX_PROFILES_PER_MEMBER; id++) await send(id);
    await expect(send(MAX_PROFILES_PER_MEMBER + 1)).rejects.toThrow('too many');
    await send(1);
  });

  it('counts a lowered period from CAP_LOOKAHEAD_MS before it starts', async () => {
    const startS = 600;
    await held.stationMaxSent(
      'CS1',
      'ocpp2.1',
      stationMax(5, [
        { startPeriod: 0, limit: 11000 },
        { startPeriod: startS, limit: 3000 },
      ]),
    );
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(11);
    expect(held.stationCapKw('CS1', AC, NOW + startS * 1000 - CAP_LOOKAHEAD_MS + 1)).toBe(3);
  });

  it('converts an A limit by the member circuit', async () => {
    await held.stationMaxSent(
      'CS1',
      'ocpp2.1',
      stationMax(5, [{ startPeriod: 0, limit: 16 }], {}, 'A'),
    );
    expect(held.stationCapKw('CS1', AC, NOW)).toBeCloseTo((16 * 230 * 3) / 1000);
  });

  it('F33: a schedule the controller cannot evaluate caps the member at 0 kW', async () => {
    await held.stationMaxSent(
      'CS1',
      'ocpp2.1',
      stationMax(5, [{ startPeriod: 0, limit: 7000 }], { chargingProfileKind: 'Dynamic' }),
    );
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(0);
  });

  it('a forwarded clear the station accepted removes the caps it matches (K10)', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(6, [{ startPeriod: 0, limit: 4000 }]));
    held.stationClearReply('CS1', clearRequest(false, { chargingProfileId: 6 }), 'Accepted');
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(7);
    held.stationClearReply(
      'CS1',
      clearRequest(false, {
        chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
      }),
      'Unknown',
    );
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(7);
    held.stationClearReply(
      'CS1',
      clearRequest(false, {
        chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
      }),
      'Accepted',
    );
    expect(held.stationCapKw('CS1', AC, NOW)).toBeNull();
  });

  it('an expired cap ends (validTo)', async () => {
    await held.stationMaxSent(
      'CS1',
      'ocpp2.1',
      stationMax(5, [{ startPeriod: 0, limit: 7000 }], {
        validTo: new Date(NOW + 60_000).toISOString(),
      }),
    );
    expect(held.stationCapKw('CS1', AC, NOW)).toBe(7);
    expect(held.stationCapKw('CS1', AC, NOW + 61_000)).toBeNull();
  });

  it('F24: a failed write throws and records no cap', async () => {
    store.fail = true;
    await expect(
      held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }])),
    ).rejects.toThrow();
    store.fail = false;
    expect(held.stationCapKw('CS1', AC, NOW)).toBeNull();
  });

  it('caps survive a restart', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    const again = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await again.load();
    expect(again.stationCapKw('CS1', AC, NOW)).toBe(7);
  });

  it('F22: an unreadable cap list holds the marked members at 0 kW until the CSMS writes again', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    store.values.set(CSMS_STATION_CAPS_KEY, '{broken');
    const again = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await again.load();
    expect(again.stationCapKw('CS1', AC, NOW)).toBe(0);
    expect(again.stationCapKw('CS2', AC, NOW)).toBeNull();
    expect(again.problem()).not.toBeNull();
  });

  const reload = async (): Promise<CsmsTxProfiles> => {
    const again = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
    });
    await again.load();
    return again;
  };

  it('security M1: a failed write keeps a lost member held (the release waits for the write)', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    store.values.set(CSMS_STATION_CAPS_KEY, '{broken');
    const again = await reload();
    store.fail = true;
    await expect(
      again.stationMaxSent('CS1', 'ocpp2.1', stationMax(6, [{ startPeriod: 0, limit: 9000 }])),
    ).rejects.toThrow();
    expect(again.stationCapKw('CS1', AC, NOW)).toBe(0);
    store.fail = false;
    await again.stationMaxSent('CS1', 'ocpp2.1', stationMax(6, [{ startPeriod: 0, limit: 9000 }]));
    expect(again.stationCapKw('CS1', AC, NOW)).toBe(9);
  });

  it('security M2: lost caps hold their members even when other members lost their Tx profiles', async () => {
    await held.set(
      'CS1',
      'ocpp2.1',
      {
        evseId: 1,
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
            },
          ],
        },
      },
      AC,
      [{ evseNumber: 1, transactionId: 'T1', startedAtMs: NOW }],
    );
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    // CS2 lost its Tx profiles in an earlier unreadable list (still marked, none held).
    store.values.set(CSMS_TX_MEMBERS_KEY, JSON.stringify(['CS1', 'CS2']));
    store.values.set(CSMS_STATION_CAPS_KEY, '{broken');
    const again = await reload();
    expect(again.stationCapKw('CS1', AC, NOW)).toBe(0);
    expect(again.stationCapKw('CS3', AC, NOW)).toBeNull();
  });

  it('security M2: an unreadable cap member marker holds every member until each gets a new station maximum', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    store.values.set(CSMS_STATION_CAPS_KEY, '{broken');
    store.values.set(CSMS_STATION_CAP_MEMBERS_KEY, '{broken');
    const again = await reload();
    expect(again.stationCapKw('CS7', AC, NOW)).toBe(0);
  });

  it('security M1: the lost cap state is stored, so a write and a restart never fail open', async () => {
    await held.stationMaxSent('CS1', 'ocpp2.1', stationMax(5, [{ startPeriod: 0, limit: 7000 }]));
    store.values.set(CSMS_STATION_CAPS_KEY, '{broken');
    const again = await reload();
    await again.stationMaxSent('CS2', 'ocpp2.1', stationMax(6, [{ startPeriod: 0, limit: 9000 }]));
    const third = await reload();
    expect(third.stationCapKw('CS1', AC, NOW)).toBe(0);
    expect(third.stationCapKw('CS2', AC, NOW)).toBe(9);
  });

  it('review L3: a cap records the controller clock, not the system clock', async () => {
    const clocked = new CsmsTxProfiles({
      store,
      logger: memoryLogger().logger,
      onChange: () => undefined,
      now: () => 123_456,
    });
    await clocked.load();
    await clocked.stationMaxSent(
      'CS1',
      'ocpp2.1',
      stationMax(5, [{ startPeriod: 0, limit: 7000 }]),
    );
    const row = JSON.parse(store.values.get(CSMS_STATION_CAPS_KEY) ?? '{}') as {
      caps: { atMs: number }[];
    };
    expect(row.caps[0]?.atMs).toBe(123_456);
  });
});
