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
          ).toEqual({ kind: 'forwardCanonical' });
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
            kind: 'forwardCanonical',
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
        // Touching SmartChargingCtrlr: re-serialized; anything else: byte for byte.
        expect(
          memberGuard(protocol, 'SetVariables', { setVariableData: [on, other] }, IDS),
        ).toEqual({ kind: 'forwardCanonical' });
        expect(memberGuard(protocol, 'SetVariables', { setVariableData: [other] }, IDS)).toEqual({
          kind: 'forward',
        });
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

  describe('fail closed on names, values and forms a station may read otherwise (review M2)', () => {
    it('refuses every purpose not spelled as a forwarded schema value, and ids that are not plain integers', () => {
      for (const purpose of [
        'chargingstationmaxprofile',
        'CHARGINGSTATIONMAXPROFILE',
        'txprofile',
        'ChargingStationExternalConstraints',
        'Other',
        7,
        undefined,
      ]) {
        expect(
          memberGuard(
            'ocpp2.1',
            'SetChargingProfile',
            profile2x({ chargingProfilePurpose: purpose }),
            IDS,
          ),
        ).toEqual(refused2x);
      }
      for (const id of ['7', 7.5, null, undefined]) {
        expect(
          memberGuard(
            'ocpp2.1',
            'SetChargingProfile',
            profile2x({ id, chargingProfilePurpose: 'TxProfile' }),
            IDS,
          ),
        ).toEqual(refused2x);
      }
      expect(
        memberGuard(
          'ocpp1.6',
          'SetChargingProfile',
          profile16({ chargingProfilePurpose: 'chargepointmaxprofile' }),
          IDS,
        ),
      ).toEqual(refused16);
    });

    it('holds a clear whose purpose, level, EVSE or id it cannot match exactly', () => {
      for (const criteria of [
        { chargingProfilePurpose: 'chargingstationmaxprofile' },
        { chargingProfilePurpose: 'txprofile' },
      ]) {
        expect(
          memberGuard(
            'ocpp2.1',
            'ClearChargingProfile',
            { chargingProfileCriteria: criteria },
            IDS,
          ),
        ).toEqual({ kind: 'forwardAfterRoom' });
      }
      // A level, EVSE or id that is not a plain integer is refused outright.
      for (const payload of [
        { chargingProfileId: '7' },
        { chargingProfileCriteria: { stackLevel: '2' } },
        { chargingProfileCriteria: { evseId: '1' } },
      ]) {
        expect(memberGuard('ocpp2.1', 'ClearChargingProfile', payload, IDS)).toMatchObject({
          kind: 'refuse',
        });
      }
      expect(
        memberGuard(
          'ocpp1.6',
          'ClearChargingProfile',
          { chargingProfilePurpose: 'txprofile' },
          IDS,
        ),
      ).toEqual({ kind: 'forwardAfterRoom' });
    });

    it('matches SmartChargingCtrlr Enabled in any case, instance or EVSE, and keeps only exactly "true"', () => {
      const item = (c: Record<string, unknown>, v: Record<string, unknown>, value: unknown) => ({
        component: c,
        variable: v,
        attributeValue: value,
      });
      const refusedItems = [
        item({ name: 'smartchargingctrlr' }, { name: 'ENABLED' }, 'false'),
        item(
          { name: 'SmartChargingCtrlr', instance: 'x', evse: { id: 1 } },
          { name: 'Enabled', instance: 'y' },
          'false',
        ),
        item({ name: 'SmartChargingCtrlr' }, { name: 'Enabled' }, 'True'),
        item({ name: 'SmartChargingCtrlr' }, { name: 'Enabled' }, ' true'),
        item({ name: 'SmartChargingCtrlr' }, { name: 'Enabled' }, true),
      ];
      for (const data of refusedItems) {
        expect(
          memberGuard('ocpp2.1', 'SetVariables', { setVariableData: [data] }, IDS),
        ).toMatchObject({ kind: 'answer' });
      }
      expect(memberGuard('ocpp2.1', 'SetVariables', { setVariableData: 'x' }, IDS)).toMatchObject({
        kind: 'refuse',
      });
    });
  });

  describe('integers outside the schema or int32 range (parser differential follow-up)', () => {
    it('refuses a profile whose id, stack level or EVSE may wrap on the station', () => {
      // 4294967396 wraps to 100 in a 32-bit integer: the guard would see another id.
      for (const p of [
        { id: 4_294_967_396 },
        { id: 2_147_483_648 },
        { stackLevel: -1 },
        { stackLevel: 2_147_483_648 },
      ]) {
        expect(
          memberGuard(
            'ocpp2.1',
            'SetChargingProfile',
            profile2x({ chargingProfilePurpose: 'TxProfile', ...p }),
            IDS,
          ),
        ).toEqual(refused2x);
      }
      expect(
        memberGuard(
          'ocpp2.1',
          'SetChargingProfile',
          { ...profile2x({ chargingProfilePurpose: 'TxProfile' }), evseId: -1 },
          IDS,
        ),
      ).toEqual(refused2x);
      expect(
        memberGuard(
          'ocpp1.6',
          'SetChargingProfile',
          profile16({ chargingProfileId: 4_294_967_396, chargingProfilePurpose: 'TxProfile' }),
          IDS,
        ),
      ).toEqual(refused16);
      expect(
        memberGuard(
          'ocpp2.1',
          'SetChargingProfile',
          profile2x({ id: 2_147_483_647, chargingProfilePurpose: 'TxProfile' }),
          IDS,
        ),
      ).toEqual({ kind: 'forwardCanonical' });
    });

    it('refuses a clear whose id, stack level, EVSE or connector is outside the range', () => {
      for (const payload of [
        { chargingProfileId: 4_294_967_396 },
        { chargingProfileCriteria: { stackLevel: -1 } },
        { chargingProfileCriteria: { evseId: 4_294_967_296 } },
      ]) {
        expect(memberGuard('ocpp2.1', 'ClearChargingProfile', payload, IDS)).toMatchObject({
          kind: 'refuse',
        });
      }
      for (const payload of [
        { id: 4_294_967_396 },
        { connectorId: -1 },
        { stackLevel: 2_147_483_648 },
      ]) {
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, IDS)).toMatchObject({
          kind: 'refuse',
        });
      }
    });
  });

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
      ).toEqual({ kind: 'forwardCanonical' });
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
          kind: 'forwardCanonical',
        });
      }
    });
  });
});
