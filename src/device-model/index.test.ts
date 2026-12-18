// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONTEXT, MemoryConfigStore } from '../testing/fakes.js';
import { DeviceModel, FUNCTIONS_KEY, VARIABLES } from './index.js';

let store: MemoryConfigStore;
let model: DeviceModel;
let depth = 0;

beforeEach(async () => {
  store = new MemoryConfigStore();
  depth = 0;
  model = await DeviceModel.load(CONTEXT, { queueDepth: () => depth }, store);
});

const set = (component: string, variable: string, attributeValue: string, instance?: string) =>
  model.set([
    {
      component: { name: component },
      variable: instance === undefined ? { name: variable } : { name: variable, instance },
      attributeValue,
    },
  ]);

const get = (component: string, variable: string): string | undefined =>
  model.get([{ component: { name: component }, variable: { name: variable } }])[0]?.attributeValue;

describe('the LC device model reports (plan 7.5)', () => {
  it('LC.011 a full report holds no ChargingStation, EVSE or Connector component', () => {
    const names = new Set(model.report('FullInventory').map((e) => e.component.name));
    for (const forbidden of ['ChargingStation', 'EVSE', 'Connector']) {
      expect(names.has(forbidden)).toBe(false);
    }
    expect(model.report('FullInventory').every((e) => e.component.evse === undefined)).toBe(true);
    expect(
      VARIABLES.some((d) => ['ChargingStation', 'EVSE', 'Connector'].includes(d.component)),
    ).toBe(false);
  });

  it('LC.012 the report holds LocalController.Functions with the supported functions as its values list', () => {
    const entry = model
      .report('FullInventory')
      .find((e) => e.component.name === 'LocalController' && e.variable.name === 'Functions');
    expect(entry?.variableCharacteristics).toMatchObject({
      dataType: 'MemberList',
      valuesList: 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList,Proxy',
    });
    expect(entry?.variableAttribute[0]).toMatchObject({ value: 'Proxy', mutability: 'ReadWrite' });
  });

  it('LC.014 Functions reads Proxy while nothing else is active, and is always reported', () => {
    expect(model.functions()).toEqual(['Proxy']);
    for (const base of ['FullInventory', 'ConfigurationInventory'] as const) {
      expect(model.report(base).some((e) => e.variable.name === 'Functions')).toBe(true);
    }
  });

  it('every report entry is valid OCPP 2.1 NotifyReport data', () => {
    for (const base of ['FullInventory', 'ConfigurationInventory', 'SummaryInventory'] as const) {
      const request = {
        requestId: 1,
        generatedAt: '2026-12-12T00:00:00.000Z',
        seqNo: 0,
        reportData: model.report(base),
      };
      expect(ActionRegistry.NotifyReport.validateRequest(request), base).toBe(true);
    }
    expect(
      model
        .report('SummaryInventory')
        .every((e) => ['Available', 'Enabled'].includes(e.variable.name)),
    ).toBe(true);
    expect(
      model
        .report('ConfigurationInventory')
        .every((e) => e.variableAttribute[0]?.mutability !== 'ReadOnly'),
    ).toBe(true);
  });

  it('reports live values (queue depth) at read time', () => {
    depth = 17;
    expect(get('EVtivityLocalController', 'QueueDepth')).toBe('17');
  });

  it('U4: ZoneConfigHash names the hash of a readable configuration only', async () => {
    const hash = 'c'.repeat(64);
    const zone = {
      schemaVersion: 1,
      hash,
      strategy: 'equal_share',
      root: {
        type: 'panel',
        id: 'pnl',
        name: 'Zone',
        maxContinuousKw: 50,
        safetyMarginKw: 0,
        unmanagedLoadKw: 0,
        supplyLoadKw: 0,
        supplySinglePhaseLoadKw: 0,
        localGenerationKw: 0,
        phases: 3,
        breakerRatingAmps: 80,
        voltageV: 230,
        oversubscriptionRatio: 1,
        phaseConnections: null,
        perPhaseCapacityKw: null,
        stations: [],
        children: [],
      },
    };
    expect(get('EVtivityLocalController', 'ZoneConfigHash')).toBe('');
    await model.setInternal({ 'lc:zoneConfig': JSON.stringify(zone), 'lc:zoneConfigHash': hash });
    expect(get('EVtivityLocalController', 'ZoneConfigHash')).toBe(hash);
    for (const unreadable of [
      '{"schemaVersion":1,',
      JSON.stringify({ ...zone, schemaVersion: 2 }),
    ]) {
      await model.setInternal({ 'lc:zoneConfig': unreadable, 'lc:zoneConfigHash': hash });
      expect(get('EVtivityLocalController', 'ZoneConfigHash')).toBe('');
    }
  });
});

