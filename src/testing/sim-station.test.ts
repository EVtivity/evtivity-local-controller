// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The station double's profile model (the design plan,
// Task 1): stack levels, the composite of OCPP 2.1 Part 2 3.5 and 3.6, the declared top level,
// the K01.FR.06 behavior as a setting, LocalGeneration support, Enabled and persistence.

import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import { SimStation, plainTakeoverAnswer, type SimStationOptions } from './sim-station.js';

class FakeSocket extends EventEmitter {
  readonly sent: unknown[][] = [];
  send(text: string): void {
    this.sent.push(JSON.parse(text) as unknown[]);
  }
}

function station(o: SimStationOptions): {
  sim: SimStation;
  call: (action: string, payload: Record<string, unknown>) => Record<string, unknown>;
} {
  const socket = new FakeSocket();
  const sim = new SimStation(socket as unknown as WebSocket, o);
  let n = 0;
  const call = (action: string, payload: Record<string, unknown>): Record<string, unknown> => {
    const id = `c-${String(++n)}`;
    socket.emit('message', Buffer.from(JSON.stringify([2, id, action, payload])));
    const reply = socket.sent.find((m) => m[0] === 3 && m[1] === id);
    return reply?.[2] as Record<string, unknown>;
  };
  return { sim, call };
}

const max = (id: number, stackLevel: number, limit: number, evseId = 0) => ({
  evseId,
  chargingProfile: {
    id,
    stackLevel,
    chargingProfilePurpose: 'ChargingStationMaxProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: [
      { id: 1, chargingRateUnit: 'W', chargingSchedulePeriod: [{ startPeriod: 0, limit }] },
    ],
  },
});

const purposeProfile = (
  purpose: string,
  id: number,
  stackLevel: number,
  limit: number,
  evseId: number,
) => ({
  evseId,
  chargingProfile: {
    ...max(id, stackLevel, limit).chargingProfile,
    chargingProfilePurpose: purpose,
    ...(purpose === 'TxProfile' ? { transactionId: 'T1' } : {}),
  },
});

const stackLevelItem = (reply: Record<string, unknown>): Record<string, unknown> | undefined =>
  (reply['getVariableResult'] as Record<string, unknown>[] | undefined)?.[0];

