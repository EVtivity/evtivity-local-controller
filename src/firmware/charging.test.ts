// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { chargingMembers, statusInUse } from './charging.js';

const rows = (
  ...items: [string, Record<string, unknown> | string][]
): { action: string; payload: string }[] =>
  items.map(([action, body]) => ({
    action,
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  }));

describe('U2 chargingMembers (safety spec 10.7)', () => {
  it('counts a member with a session the LC saw start and not end', async () => {
    expect(
      await chargingMembers({
        members: () => ['CS01', 'CS02'],
        sessions: (id) => (id === 'CS01' ? [{}] : []),
        statuses: () => Promise.resolve([]),
        connected: () => false,
      }),
    ).toEqual(['CS01']);
  });

  it('counts a member whose stored status is in use, after a restart with no session known', async () => {
    const stored: Record<string, { action: string; payload: string }[]> = {
      CS01: rows(['StatusNotification', { connectorStatus: 'Occupied', evseId: 1 }]),
      CS02: rows(['StatusNotification', { connectorStatus: 'Available', evseId: 1 }]),
      CS16: rows(['StatusNotification', { connectorId: 1, status: 'SuspendedEV' }]),
      CS17: rows(['StatusNotification', { connectorId: 1, status: 'Available' }]),
      CS18: rows([
        'NotifyEvent',
        { eventData: [{ actualValue: 'Occupied', component: { name: 'Connector' } }] },
      ]),
    };
    expect(
      await chargingMembers({
        members: () => Object.keys(stored),
        sessions: () => [],
        statuses: (id) => Promise.resolve(stored[id] ?? []),
        connected: () => true,
      }),
    ).toEqual(['CS01', 'CS16', 'CS18']);
  });

  it('fails closed: an unreadable status or a failed read counts as charging', async () => {
    expect(statusInUse('StatusNotification', 'not json')).toBe(true);
    expect(statusInUse('StatusNotification', '{}')).toBe(true);
    expect(statusInUse('NotifyEvent', '{"eventData":[]}')).toBe(true);
    expect(
      await chargingMembers({
        members: () => ['CS01'],
        sessions: () => [],
        statuses: () => Promise.reject(new Error('store down')),
        connected: () => true,
      }),
    ).toEqual(['CS01']);
  });

  it('L10 counts a connected member with no stored status as charging; a disconnected one as idle', async () => {
    expect(
      await chargingMembers({
        members: () => ['CS01', 'CS02'],
        sessions: () => [],
        statuses: () => Promise.resolve([]),
        connected: (id) => id === 'CS01',
      }),
    ).toEqual(['CS01']);
  });

  it('1.6 in-use statuses are Preparing, Charging, SuspendedEV, SuspendedEVSE and Finishing', () => {
    for (const status of ['Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Finishing']) {
      expect(statusInUse('StatusNotification', JSON.stringify({ status }))).toBe(true);
    }
    for (const status of ['Available', 'Unavailable', 'Faulted', 'Reserved']) {
      expect(statusInUse('StatusNotification', JSON.stringify({ status }))).toBe(false);
    }
  });
});