describe('functions and the controller variables (LC01, LC02, LC03)', () => {
  it('LC01.FR.010 SmartChargingCtrlr.Enabled is true exactly when LocalLoadBalancing is active', async () => {
    expect(get('SmartChargingCtrlr', 'Enabled')).toBe('false');
    // A store written by a build that supports it (plan Phase 5).
    store.values.set(FUNCTIONS_KEY, 'AuthorizationCache');
    const other = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, store);
    expect(other.value('SmartChargingCtrlr', 'Enabled')).toBe('false');
    store.values.set(FUNCTIONS_KEY, 'LocalLoadBalancing');
    const later = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, store);
    expect(later.value('SmartChargingCtrlr', 'Enabled')).toBe('true');
    expect(later.hasFunction('LocalLoadBalancing')).toBe(true);
  });

  it('offers LocalLoadBalancing with the zone cycle, never beside Proxy (LCD-54)', async () => {
    const [refused] = await set('LocalController', 'Functions', 'LocalLoadBalancing,Proxy');
    expect(refused?.attributeStatus).toBe('Rejected');
    const [result] = await set('LocalController', 'Functions', 'LocalLoadBalancing');
    expect(result?.attributeStatus).toBe('Accepted');
    expect(model.functions()).toEqual(['LocalLoadBalancing']);
    expect(get('SmartChargingCtrlr', 'Enabled')).toBe('true');
  });

  it('LC02.FR.010 reports AuthCacheCtrlr.Available as true', () => {
    expect(get('AuthCacheCtrlr', 'Available')).toBe('true');
  });

  it('LC02.FR.020 reports AuthCacheCtrlr.Enabled true and Functions with AuthorizationCache once enabled', async () => {
    expect(get('AuthCacheCtrlr', 'Enabled')).toBe('false');
    const [result] = await set('LocalController', 'Functions', 'AuthorizationCache');
    expect(result?.attributeStatus).toBe('Accepted');
    expect(get('AuthCacheCtrlr', 'Enabled')).toBe('true');
    expect(get('LocalController', 'Functions')).toBe('AuthorizationCache');
  });

  it('LC02.FR.100 reports LocalAuthListCtrlr.Available as true', () => {
    expect(get('LocalAuthListCtrlr', 'Available')).toBe('true');
  });

  it('LC02.FR.110 reports LocalAuthListCtrlr.Enabled true and Functions with LocalAuthorizationList once enabled', async () => {
    await set('LocalController', 'Functions', 'AuthorizationCache,LocalAuthorizationList');
    expect(get('LocalAuthListCtrlr', 'Enabled')).toBe('true');
    expect(model.functions()).toEqual(['AuthorizationCache', 'LocalAuthorizationList']);
  });

  it('LC03.FR.030 refuses Proxy combined with any other function', async () => {
    const [result] = await set('LocalController', 'Functions', 'Proxy,AuthorizationCache');
    expect(result).toMatchObject({
      attributeStatus: 'Rejected',
      attributeStatusInfo: {
        reasonCode: 'InvalidValue',
        additionalInfo: 'Proxy cannot be combined',
      },
    });
    expect(model.functions()).toEqual(['Proxy']);
  });

  it('refuses an empty, repeated or unknown function', async () => {
    for (const value of ['', 'Proxy,,', 'AuthorizationCache,AuthorizationCache', 'Billing']) {
      const [result] = await set('LocalController', 'Functions', value);
      expect(result?.attributeStatus, value).toBe('Rejected');
    }
  });
});

