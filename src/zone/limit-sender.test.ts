// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The station limit in the member's version (redesign Task 13, F36, decision 5): an OCPP 1.6
// member gets its ChargePointMaxProfile at its ChargeProfileMaxStackLevel.

import { describe, expect, it } from 'vitest';
import { buildLoadManagementProfile } from '@evtivity/load-rules/load-management-profiles';
import { sendStationLimit } from './limit-sender.js';

describe('sendStationLimit at the top stack level (F36)', () => {
  it('maps a 2.1 station maximum at level 3 to a 1.6 ChargePointMaxProfile at level 3', async () => {
    const sent: Record<string, unknown>[] = [];
    const base = buildLoadManagementProfile(7000, new Date(0));
    const payload = {
      ...base,
      chargingProfile: { ...(base['chargingProfile'] as Record<string, unknown>), stackLevel: 3 },
    };
    const reply = await sendStationLimit(
      (_id, _action, body) => {
        sent.push(body);
        return Promise.resolve({ status: 'Accepted' });
      },
      'CS1',
      'ocpp1.6',
      payload,
    );
    expect(reply).toBe('accepted');
    expect(sent[0]).toMatchObject({
      connectorId: 0,
      csChargingProfiles: { chargingProfilePurpose: 'ChargePointMaxProfile', stackLevel: 3 },
    });
  });
});
