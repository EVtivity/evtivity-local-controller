// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import {
  memberGuard,
  profileRefused,
  READING_INTERVAL_MAX_S,
  type GuardDecision,
  type GuardView,
} from './member-guard.js';
import { LOCAL_GENERATION_PROFILE_ID } from './takeover.js';

const IDS = new Set([1_000_000_000, 2_147_483_646]);
/** The view `guardViewOf` gives a planned member: top level 1, these controller ids. */
const VIEW: GuardView = {
  stackLevel: 1,
  isControllerId: (id) => IDS.has(id),
  ownGenerationConfirmed: true,
};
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

describe('member command guard (redesign section 3.3, U5, C1)', () => {
  for (const protocol of ['ocpp2.1', 'ocpp2.0.1']) {
    describe(protocol, () => {
      const max = (p: Record<string, unknown>, evseId = 0) => ({
        ...profile2x({ chargingProfilePurpose: 'ChargingStationMaxProfile', ...p }),
        evseId,
      });
      const top4: GuardView = {
        stackLevel: 4,
        isControllerId: (id) => IDS.has(id),
        ownGenerationConfirmed: true,
      };

      it('forwards a CSMS station maximum below the top level at once and records it as a cap (U14)', () => {
        for (const stackLevel of [0, 3]) {
          expect(memberGuard(protocol, 'SetChargingProfile', max({ stackLevel }), top4)).toEqual({
            kind: 'forwardCanonical',
            lift: { stationCap: true },
          });
        }
      });

      it('forwards a station maximum at or above the top level, on another EVSE or with an unknown level only after room', () => {
        for (const stackLevel of [4, 9]) {
          expect(memberGuard(protocol, 'SetChargingProfile', max({ stackLevel }), top4)).toEqual({
            kind: 'forwardAfterRoom',
            lift: { stationCap: true },
          });
        }
        expect(
          memberGuard(protocol, 'SetChargingProfile', max({ stackLevel: 0 }, 1), top4),
        ).toMatchObject({ kind: 'forwardAfterRoom' });
        const unknown: GuardView = {
          stackLevel: null,
          isControllerId: (id) => IDS.has(id),
          ownGenerationConfirmed: false,
        };
        expect(
          memberGuard(protocol, 'SetChargingProfile', max({ stackLevel: 0 }), unknown),
        ).toMatchObject({ kind: 'forwardAfterRoom' });
      });

      it('security H1: a profile reusing any controller id goes after room and retires the id', () => {
        const purposes =
          protocol === 'ocpp2.1'
            ? ['ChargingStationMaxProfile', 'PriorityCharging']
            : ['ChargingStationMaxProfile'];
        for (const id of IDS) {
          for (const purpose of purposes) {
            const d = memberGuard(
              protocol,
              'SetChargingProfile',
              profile2x({ id, chargingProfilePurpose: purpose, stackLevel: 0 }),
              top4,
            );
            expect(d).toMatchObject({ kind: 'forwardAfterRoom', lift: { retireId: id } });
          }
        }
      });

      it('security H1: an unplanned member counts every id and level as the controller own (fail closed)', () => {
        const unplanned: GuardView = {
          stackLevel: null,
          isControllerId: () => true,
          ownGenerationConfirmed: false,
        };
        expect(
          memberGuard(
            protocol,
            'SetChargingProfile',
            profile2x({ chargingProfilePurpose: 'ChargingStationMaxProfile', id: 42 }),
            unplanned,
          ),
        ).toMatchObject({ kind: 'forwardAfterRoom', lift: { retireId: 42 } });
        expect(
          memberGuard(protocol, 'ClearChargingProfile', { chargingProfileId: 42 }, unplanned),
        ).toMatchObject({ kind: 'forwardAfterRoom' });
        expect(
          memberGuard(
            protocol,
            'ClearChargingProfile',
            {
              chargingProfileCriteria: {
                chargingProfilePurpose: 'ChargingStationMaxProfile',
                stackLevel: 9,
              },
            },
            unplanned,
          ),
        ).toMatchObject({ kind: 'forwardAfterRoom' });
      });

      if (protocol === 'ocpp2.1') {
        it('forwards a LocalGeneration below the top level at once, any other after room', () => {
          const gen = (stackLevel: number, evseId = 0) => ({
            ...profile2x({ chargingProfilePurpose: 'LocalGeneration', stackLevel }),
            evseId,
          });
          expect(memberGuard(protocol, 'SetChargingProfile', gen(3), top4)).toEqual({
            kind: 'forwardCanonical',
            lift: { voidsConfirmation: true },
          });
          // security H2: without a confirmed read of the controller's 0 kW LocalGeneration at the
          // top level, a lower one could lead and add capacity: after room.
          expect(
            memberGuard(protocol, 'SetChargingProfile', gen(3), {
              ...top4,
              ownGenerationConfirmed: false,
            }),
          ).toEqual({ kind: 'forwardAfterRoom', lift: {} });
          expect(memberGuard(protocol, 'SetChargingProfile', gen(4), top4)).toEqual({
            kind: 'forwardAfterRoom',
            lift: {},
          });
          expect(memberGuard(protocol, 'SetChargingProfile', gen(0, 1), top4)).toEqual({
            kind: 'forwardAfterRoom',
            lift: {},
          });
        });
      }

      it('LC01.FR.030 holds Tx profiles at the controller, forwards PriorityCharging re-serialized', () => {
        expect(memberGuard(protocol, 'SetChargingProfile', profile2x(), VIEW)).toEqual({
          kind: 'holdTxProfile',
        });
        expect(
          memberGuard(
            protocol,
            'SetChargingProfile',
            profile2x({ chargingProfilePurpose: 'TxProfile', transactionId: 'T1' }),
            VIEW,
          ),
        ).toEqual({ kind: 'holdTxProfile' });
        // A held profile never reaches the station, so the controller's ids do not lift it.
        expect(
          memberGuard(protocol, 'SetChargingProfile', profile2x({ id: 1_000_000_000 }), VIEW),
        ).toEqual({ kind: 'holdTxProfile' });
        if (protocol === 'ocpp2.1') {
          expect(
            memberGuard(
              protocol,
              'SetChargingProfile',
              profile2x({ chargingProfilePurpose: 'PriorityCharging' }),
              VIEW,
            ),
          ).toEqual({ kind: 'forwardCanonical' });
        }
      });

      it('holds a clear that removes the controller limit at its top level until there is room', () => {
        for (const payload of [
          {},
          { chargingProfileId: 1_000_000_000 },
          { chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' } },
          { chargingProfileCriteria: { stackLevel: 4 } },
          { chargingProfileCriteria: { evseId: 0 } },
          // An id the station may not hold clears by the criteria (K10.FR.04, review R2-H1).
          { chargingProfileId: 7 },
          {
            chargingProfileId: 424242,
            chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
          },
        ]) {
          expect(memberGuard(protocol, 'ClearChargingProfile', payload, top4)).toEqual({
            kind: 'forwardAfterRoom',
            lift: {},
          });
        }
        for (const payload of [
          {
            chargingProfileId: 7,
            chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' },
          },
          { chargingProfileCriteria: { chargingProfilePurpose: 'TxProfile' } },
          // security H1: the old level 1 is not the controller's any more.
          { chargingProfileCriteria: { stackLevel: 1 } },
          { chargingProfileCriteria: { evseId: 1 } },
        ]) {
          expect(memberGuard(protocol, 'ClearChargingProfile', payload, top4)).toEqual({
            kind: 'forwardCanonical',
          });
        }
      });

      it('forwards a SetVariables that turns smart charging off or changes the network priority whole, after room, with its markers', () => {
        const off = variable('SmartChargingCtrlr', 'Enabled', 'false');
        const other = variable('OCPPCommCtrlr', 'HeartbeatInterval', '60');
        const priority = variable('OCPPCommCtrlr', 'NetworkConfigurationPriority', '2');
        expect(
          memberGuard(
            protocol,
            'SetVariables',
            { setVariableData: [variable('TxCtrlr', 'EVConnectionTimeOut', '60')] },
            VIEW,
          ),
        ).toEqual({ kind: 'forward' });
        expect(
          memberGuard(
            protocol,
            'SetVariables',
            { setVariableData: [variable('SmartChargingCtrlr', 'Enabled', 'true')] },
            VIEW,
          ),
        ).toEqual({ kind: 'forwardCanonical' });
        expect(memberGuard(protocol, 'SetVariables', { setVariableData: [off] }, VIEW)).toEqual({
          kind: 'forwardAfterRoom',
          lift: { markers: ['smartChargingOff'] },
        });
        // F16: the whole request, never split.
        expect(
          memberGuard(
            protocol,
            'SetVariables',
            { setVariableData: [other, off, priority, other] },
            VIEW,
          ),
        ).toEqual({
          kind: 'forwardAfterRoom',
          lift: { markers: ['smartChargingOff', 'networkChange'] },
        });
      });

      it('forwards a network profile after room with its marker; a start whose profile is not a foreign TxProfile after room', () => {
        expect(
          memberGuard(
            protocol,
            'SetNetworkProfile',
            {
              configurationSlot: 1,
              connectionData: {
                ocppInterface: 'Wired0',
                ocppTransport: 'JSON',
                ocppCsmsUrl: 'wss://x',
                messageTimeout: 30,
                securityProfile: 2,
                ...(protocol === 'ocpp2.0.1' ? { ocppVersion: 'OCPP20' } : {}),
              },
            },
            VIEW,
          ),
        ).toEqual({ kind: 'forwardAfterRoom', lift: { markers: ['networkChange'] } });
        const start = (p?: Record<string, unknown>) => ({
          idToken: { idToken: 'A', type: 'ISO14443' },
          remoteStartId: 1,
          ...(p === undefined ? {} : { chargingProfile: { ...profile2x().chargingProfile, ...p } }),
        });
        expect(memberGuard(protocol, 'RequestStartTransaction', start(), VIEW)).toEqual({
          kind: 'forwardCanonical',
        });
        expect(
          memberGuard(
            protocol,
            'RequestStartTransaction',
            start({ chargingProfilePurpose: 'TxProfile' }),
            VIEW,
          ),
        ).toEqual({ kind: 'forwardCanonical' });
        expect(
          memberGuard(
            protocol,
            'RequestStartTransaction',
            start({ chargingProfilePurpose: 'TxProfile', id: 1_000_000_000 }),
            VIEW,
          ),
        ).toEqual({ kind: 'forwardAfterRoom', lift: { retireId: 1_000_000_000 } });
        expect(
          memberGuard(
            protocol,
            'RequestStartTransaction',
            start({ chargingProfilePurpose: 'TxDefaultProfile' }),
            VIEW,
          ),
        ).toMatchObject({ kind: 'forwardAfterRoom' });
      });

      it('LC.030, C1: no decision answers locally on OCPP 2.x and none names the controller', () => {
        const calls: [string, Record<string, unknown>][] = [
          ['SetChargingProfile', max({ stackLevel: 9 })],
          ['ClearChargingProfile', {}],
          [
            'SetVariables',
            { setVariableData: [variable('SmartChargingCtrlr', 'Enabled', 'false')] },
          ],
        ];
        for (const [action, payload] of calls) {
          const d = memberGuard(protocol, action, payload, VIEW);
          expect(d.kind).not.toBe('answer');
          expect(JSON.stringify(d)).not.toContain('LocalControllerLimit');
        }
      });
    });
  }

  describe('schema and names (review M2)', () => {
    it('refuses a guarded call the schema refuses when every later check would let it through (UM71)', () => {
      const bad: [string, Record<string, unknown>][] = [
        ['ClearChargingProfile', { chargingProfileId: 7, extra: true }],
        [
          'ClearChargingProfile',
          { chargingProfileId: 7, chargingProfileCriteria: { evseId: 1, extra: 1 } },
        ],
        [
          'SetVariables',
          {
            setVariableData: [
              { ...variable('OCPPCommCtrlr', 'HeartbeatInterval', '60'), extra: 1 },
            ],
          },
        ],
        ['SetVariables', { setVariableData: [] }],
      ];
      for (const [action, payload] of bad) {
        expect(memberGuard('ocpp2.1', action, payload, VIEW)).toMatchObject({ kind: 'refuse' });
      }
    });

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
        expect(reaches(memberGuard('ocpp2.1', action, payload, VIEW))).toBe(false);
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
              VIEW,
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
            VIEW,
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
          VIEW,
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
          reaches(memberGuard('ocpp1.6', 'ChangeConfiguration', { key, value: '1' }, VIEW)),
        ).toBe(false);
      }
    });
  });

  describe('ocpp1.6 metering key values (review)', () => {
    const decide = (key: string, value: string) =>
      reaches(memberGuard('ocpp1.6', 'ChangeConfiguration', { key, value }, VIEW));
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
          memberGuard('ocpp1.6', 'ChangeConfiguration', { key: 'MeterValueSampleInterval' }, VIEW),
        ),
      ).toBe(false);
    });
  });

  describe('ocpp1.6', () => {
    it('refuses a ChargePointMaxProfile and the controller ids, holds Tx profiles', () => {
      expect(
        reaches(
          memberGuard(
            'ocpp1.6',
            'SetChargingProfile',
            profile16({ chargingProfilePurpose: 'ChargePointMaxProfile', stackLevel: 9 }),
            VIEW,
          ),
        ),
      ).toBe(false);
      // A held profile never reaches the station: a controller id is no conflict there.
      expect(
        memberGuard(
          'ocpp1.6',
          'SetChargingProfile',
          profile16({ chargingProfileId: 1_000_000_000 }),
          VIEW,
        ),
      ).toEqual({ kind: 'holdTxProfile' });
      expect(memberGuard('ocpp1.6', 'SetChargingProfile', profile16(), VIEW)).toEqual({
        kind: 'holdTxProfile',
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
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, VIEW)).toEqual({
          kind: 'forwardAfterRoom',
          lift: {},
        });
      }
      for (const payload of [
        { id: 7, chargingProfilePurpose: 'TxProfile' },
        { chargingProfilePurpose: 'TxDefaultProfile' },
        { connectorId: 1 },
        { stackLevel: 3 },
      ]) {
        expect(memberGuard('ocpp1.6', 'ClearChargingProfile', payload, VIEW)).toEqual({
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
            VIEW,
          ),
        ),
      ).toBe(false);
      expect(
        memberGuard(
          'ocpp1.6',
          'ChangeConfiguration',
          { key: 'HeartbeatInterval', value: '60' },
          VIEW,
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
      expect(memberGuard('ocpp1.6', 'RemoteStartTransaction', remote({}), VIEW)).toEqual({
        kind: 'forwardCanonical',
      });
      expect(
        reaches(
          memberGuard(
            'ocpp1.6',
            'RemoteStartTransaction',
            remote({ chargingProfileId: 1_000_000_000 }),
            VIEW,
          ),
        ),
      ).toBe(false);
    });
  });

  describe('second review: spelling, network configuration and setpoints', () => {
    it('R2-L1: refuses an action spelled like a guarded one in another case or with spaces', () => {
      for (const action of ['clearchargingprofile', ' SetChargingProfile', 'SETVARIABLES ']) {
        expect(memberGuard('ocpp2.1', action, {}, VIEW)).toMatchObject({ kind: 'refuse' });
      }
      expect(memberGuard('ocpp2.1', 'GetVariables', { getVariableData: [] }, VIEW)).toEqual({
        kind: 'forward',
      });
    });

    it('security M1, OCPP-J 4.1.6, 4.1.7 and 4.3: answers NotImplemented for any action not in the OCPP action set of the member version, exact match', () => {
      for (const [protocol, action] of [
        // A lookalike: a Cyrillic i in SetChargingProfile.
        ['ocpp2.1', 'SetChargingProf\u0456le'],
        ['ocpp2.1', 'ClearChargingProfile\u0000'],
        ['ocpp2.1', 'Clear.ChargingProfile'],
        ['ocpp2.1', 'setchargingprofile'],
        ['ocpp2.1', 'Reset '],
        ['ocpp2.1', 'Custom.Action'],
        ['ocpp2.1', ''],
        ['ocpp2.1', 'constructor'],
        ['ocpp2.1', '__proto__'],
        // A 1.6 action is not a 2.1 one, and the reverse.
        ['ocpp2.1', 'RemoteStartTransaction'],
        ['ocpp2.0.1', 'NotifyPeriodicEventStream'],
        ['ocpp1.6', 'RequestStartTransaction'],
      ] as const) {
        expect(memberGuard(protocol, action, {}, VIEW), `${protocol} ${action}`).toMatchObject({
          kind: 'refuse',
          code: 'NotImplemented',
        });
      }
      for (const [protocol, action, payload] of [
        ['ocpp2.1', 'Reset', { type: 'Immediate' }],
        ['ocpp2.0.1', 'Reset', { type: 'Immediate' }],
        ['ocpp1.6', 'Reset', { type: 'Hard' }],
        ['ocpp2.1', 'DataTransfer', { vendorId: 'x' }],
      ] as const) {
        expect(memberGuard(protocol, action, payload, VIEW), `${protocol} ${action}`).toEqual({
          kind: 'forward',
        });
      }
    });

    it('redesign: forwards a clear of LocalGeneration after room (a station that breaks K10.FR.09 could remove the 0 kW one)', () => {
      const view: GuardView = {
        stackLevel: 1,
        isControllerId: (id) => IDS.has(id) || id === LOCAL_GENERATION_PROFILE_ID,
        ownGenerationConfirmed: true,
      };
      for (const payload of [
        { chargingProfileId: LOCAL_GENERATION_PROFILE_ID },
        { chargingProfileCriteria: { chargingProfilePurpose: 'LocalGeneration' } },
      ]) {
        expect(memberGuard('ocpp2.1', 'ClearChargingProfile', payload, view)).toEqual({
          kind: 'forwardAfterRoom',
          lift: {},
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
          reaches(memberGuard('ocpp2.1', 'SetVariables', { setVariableData: [item] }, VIEW)),
        ).toBe(false);
      }
    });

    it('holds a 2.1 setpoint TxProfile at the controller and forwards a setpoint station maximum after room', () => {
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
      expect(memberGuard('ocpp2.1', 'SetChargingProfile', payload, VIEW)).toEqual({
        kind: 'holdTxProfile',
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
          {
            stackLevel: 0,
            isControllerId: (id) => IDS.has(id),
            ownGenerationConfirmed: true,
          },
        ),
      ).toMatchObject({ kind: 'forwardAfterRoom', lift: { stationCap: true } });
    });
  });

  describe('the checks behind the schema (defense in depth)', () => {
    it('refuses a profile whose id is not a plain integer or whose purpose is not spelled exactly', () => {
      const p = profile2x().chargingProfile;
      const ids = VIEW.isControllerId;
      expect(profileRefused({ ...p, id: '7' }, false, ids)).toBe(true);
      expect(profileRefused({ ...p, id: 7.5 }, false, ids)).toBe(true);
      expect(profileRefused({ ...p, chargingProfilePurpose: 'txdefaultprofile' }, false, ids)).toBe(
        true,
      );
      expect(profileRefused(p, false, ids)).toBe(false);
    });
  });
});