describe('GetVariables and SetVariables (B05, B06)', () => {
  it('answers unknown components and variables and unsupported attribute types', async () => {
    expect(
      model.get([{ component: { name: 'EVSE' }, variable: { name: 'Power' } }])[0]?.attributeStatus,
    ).toBe('UnknownComponent');
    expect(
      model.get([{ component: { name: 'LocalController' }, variable: { name: 'Nope' } }])[0]
        ?.attributeStatus,
    ).toBe('UnknownVariable');
    expect(
      model.get([
        {
          component: { name: 'LocalController' },
          variable: { name: 'Functions' },
          attributeType: 'Target',
        },
      ])[0]?.attributeStatus,
    ).toBe('NotSupportedAttributeType');
    const [unknown] = await set('ChargingStation', 'Available', 'true');
    expect(unknown?.attributeStatus).toBe('UnknownComponent');
  });

  it('refuses writes to ReadOnly variables and values outside the data type or limits', async () => {
    expect((await set('LocalController', 'Enabled', 'false'))[0]?.attributeStatus).toBe('Rejected');
    expect((await set('SmartChargingCtrlr', 'Enabled', 'true'))[0]?.attributeStatus).toBe(
      'Rejected',
    );
    expect(
      (await set('LocalController', 'AcceptConnectionWithoutAuthentication', 'yes'))[0]
        ?.attributeStatus,
    ).toBe('Rejected');
    expect(
      (await set('LocalController', 'LocalBootNotificationResponse', 'Maybe'))[0]?.attributeStatus,
    ).toBe('Rejected');
    expect(
      (await set('LocalController', 'CredentialsCacheLifeTime', '5'))[0]?.attributeStatus,
    ).toBe('Rejected');
    expect(
      (await set('LocalController', 'OcppLcUrl', 'ws://lc01.site.example/ocpp'))[0]
        ?.attributeStatus,
    ).toBe('Rejected');
    expect(store.writes).toBe(0);
  });

  it('persists accepted values in one commit and answers RebootRequired for the TLS port', async () => {
    const results = await model.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'LocalBootNotificationResponse' },
        attributeValue: 'Accepted',
      },
      {
        component: { name: 'LocalController' },
        variable: { name: 'OcppLcTlsPort' },
        attributeValue: '9443',
      },
      {
        component: { name: 'OCPPCommCtrlr' },
        variable: { name: 'MessageTimeout', instance: 'Default' },
        attributeValue: '45',
      },
    ]);
    expect(results.map((r) => r.attributeStatus)).toEqual([
      'Accepted',
      'RebootRequired',
      'Accepted',
    ]);
    expect(store.writes).toBe(1);
    const reloaded = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, store);
    expect(reloaded.value('LocalController', 'LocalBootNotificationResponse')).toBe('Accepted');
    expect(reloaded.integer('OCPPCommCtrlr', 'MessageTimeout', 'Default')).toBe(45);
    const response = { setVariableResult: results };
    expect(ActionRegistry.SetVariables.validateResponse(response)).toBe(true);
  });

  it('refuses timer values above their maximums, and the LC own writes obey them too (L2)', async () => {
    for (const [variable, instance, max] of [
      ['HeartbeatInterval', undefined, 86_400],
      ['OfflineThreshold', undefined, 86_400],
      ['MessageTimeout', 'Default', 600],
      ['WebSocketPingInterval', undefined, 3_600],
    ] as const) {
      const variableRef =
        instance === undefined ? { name: variable } : { name: variable, instance };
      const [above] = await model.set([
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: variableRef,
          attributeValue: String(max + 1),
        },
      ]);
      expect(above?.attributeStatus, variable).toBe('Rejected');
      const [atMax] = await model.set([
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: variableRef,
          attributeValue: String(max),
        },
      ]);
      expect(atMax?.attributeStatus, variable).toBe('Accepted');
    }
    await expect(
      model.setOwn([
        { component: 'OCPPCommCtrlr', variable: 'HeartbeatInterval', value: '99999999999999' },
      ]),
    ).rejects.toThrow(/above the maximum/);
  });

  it('refuses the health port and out-of-range values for OcppLcTlsPort (M3)', async () => {
    for (const value of ['8081', '0', '65536', '-1']) {
      const [result] = await model.set([
        {
          component: { name: 'LocalController' },
          variable: { name: 'OcppLcTlsPort' },
          attributeValue: value,
        },
      ]);
      expect(result?.attributeStatus, value).toBe('Rejected');
    }
    expect(store.writes).toBe(0);
  });

  it('defaults follow the plan: Pending local boot, no unauthenticated connects, unknown ids refused', () => {
    expect(get('LocalController', 'LocalBootNotificationResponse')).toBe('Pending');
    expect(get('LocalController', 'AcceptConnectionWithoutAuthentication')).toBe('false');
    expect(get('AuthCtrlr', 'OfflineTxForUnknownIdEnabled')).toBe('false');
    expect(get('LocalController', 'OcppLcUrl')).toBe('wss://lc01.site.example/ocpp');
    expect(get('LocalController', 'OcppLcPort')).toBeUndefined();
    expect(
      model.get([
        {
          component: { name: 'CustomizationCtrlr' },
          variable: {
            name: 'CustomImplementationEnabled',
            instance: 'org.openchargealliance.othercertificate',
          },
        },
      ])[0]?.attributeValue,
    ).toBe('true');
  });

  it('notifies listeners of accepted changes only', async () => {
    const seen: string[][] = [];
    model.onChange((keys) => seen.push(keys));
    await set('LocalController', 'Enabled', 'false');
    await set('LocalController', 'AcceptConnectionWithoutAuthentication', 'true');
    expect(seen).toEqual([['dm:LocalController.AcceptConnectionWithoutAuthentication']]);
  });
});
