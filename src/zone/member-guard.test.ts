// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  memberGuard,
  mergeSetVariablesResult,
  profileRefused,
  READING_INTERVAL_MAX_S,
  type GuardDecision,
} from './member-guard.js';
import { LOCAL_GENERATION_PROFILE_ID } from './takeover.js';

const IDS = new Set([1_000_000_000, 2_147_483_646]);
const reaches = (d: GuardDecision): boolean =>
  d.kind === 'forward' || d.kind === 'forwardCanonical';

const schedule2x = [
  {
    id: 1,
    chargingRateUnit: 'A',
    startSchedule: '2026-12-18T00:00:00Z',
    chargingSchedulePeriod: [{ startPeriod: 0, limit: 16 }],
  },
];
const profile2x = (p: Record<string, unknown> = {}) => ({
  evseId: 0,
  chargingProfile: {
    id: 7,
    stackLevel: 0,
    chargingProfilePurpose: 'TxDefaultProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: schedule2x,
    ...p,
  },
});
const profile16 = (p: Record<string, unknown> = {}) => ({
  connectorId: 0,
  csChargingProfiles: {
    chargingProfileId: 7,
    stackLevel: 0,
    chargingProfilePurpose: 'TxDefaultProfile',
    chargingProfileKind: 'Absolute',
    chargingSchedule: {
      chargingRateUnit: 'A',
      chargingSchedulePeriod: [{ startPeriod: 0, limit: 16 }],
    },
    ...p,
  },
});
const variable = (component: unknown, name: unknown, value: unknown) => ({
  component: typeof component === 'string' ? { name: component } : component,
  variable: typeof name === 'string' ? { name } : name,
  attributeValue: value,
});

