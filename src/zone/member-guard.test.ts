// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { GUARD_REASON, memberGuard, mergeSetVariablesResult } from './member-guard.js';

const IDS = new Set([1_000_000_000, 2_147_483_646]);
const refused2x = {
  kind: 'answer',
  payload: { status: 'Rejected', statusInfo: { reasonCode: GUARD_REASON } },
};
const refused16 = { kind: 'answer', payload: { status: 'Rejected' } };

const profile2x = (p: Record<string, unknown>) => ({
  evseId: 0,
  chargingProfile: { id: 7, stackLevel: 0, chargingProfileKind: 'Absolute', ...p },
});
const profile16 = (p: Record<string, unknown>) => ({
  connectorId: 0,
  csChargingProfiles: {
    chargingProfileId: 7,
    stackLevel: 0,
    chargingProfileKind: 'Absolute',
    ...p,
  },
});

describe('member command guard (Universal mode plan 6.3 and 7, U5, Task 11)', () => {
  for (const protocol of ['ocpp2.1', 'ocpp2.0.1']) {
    describe(protocol, () => {
      it('refuses a station maximum profile at any stack level, a LocalGeneration profile and the controller ids', () => {
        for (const stackLevel of [0, 1, 5]) {
          expect(
            memberGuard(
              protocol,
              'SetChargingProfile',
              profile2x({ stackLevel, chargingProfilePurpose: 'ChargingStationMaxProfile' }),
              IDS,
            ),
          ).toEqual(refused2x);
        }
        expect(
          memberGuard(
            protocol,
            'SetChargingProfile',
            profile2x({ chargingProfilePurpose: 'LocalGeneration' }),
            IDS,
          ),
        ).toEqual(refused2x);
        for (const id of IDS) {
          expect(
            memberGuard(
              protocol,
              'SetChargingProfile',
              profile2x({ id, chargingProfilePurpose: 'TxDefaultProfile' }),
              IDS,
            ),
          ).toEqual(refused2x);
        }
      });

      it('forwards TxProfile, TxDefaultProfile and PriorityCharging profiles (the lowest limit wins)', () => {
        for (const purpose of ['TxProfile', 'TxDefaultProfile', 'PriorityCharging']) {
          expect(
            memberGuard(
              protocol,
              'SetChargingProfile',
              profile2x({ chargingProfilePurpose: purpose }),
              IDS,
            ),
          ).toEqual({ kind: 'forward' });
        }
        expect(memberGuard(protocol, 'RequestStartTransaction', { idToken: {} }, IDS)).toEqual({
          kind: 'forward',
        });
      });

      it('holds a clear that removes the controller limit until there is room, forwards the others', () => {
        const removing = [
          {},
          { chargingProfileId: 1_000_000_000 },
          { chargingProfileId: 2_147_483_646 },
          { chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' } },
          { chargingProfileCriteria: { stackLevel: 1 } },
          { chargingProfileCriteria: { evseId: 0 } },
        ];
        for (const payload of removing) {
          expect(memberGuard(protocol, 'ClearChargingProfile', payload, IDS)).toEqual({
            kind: 'forwardAfterRoom',
          });
        }
        const keeping = [
          { chargingProfileId: 7 },
          { chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' } },
          { chargingProfileCriteria: { stackLevel: 2 } },
          { chargingProfileCriteria: { evseId: 1 } },
        ];
        for (const payload of keeping) {
          expect(memberGuard(protocol, 'ClearChargingProfile', payload, IDS)).toEqual({
            kind: 'forward',
          });
        }
      });

      it('refuses only the SetVariables items that turn smart charging off, and merges the replies', () => {
        const off = {
          component: { name: 'SmartChargingCtrlr' },
          variable: { name: 'Enabled' },
          attributeValue: 'false',
        };
        const other = {
          component: { name: 'OCPPCommCtrlr' },
          variable: { name: 'HeartbeatInterval' },
          attributeValue: '60',
        };
        const on = { ...off, attributeValue: 'true' };
        expect(
          memberGuard(protocol, 'SetVariables', { setVariableData: [on, other] }, IDS),
        ).toEqual({ kind: 'forward' });
        const all = memberGuard(protocol, 'SetVariables', { setVariableData: [off] }, IDS);
        expect(all).toMatchObject({
          kind: 'answer',
          payload: { setVariableResult: [{ attributeStatus: 'Rejected' }] },
        });
        const split = memberGuard(
          protocol,
          'SetVariables',
          { setVariableData: [other, off, other] },
          IDS,
        );
        if (split.kind !== 'forwardItems') throw new Error('expected forwardItems');
        expect(split.payload).toEqual({ setVariableData: [other, other] });
        const merged = mergeSetVariablesResult(
          {
            setVariableResult: [
              { attributeStatus: 'Accepted', n: 0 },
              { attributeStatus: 'Accepted', n: 2 },
            ],
          },
          split.forwarded,
          split.refused,
        );
        expect(
          (merged['setVariableResult'] as { attributeStatus: string; n?: number }[]).map(
            (r) => r.n ?? r.attributeStatus,
          ),
        ).toEqual([0, 'Rejected', 2]);
      });
    });
  }

  describe('ocpp1.6', () => {
    it('refuses a ChargePointMaxProfile and the controller ids, forwards Tx profiles', () => {
      expect(
        memberGuard(
          'ocpp1.6',
          'SetChargingProfile',
          profile16({ chargingProfilePurpose: 'ChargePointMaxProfile', stackLevel: 9 }),
          IDS,
        ),
      ).toEqual(refused16);
      expect(
        memberGuard(
          'ocpp1.6',
          'SetChargingProfile',
          profile16({
            chargingProfileId: 1_000_000_000,
            chargingProfilePurpose: 'TxDefaultProfile',
          }),
          IDS,
        ),
      ).toEqual(refused16);
      expect(
        memberGuard(
          'ocpp1.6',
          'SetChargingProfile',
          profile16({ chargingProfilePurpose: 'TxProfile' }),
          IDS,
        ),
      ).toEqual({ kind: 'forward' });
    });

    it('holds a clear of everything, of the station maximum or of the controller id; forwards the others', () => {
      for (const payload of [
        {},
        { id: 1_000_000_000 },
        { chargingProfilePurpose: 'ChargePointMaxProfile' },
        { connectorId: 0, stackLevel: 1 },
      ]) {
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, IDS)).toEqual({
          kind: 'forwardAfterRoom',
        });
      }
      for (const payload of [
        { id: 7 },
        { chargingProfilePurpose: 'TxDefaultProfile' },
        { connectorId: 1 },
        { stackLevel: 3 },
      ]) {
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, IDS)).toEqual({
          kind: 'forward',
        });
      }
    });
  });
});