describe('station double profile model (redesign Task 1)', () => {
  it('reports its declared top stack level, or an unknown variable', () => {
    const read = {
      getVariableData: [
        { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'ProfileStackLevel' } },
      ],
    };
    expect(
      stackLevelItem(station({ protocol: 'ocpp2.1', topLevel: 7 }).call('GetVariables', read)),
    ).toMatchObject({ attributeStatus: 'Accepted', attributeValue: '7' });
    expect(
      stackLevelItem(station({ protocol: 'ocpp2.1', topLevel: null }).call('GetVariables', read)),
    ).toMatchObject({ attributeStatus: 'UnknownVariable' });
    const v16 = station({ protocol: 'ocpp1.6', topLevel: 4 }).call('GetConfiguration', {
      key: ['ChargeProfileMaxStackLevel'],
    });
    expect(v16['configurationKey']).toEqual([
      { key: 'ChargeProfileMaxStackLevel', readonly: true, value: '4' },
    ]);
  });

  it('refuses a profile above its top level, and at it when set to refuse its top', () => {
    const { call } = station({ protocol: 'ocpp2.1', topLevel: 3 });
    expect(call('SetChargingProfile', max(1, 4, 1000))['status']).toBe('Rejected');
    expect(call('SetChargingProfile', max(1, 3, 1000))['status']).toBe('Accepted');
    const quirk = station({ protocol: 'ocpp2.1', topLevel: 3, refuseTop: true });
    expect(quirk.call('SetChargingProfile', max(1, 3, 1000))['status']).toBe('Rejected');
    expect(quirk.call('SetChargingProfile', max(1, 2, 1000))['status']).toBe('Accepted');
  });

  it('applies the highest stack level within a purpose and the lowest across purposes', () => {
    const { sim, call } = station({ protocol: 'ocpp2.1', topLevel: 5 });
    call('SetChargingProfile', max(1, 5, 7000));
    call('SetChargingProfile', max(2, 1, 20000));
    expect(sim.stationLimit()).toBe(7000);
    call('SetChargingProfile', purposeProfile('TxProfile', 3, 0, 4000, 1));
    expect(sim.evseLimit(1)).toBe(4000);
    call('SetChargingProfile', purposeProfile('PriorityCharging', 4, 0, 6500, 1));
    // PriorityCharging overrules the Tx purposes only (3.6), never the station maximum.
    expect(sim.evseLimit(1)).toBe(6500);
    call('SetChargingProfile', purposeProfile('PriorityCharging', 4, 0, 9000, 1));
    expect(sim.evseLimit(1)).toBe(7000);
  });

  it('adds the leading LocalGeneration on top, and refuses it when unsupported', () => {
    const { sim, call } = station({ protocol: 'ocpp2.1', topLevel: 5 });
    call('SetChargingProfile', max(1, 5, 7000));
    call('SetChargingProfile', purposeProfile('LocalGeneration', 2, 1, 3000, 0));
    expect(sim.stationLimit()).toBe(10000);
    call('SetChargingProfile', purposeProfile('LocalGeneration', 3, 5, 0, 0));
    expect(sim.stationLimit()).toBe(7000);
    const old = station({ protocol: 'ocpp2.0.1', topLevel: 5 });
    expect(
      old.call('SetChargingProfile', purposeProfile('LocalGeneration', 2, 1, 3000, 0))['status'],
    ).toBe('Rejected');
  });

  it('handles a second station maximum at the same level by its K01.FR.06 setting', () => {
    const reject = station({ protocol: 'ocpp2.1', topLevel: 5, sameLevel: 'reject' });
    reject.call('SetChargingProfile', max(1, 5, 7000));
    expect(reject.call('SetChargingProfile', max(2, 5, 20000))['status']).toBe('Rejected');
    expect(reject.sim.stationLimit()).toBe(7000);
    const replace = station({ protocol: 'ocpp2.1', topLevel: 5, sameLevel: 'replace' });
    replace.call('SetChargingProfile', max(1, 5, 7000));
    replace.call('SetChargingProfile', max(2, 5, 20000));
    expect(replace.sim.profiles.map((p) => p.profile['id'])).toEqual([2]);
    const both = station({ protocol: 'ocpp2.1', topLevel: 5, sameLevel: 'keepBoth' });
    both.call('SetChargingProfile', max(1, 5, 7000));
    both.call('SetChargingProfile', max(2, 5, 20000));
    // The newest one leads.
    expect(both.sim.stationLimit()).toBe(20000);
  });

  it('replaces by stack level and purpose on OCPP 1.6 (3.13.2)', () => {
    const { sim, call } = station({ protocol: 'ocpp1.6', topLevel: 3 });
    const cp = (id: number, limit: number) => ({
      connectorId: 0,
      csChargingProfiles: {
        chargingProfileId: id,
        stackLevel: 3,
        chargingProfilePurpose: 'ChargePointMaxProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: {
          chargingRateUnit: 'W',
          chargingSchedulePeriod: [{ startPeriod: 0, limit }],
        },
      },
    });
    call('SetChargingProfile', cp(1, 7000));
    call('SetChargingProfile', cp(2, 20000));
    expect(sim.profiles.map((p) => p.profile['chargingProfileId'])).toEqual([2]);
    expect(sim.stationLimit()).toBe(20000);
  });

  it('drops every limit while smart charging is off', () => {
    const { sim, call } = station({ protocol: 'ocpp2.1', topLevel: 5 });
    call('SetChargingProfile', max(1, 5, 7000));
    const set = (value: string) =>
      call('SetVariables', {
        setVariableData: [
          {
            component: { name: 'SmartChargingCtrlr' },
            variable: { name: 'Enabled' },
            attributeValue: value,
          },
        ],
      });
    set('false');
    expect(sim.stationLimit()).toBe(Number.POSITIVE_INFINITY);
    set('true');
    expect(sim.stationLimit()).toBe(7000);
  });

  it('keeps the persistent purposes across a reboot (K01.FR.27)', () => {
    const { sim, call } = station({ protocol: 'ocpp2.1', topLevel: 5 });
    call('SetChargingProfile', max(1, 5, 7000));
    call('SetChargingProfile', purposeProfile('TxDefaultProfile', 2, 5, 0, 0));
    call('SetChargingProfile', purposeProfile('TxProfile', 3, 5, 4000, 1));
    sim.reboot();
    expect(sim.profiles.map((p) => p.profile['chargingProfilePurpose']).sort()).toEqual([
      'ChargingStationMaxProfile',
      'TxDefaultProfile',
    ]);
  });

  it('answers the takeover reads item by item (plain station)', () => {
    const reply = plainTakeoverAnswer('GetVariables', {
      getVariableData: [
        { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'ProfileStackLevel' } },
        { component: { name: 'SmartChargingCtrlr' }, variable: { name: 'Enabled' } },
      ],
    });
    expect(reply?.['getVariableResult']).toMatchObject([
      { attributeValue: '1', variable: { name: 'ProfileStackLevel' } },
      { attributeValue: 'true', variable: { name: 'Enabled' } },
    ]);
    expect(
      plainTakeoverAnswer('GetConfiguration', { key: ['ChargeProfileMaxStackLevel'] })?.[
        'configurationKey'
      ],
    ).toEqual([{ key: 'ChargeProfileMaxStackLevel', readonly: true, value: '1' }]);
  });
});
