// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { PROFILE_REPORT_TIMEOUT_MS, ProfileReports } from './profile-reports.js';

const profile = (id: number, stackLevel = 1) => ({
  id,
  stackLevel,
  chargingProfilePurpose: 'ChargingStationMaxProfile',
  chargingProfileKind: 'Absolute',
  chargingSchedule: [],
});

function setup(status = 'Accepted') {
  const scheduler = new ManualScheduler(0);
  const reports = new ProfileReports(scheduler);
  const requests: Record<string, unknown>[] = [];
  const read = reports.read('CS1', 'ChargingStationMaxProfile', (_action, payload) => {
    requests.push(payload);
    return Promise.resolve({ status });
  });
  const requestId = (): unknown => requests[0]?.['requestId'];
  return { scheduler, reports, read, requestId };
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('the controller reads of member profiles (U11)', () => {
  it('collects every ReportChargingProfiles of its request until tbc is not set', async () => {
    const { reports, read, requestId } = setup();
    await tick();
    expect(
      reports.take('CS1', {
        requestId: requestId(),
        chargingLimitSource: 'CSO',
        evseId: 0,
        tbc: true,
        chargingProfile: [profile(1)],
      }),
    ).toBe(true);
    expect(
      reports.take('CS1', {
        requestId: requestId(),
        chargingLimitSource: 'EMS',
        evseId: 0,
        chargingProfile: [profile(77, 3)],
      }),
    ).toBe(true);
    expect(await read).toMatchObject([
      { id: 1, purpose: 'ChargingStationMaxProfile', stackLevel: 1, evse: 0 },
      { id: 77, purpose: 'ChargingStationMaxProfile', stackLevel: 3, evse: 0 },
    ]);
  });

  it('leaves a report of another request, or another station, to the CSMS', async () => {
    const { reports, requestId } = setup();
    await tick();
    const other = { evseId: 0, chargingProfile: [profile(1)], chargingLimitSource: 'CSO' };
    expect(reports.take('CS1', { ...other, requestId: 1 })).toBe(false);
    expect(reports.take('CS2', { ...other, requestId: requestId() })).toBe(false);
  });

  it('NoProfiles reads as none; a refusal, a malformed report and a timeout fail the read', async () => {
    expect(await setup('NoProfiles').read).toEqual([]);
    await expect(setup('Rejected').read).rejects.toThrow('GetChargingProfiles Rejected');
    const bad = setup();
    await tick();
    bad.reports.take('CS1', {
      requestId: bad.requestId(),
      evseId: 0,
      chargingProfile: [{ id: 'x' }],
    });
    await expect(bad.read).rejects.toThrow('cannot read');
    const late = setup();
    await tick();
    late.scheduler.advance(PROFILE_REPORT_TIMEOUT_MS);
    await expect(late.read).rejects.toThrow('in time');
  });
});