describe('member command guard (Universal mode plan 6.3 and 7, U5)', () => {
  for (const protocol of ['ocpp2.1', 'ocpp2.0.1']) {
    describe(protocol, () => {
      it('refuses a station maximum at any stack level, LocalGeneration and the controller ids', () => {
        for (const stackLevel of [0, 1, 5]) {
          expect(
            reaches(
              memberGuard(
                protocol,
                'SetChargingProfile',
                profile2x({ stackLevel, chargingProfilePurpose: 'ChargingStationMaxProfile' }),
                IDS,
              ),
            ),
          ).toBe(false);
        }
        if (protocol === 'ocpp2.1') {
          expect(
            reaches(
              memberGuard(
                protocol,
                'SetChargingProfile',
                profile2x({ chargingProfilePurpose: 'LocalGeneration' }),
                IDS,
              ),
            ),
          ).toBe(false);
        }
        for (const id of IDS) {
          expect(reaches(memberGuard(protocol, 'SetChargingProfile', profile2x({ id }), IDS))).toBe(
            false,
          );
        }
      });

      it('forwards Tx profiles re-serialized (the lowest limit wins)', () => {
        expect(memberGuard(protocol, 'SetChargingProfile', profile2x(), IDS)).toEqual({
          kind: 'forwardCanonical',
        });
      });

      it('holds a clear that removes the controller limit until there is room', () => {
        for (const payload of [
          {},
          { chargingProfileId: 1_000_000_000 },
          { chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' } },
          { chargingProfileCriteria: { stackLevel: 1 } },
          { chargingProfileCriteria: { evseId: 0 } },
          // An id the station may not hold clears by the criteria (K10.FR.04, review R2-H1).
          { chargingProfileId: 7 },
          {
            chargingProfileId: 424242,
            chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
          },
        ]) {
          expect(memberGuard(protocol, 'ClearChargingProfile', payload, IDS)).toEqual({
            kind: 'forwardAfterRoom',
          });
        }
        for (const payload of [
          {
            chargingProfileId: 7,
            chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' },
          },
          { chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' } },
          { chargingProfileCriteria: { stackLevel: 2 } },
          { chargingProfileCriteria: { evseId: 1 } },
        ]) {
          expect(memberGuard(protocol, 'ClearChargingProfile', payload, IDS)).toEqual({
            kind: 'forwardCanonical',
          });
        }
      });

      it('refuses only the SetVariables items that turn smart charging off or change the network priority, and merges', () => {
        const off = variable('SmartChargingCtrlr', 'Enabled', 'false');
        const other = variable('OCPPCommCtrlr', 'HeartbeatInterval', '60');
        const priority = variable('OCPPCommCtrlr', 'NetworkConfigurationPriority', '2');
        expect(
          memberGuard(
            protocol,
            'SetVariables',
            { setVariableData: [variable('TxCtrlr', 'EVConnectionTimeOut', '60')] },
            IDS,
          ),
        ).toEqual({ kind: 'forward' });
        expect(
          memberGuard(
            protocol,
            'SetVariables',
            { setVariableData: [variable('SmartChargingCtrlr', 'Enabled', 'true')] },
            IDS,
          ),
        ).toEqual({ kind: 'forwardCanonical' });
        expect(
          memberGuard(protocol, 'SetVariables', { setVariableData: [off] }, IDS),
        ).toMatchObject({ kind: 'answer' });
        const split = memberGuard(
          protocol,
          'SetVariables',
          { setVariableData: [other, off, priority, other] },
          IDS,
        );
        if (split.kind !== 'forwardItems') throw new Error('expected forwardItems');
        expect(split.payload).toEqual({ setVariableData: [other, other] });
        const merged = mergeSetVariablesResult(
          { setVariableResult: [{ n: 0 }, { n: 3 }] },
          split.forwarded,
          split.refused,
        );
        expect(
          (merged['setVariableResult'] as { n?: number; attributeStatus?: string }[]).map(
            (x) => x.n ?? x.attributeStatus,
          ),
        ).toEqual([0, 'Rejected', 'Rejected', 3]);
      });

      it('refuses a network profile change and a start whose profile is not a foreign TxProfile', () => {
        expect(
          reaches(
            memberGuard(
              protocol,
              'SetNetworkProfile',
              {
                configurationSlot: 1,
                connectionData: {
                  ocppInterface: 'Wired0',
                  ocppTransport: 'SOAP',
                  ocppCsmsUrl: 'wss://x',
                  messageTimeout: 30,
                  securityProfile: 2,
                },
              },
              IDS,
            ),
          ),
        ).toBe(false);
        const start = (p?: Record<string, unknown>) => ({
          idToken: { idToken: 'A', type: 'ISO14443' },
          remoteStartId: 1,
          ...(p === undefined ? {} : { chargingProfile: { ...profile2x().chargingProfile, ...p } }),
        });
        expect(memberGuard(protocol, 'RequestStartTransaction', start(), IDS)).toEqual({
          kind: 'forwardCanonical',
        });
        expect(
          memberGuard(
            protocol,
            'RequestStartTransaction',
            start({ chargingProfilePurpose: 'TxProfile' }),
            IDS,
          ),
        ).toEqual({ kind: 'forwardCanonical' });
        expect(
          reaches(
            memberGuard(
              protocol,
              'RequestStartTransaction',
              start({ chargingProfilePurpose: 'TxProfile', id: 1_000_000_000 }),
              IDS,
            ),
          ),
        ).toBe(false);
      });
    });
  }

  describe('schema and names (review M2)', () => {
    it('refuses unknown keys, wrong spellings and non-integer or out-of-range integers', () => {
      const bad: [string, Record<string, unknown>][] = [
        ['SetChargingProfile', { ...profile2x(), 'chargingProfile ': {} }],
        ['SetChargingProfile', { ...profile2x(), charging_profile: {} }],
        ['SetChargingProfile', profile2x({ chargingProfilePurpose: 'chargingstationmaxprofile' })],
        ['SetChargingProfile', profile2x({ id: '7' })],
        ['SetChargingProfile', profile2x({ id: 4_294_967_396 })],
        ['ClearChargingProfile', { chargingProfileId: 4_294_967_396 }],
        // 4294967296 wraps to EVSE 0 in an int32 station: the controller's limit (UM39).
        [
          'ClearChargingProfile',
          {
            chargingProfileCriteria: {
              chargingProfilePurpose: 'ChargingStationMaxProfile',
              evseId: 4_294_967_296,
            },
          },
        ],
        ['ClearChargingProfile', { chargingProfileCriteria: { stackLevel: '2' } }],
        [
          'ClearChargingProfile',
          { chargingProfileCriteria: { chargingProfilePurpose: 'txprofile' } },
        ],
        ['SetVariables', { setVariableData: 'x' }],
      ];
      for (const [action, payload] of bad) {
        expect(reaches(memberGuard('ocpp2.1', action, payload, IDS))).toBe(false);
      }
    });

    it('refuses component and variable names that are not plain ASCII, and keeps only exactly "true"', () => {
      for (const [c, v, value] of [
        ['SmartChargingCtrlr\u0000', 'Enabled', 'false'],
        ['SmartChargingCtrlr ', 'Enabled', 'false'],
        ['SmartChargıngCtrlr', 'Enabled', 'false'],
        ['SmartChargingCtrlr', 'Enabled\u0000', 'false'],
        ['SmartChargingCtrlr', 'ſnabled', 'false'],
        ['smartchargingctrlr', 'ENABLED', 'false'],
        ['SmartChargingCtrlr', 'Enabled', 'True'],
      ]) {
        expect(
          reaches(
            memberGuard(
              'ocpp2.1',
              'SetVariables',
              { setVariableData: [variable(c, v, value)] },
              IDS,
            ),
          ),
        ).toBe(false);
      }
      expect(
        reaches(
          memberGuard(
            'ocpp2.1',
            'SetVariables',
            {
              setVariableData: [
                variable(
                  { name: 'SmartChargingCtrlr', instance: 'x', evse: { id: 1 } },
                  { name: 'Enabled', instance: 'y' },
                  'false',
                ),
              ],
            },
            IDS,
          ),
        ),
      ).toBe(false);
    });
  });

  describe('ocpp1.6 ChangeConfiguration allowlist (review)', () => {
    it('forwards only the listed reporting keys, compared exactly', () => {
      expect(
        memberGuard(
          'ocpp1.6',
          'ChangeConfiguration',
          { key: 'MeterValueSampleInterval', value: '60' },
          IDS,
        ),
      ).toEqual({ kind: 'forwardCanonical' });
      for (const key of [
        'MaxChargingCurrent',
        'SecurityProfile',
        'AuthorizationKey',
        'CentralSystemUrl',
        'VendorX_PowerLimit',
        'heartbeatinterval',
        'AllowOfflineTxForUnknownId',
      ]) {
        expect(
          reaches(memberGuard('ocpp1.6', 'ChangeConfiguration', { key, value: '1' }, IDS)),
        ).toBe(false);
      }
    });
  });

  describe('ocpp1.6 metering key values (review)', () => {
    const decide = (key: string, value: string) =>
      reaches(memberGuard('ocpp1.6', 'ChangeConfiguration', { key, value }, IDS));
    it('MeterValuesSampledData must keep the power the zone cycle reads', () => {
      expect(
        decide('MeterValuesSampledData', 'Energy.Active.Import.Register,Power.Active.Import'),
      ).toBe(true);
      expect(decide('MeterValuesSampledData', 'Power.Active.Import')).toBe(true);
      expect(decide('MeterValuesSampledData', 'Energy.Active.Import.Register')).toBe(false);
      expect(decide('MeterValuesSampledData', '')).toBe(false);
      expect(decide('MeterValuesSampledData', 'Power.Active.Import,Bogus')).toBe(false);
      expect(decide('MeterValuesSampledData', 'power.active.import')).toBe(false);
    });
    it('MeterValueSampleInterval must stay from 1 s to the maximum', () => {
      expect(decide('MeterValueSampleInterval', '1')).toBe(true);
      expect(decide('MeterValueSampleInterval', String(READING_INTERVAL_MAX_S))).toBe(true);
      expect(decide('MeterValueSampleInterval', '0')).toBe(false);
      expect(decide('MeterValueSampleInterval', String(READING_INTERVAL_MAX_S + 1))).toBe(false);
      expect(decide('MeterValueSampleInterval', '-5')).toBe(false);
      expect(decide('MeterValueSampleInterval', '1.5')).toBe(false);
      expect(decide('MeterValueSampleInterval', '1e1')).toBe(false);
    });
    it('MeterValuesAlignedData, StopTxnSampledData and StopTxnAlignedData need valid measurands', () => {
      for (const key of ['MeterValuesAlignedData', 'StopTxnSampledData', 'StopTxnAlignedData']) {
        expect(decide(key, 'Energy.Active.Import.Register')).toBe(true);
        expect(decide(key, '')).toBe(true);
        expect(decide(key, 'Energy.Active.Import.Register,Nope')).toBe(false);
      }
    });
    it('ClockAlignedDataInterval and MinimumStatusDuration need whole seconds', () => {
      for (const key of ['ClockAlignedDataInterval', 'MinimumStatusDuration']) {
        expect(decide(key, '0')).toBe(true);
        expect(decide(key, '900')).toBe(true);
        expect(decide(key, '2147483647')).toBe(true);
        expect(decide(key, '2147483648')).toBe(false);
        expect(decide(key, '-1')).toBe(false);
        expect(decide(key, 'x')).toBe(false);
      }
    });
    it('refuses a missing or non-string value', () => {
      expect(
        reaches(
          memberGuard('ocpp1.6', 'ChangeConfiguration', { key: 'MeterValueSampleInterval' }, IDS),
        ),
      ).toBe(false);
    });
  });

  describe('ocpp1.6', () => {
    it('refuses a ChargePointMaxProfile and the controller ids, forwards Tx profiles', () => {
      expect(
        reaches(
          memberGuard(
            'ocpp1.6',
            'SetChargingProfile',
            profile16({ chargingProfilePurpose: 'ChargePointMaxProfile', stackLevel: 9 }),
            IDS,
          ),
        ),
      ).toBe(false);
      expect(
        reaches(
          memberGuard(
            'ocpp1.6',
            'SetChargingProfile',
            profile16({ chargingProfileId: 1_000_000_000 }),
            IDS,
          ),
        ),
      ).toBe(false);
      expect(memberGuard('ocpp1.6', 'SetChargingProfile', profile16(), IDS)).toEqual({
        kind: 'forwardCanonical',
      });
    });

    it('holds a clear of everything, the station maximum or the controller id; forwards the others', () => {
      for (const payload of [
        {},
        { id: 1_000_000_000 },
        { chargingProfilePurpose: 'ChargePointMaxProfile' },
        { connectorId: 0, stackLevel: 1 },
        { id: 7 },
        { id: 424242, chargingProfilePurpose: 'ChargePointMaxProfile' },
      ]) {
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, IDS)).toEqual({
          kind: 'forwardAfterRoom',
        });
      }
      for (const payload of [
        { id: 7, chargingProfilePurpose: 'TxProfile' },
        { chargingProfilePurpose: 'TxDefaultProfile' },
        { connectorId: 1 },
        { stackLevel: 3 },
      ]) {
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, IDS)).toEqual({
          kind: 'forwardCanonical',
        });
      }
    });

    it('refuses configuration keys about limits and starts with a conflicting profile (review L1)', () => {
      expect(
        reaches(
          memberGuard(
            'ocpp1.6',
            'ChangeConfiguration',
            { key: 'MaxChargingCurrent', value: '32' },
            IDS,
          ),
        ),
      ).toBe(false);
      expect(
        memberGuard(
          'ocpp1.6',
          'ChangeConfiguration',
          { key: 'HeartbeatInterval', value: '60' },
          IDS,
        ),
      ).toEqual({ kind: 'forwardCanonical' });
      const remote = (p: Record<string, unknown>) => ({
        idTag: 'A',
        connectorId: 1,
        chargingProfile: {
          ...profile16().csChargingProfiles,
          chargingProfilePurpose: 'TxProfile',
          ...p,
        },
      });
      expect(memberGuard('ocpp1.6', 'RemoteStartTransaction', remote({}), IDS)).toEqual({
        kind: 'forwardCanonical',
      });
      expect(
        reaches(
          memberGuard(
            'ocpp1.6',
            'RemoteStartTransaction',
            remote({ chargingProfileId: 1_000_000_000 }),
            IDS,
          ),
        ),
      ).toBe(false);
    });
  });

  describe('second review: spelling, network configuration and setpoints', () => {
    it('R2-L1: refuses an action spelled like a guarded one in another case or with spaces', () => {
      for (const action of ['clearchargingprofile', ' SetChargingProfile', 'SETVARIABLES ']) {
        expect(memberGuard('ocpp2.1', action, {}, IDS)).toMatchObject({ kind: 'refuse' });
      }
      expect(memberGuard('ocpp2.1', 'GetVariables', { getVariableData: [] }, IDS)).toEqual({
        kind: 'forward',
      });
    });

    it('third review L1: refuses any action that is not plain letters and digits', () => {
      for (const action of ['ClearChargingProfile\u0000', 'Clear.ChargingProfile', 'Reset ', '']) {
        expect(memberGuard('ocpp2.1', action, {}, IDS)).toMatchObject({ kind: 'refuse' });
      }
    });

    it('third review L2: answers a clear of LocalGeneration Unknown, as K10.FR.09 says, never forwarding it', () => {
      for (const payload of [
        { chargingProfileId: LOCAL_GENERATION_PROFILE_ID },
        { chargingProfileCriteria: { chargingProfilePurpose: 'LocalGeneration' } },
      ]) {
        expect(memberGuard('ocpp2.1', 'ClearChargingProfile', payload, IDS)).toEqual({
          kind: 'answer',
          payload: { status: 'Unknown' },
        });
      }
    });

    it('R2-L2: refuses 2.1 NetworkConfiguration SetVariables items, in any name case', () => {
      for (const name of ['NetworkConfiguration', 'networkconfiguration']) {
        const item = {
          component: { name, instance: '1' },
          variable: { name: 'OcppCsmsUrl' },
          attributeValue: 'wss://elsewhere.example/ocpp',
        };
        expect(
          reaches(memberGuard('ocpp2.1', 'SetVariables', { setVariableData: [item] }, IDS)),
        ).toBe(false);
      }
    });

    it('forwards a 2.1 setpoint TxProfile and leaves the controller limit in place', () => {
      // The composite schedule takes the lowest charging limit and setpoint among the leading
      // profiles of each purpose (OCPP 2.1 Part 2, K. Smart Charging, combining profiles), so the
      // controller's station maximum still caps a setpoint.
      const payload = {
        evseId: 1,
        chargingProfile: {
          id: 7,
          stackLevel: 0,
          chargingProfilePurpose: 'TxProfile',
          chargingProfileKind: 'Absolute',
          chargingSchedule: [
            {
              id: 1,
              chargingRateUnit: 'W',
              chargingSchedulePeriod: [
                { startPeriod: 0, operationMode: 'CentralSetpoint', setpoint: 99000 },
              ],
            },
          ],
        },
      };
      expect(memberGuard('ocpp2.1', 'SetChargingProfile', payload, IDS)).toEqual({
        kind: 'forwardCanonical',
      });
      expect(
        memberGuard(
          'ocpp2.1',
          'SetChargingProfile',
          {
            ...payload,
            chargingProfile: {
              ...payload.chargingProfile,
              chargingProfilePurpose: 'ChargingStationMaxProfile',
            },
          },
          IDS,
        ),
      ).toMatchObject({ kind: 'answer' });
    });
  });

  describe('the checks behind the schema (defense in depth)', () => {
    it('refuses a profile whose id is not a plain integer or whose purpose is not spelled exactly', () => {
      const p = profile2x().chargingProfile;
      expect(profileRefused({ ...p, id: '7' }, false, IDS)).toBe(true);
      expect(profileRefused({ ...p, id: 7.5 }, false, IDS)).toBe(true);
      expect(profileRefused({ ...p, chargingProfilePurpose: 'txdefaultprofile' }, false, IDS)).toBe(
        true,
      );
      expect(profileRefused(p, false, IDS)).toBe(false);
    });
  });
});
