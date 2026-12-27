// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { clearedBy, clearRemovesLimit, clearRequest, type StationProfile } from './clear-effect.js';

const IDS = (id: number): boolean => new Set([1_000_000_000]).has(id);
const OURS: StationProfile = {
  id: 1_000_000_000,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: 1,
  evse: 0,
};
const FOREIGN_MAX: StationProfile = {
  id: 77,
  purpose: 'ChargingStationMaxProfile',
  stackLevel: 9,
  evse: 0,
};
const TX: StationProfile = { id: 5, purpose: 'TxProfile', stackLevel: 0, evse: 1 };
const LOCAL_GEN: StationProfile = { id: 8, purpose: 'LocalGeneration', stackLevel: 3, evse: 0 };
const ALL = [OURS, FOREIGN_MAX, TX, LOCAL_GEN];

const req2x = (payload: Record<string, unknown>) => clearRequest(false, payload);
const req16 = (payload: Record<string, unknown>) => clearRequest(true, payload);

describe('clearedBy (OCPP 2.1 K10)', () => {
  it('K10.FR.03: an id that exists clears that profile only', () => {
    expect(clearedBy(req2x({ chargingProfileId: 77 }), ALL)).toEqual([FOREIGN_MAX]);
  });

  it('K10.FR.04: an id no profile has clears by the criteria, as a logical AND (review R2-H1)', () => {
    const req = req2x({
      chargingProfileId: 424242,
      chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
    });
    expect(clearedBy(req, ALL)).toEqual([OURS, FOREIGN_MAX]);
    const and = req2x({
      chargingProfileCriteria: {
        chargingProfilePurpose: 'ChargingStationMaxProfile',
        stackLevel: 9,
      },
    });
    expect(clearedBy(and, ALL)).toEqual([FOREIGN_MAX]);
    expect(clearedBy(req2x({ chargingProfileCriteria: { evseId: 1 } }), ALL)).toEqual([TX]);
  });

  it('K10.FR.04, FR.08, FR.09: LocalGeneration is never cleared, by criteria or by id', () => {
    expect(clearedBy(req2x({ chargingProfileId: 8 }), ALL)).toEqual([]);
    expect(
      clearedBy(
        req2x({ chargingProfileCriteria: { chargingProfilePurpose: 'LocalGeneration' } }),
        ALL,
      ),
    ).toEqual([]);
    expect(clearedBy(req2x({ chargingProfileCriteria: { stackLevel: 3 } }), ALL)).toEqual([]);
  });

  it('1.6: id, else connector, purpose and stack level', () => {
    const v16 = [{ ...OURS, purpose: 'ChargePointMaxProfile' }, TX];
    expect(clearedBy(req16({ id: 5 }), v16)).toEqual([TX]);
    expect(
      clearedBy(req16({ id: 9, chargingProfilePurpose: 'ChargePointMaxProfile' }), v16),
    ).toEqual([v16[0]]);
    expect(clearedBy(req16({ connectorId: 1 }), v16)).toEqual([TX]);
  });
});

describe('clearRemovesLimit (U10, fail closed)', () => {
  it('a clear by the controller id or by criteria matching its limit removes it', () => {
    expect(clearRemovesLimit(req2x({ chargingProfileId: 1_000_000_000 }), IDS, 1)).toBe(true);
    expect(clearRemovesLimit(req2x({}), IDS, 1)).toBe(true);
    expect(
      clearRemovesLimit(
        req2x({ chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' } }),
        IDS,
        1,
      ),
    ).toBe(true);
  });

  it('review R2-H1: an unknown id plus criteria matching the limit removes it, 2.x and 1.6', () => {
    expect(
      clearRemovesLimit(
        req2x({
          chargingProfileId: 424242,
          chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
        }),
        IDS,
        1,
      ),
    ).toBe(true);
    expect(
      clearRemovesLimit(
        req16({ id: 424242, chargingProfilePurpose: 'ChargePointMaxProfile' }),
        IDS,
        1,
      ),
    ).toBe(true);
  });

  it('a clear whose criteria exclude the limit leaves it', () => {
    for (const criteria of [
      { chargingProfilePurpose: 'TxProfile' },
      { chargingProfilePurpose: 'LocalGeneration' },
      { stackLevel: 2 },
      { evseId: 1 },
    ]) {
      expect(
        clearRemovesLimit(
          req2x({ chargingProfileId: 5, chargingProfileCriteria: criteria }),
          IDS,
          1,
        ),
      ).toBe(false);
    }
    expect(clearRemovesLimit(req16({ connectorId: 1 }), IDS, 1)).toBe(false);
  });

  it('a field in a form the schema does not give counts as matching', () => {
    expect(clearRemovesLimit(req2x({ chargingProfileId: '7' }), IDS, 1)).toBe(true);
    expect(clearRemovesLimit(req2x({ chargingProfileCriteria: { stackLevel: '2' } }), IDS, 1)).toBe(
      true,
    );
    expect(
      clearRemovesLimit(
        req2x({ chargingProfileCriteria: { chargingProfilePurpose: 'txprofile' } }),
        IDS,
        1,
      ),
    ).toBe(true);
  });

  it('redesign U10: the limit is at the member top stack level; an unknown level matches any', () => {
    const at = (stackLevel: number) =>
      req2x({
        chargingProfileCriteria: {
          chargingProfilePurpose: 'ChargingStationMaxProfile',
          stackLevel,
        },
      });
    expect(clearRemovesLimit(at(4), IDS, 4)).toBe(true);
    expect(clearRemovesLimit(at(1), IDS, 4)).toBe(false);
    expect(clearRemovesLimit(at(1), IDS, null)).toBe(true);
    expect(clearRemovesLimit(at(9), IDS, null)).toBe(true);
    expect(clearRemovesLimit(req16({ stackLevel: 3 }), IDS, 3)).toBe(true);
    expect(clearRemovesLimit(req16({ stackLevel: 2 }), IDS, 3)).toBe(false);
  });
});
