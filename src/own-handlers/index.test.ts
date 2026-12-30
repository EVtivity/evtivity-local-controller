// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONTEXT, MemoryConfigStore, memoryLogger, settle } from '../testing/fakes.js';
import { CsmsClock } from '../lib/csms-clock.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { DeviceModel } from '../device-model/index.js';
import { IdleReset } from '../firmware/idle-reset.js';
import { OwnBootFlow, REPORT_CHUNK, createOwnHandlers, type OwnLink } from './index.js';

let scheduler: ManualScheduler;
let calls: { action: string; payload: Record<string, unknown> }[];
let resets: string[];
let budgets: unknown[];
let model: DeviceModel;
let flow: OwnBootFlow;
let handlers: ReturnType<typeof createOwnHandlers>;
let bootStatus: 'Pending' | 'Accepted';
let list: { version: number; entries: Map<string, string>; cacheCleared: number };
let certificate: { dnsName: boolean; forced: number; types: string[] };
let charging: string[];
let firmwareCalls: { kind: string; payload: unknown }[];

const HASH = {
  hashAlgorithm: 'SHA256',
  issuerNameHash: 'aa',
  issuerKeyHash: 'bb',
  serialNumber: '1',
} as const;
let roots: string[];
let ownRequests: number;

beforeEach(async () => {
  scheduler = new ManualScheduler(Date.parse('2026-12-12T10:00:00.000Z'));
  calls = [];
  resets = [];
  budgets = [];
  roots = [];
  ownRequests = 0;
  bootStatus = 'Pending';
  list = { version: 0, entries: new Map(), cacheCleared: 0 };
  certificate = { dnsName: true, forced: 0, types: [] };
  charging = [];
  firmwareCalls = [];
  const link: OwnLink = {
    call(action, payload) {
      calls.push({ action, payload });
      return Promise.resolve(
        action === 'BootNotification'
          ? { status: bootStatus, interval: 10, currentTime: '2026-12-12T10:00:00.000Z' }
          : {},
      );
    },
    connect() {},
    disconnect() {},
  };
  model = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, new MemoryConfigStore());
  const clock = new CsmsClock(scheduler);
  const logger = memoryLogger().logger;
  flow = new OwnBootFlow({
    link,
    gate: { setBlocked() {}, closeAll() {} },
    scheduler,
    clock,
    deviceModel: model,
    chargingStation: { model: 'm', vendorName: 'v', firmwareVersion: 'f' },
    logger,
  });
  const idleReset = new IdleReset({
    charging: () => Promise.resolve([...charging]),
    reset: (type) => resets.push(type),
    scheduler,
    logger,
  });
  handlers = createOwnHandlers({
    deviceModel: model,
    bootFlow: flow,
    link,
    scheduler,
    clock,
    logger,
    onReset: (t) => idleReset.onReset(t),
    firmware: {
      onUpdateFirmware: (req) => {
        firmwareCalls.push({ kind: 'update', payload: req });
        return Promise.resolve({ status: 'Accepted' });
      },
      sendLastStatus: () => {
        firmwareCalls.push({ kind: 'firmwareStatus', payload: null });
        return Promise.resolve();
      },
    },
    publisher: {
      onPublish: (req) => {
        firmwareCalls.push({ kind: 'publish', payload: req });
        return Promise.resolve({ status: 'Accepted' });
      },
      onUnpublish: (checksum) => {
        firmwareCalls.push({ kind: 'unpublish', payload: checksum });
        return Promise.resolve({ status: 'Unpublished' });
      },
      sendLastStatus: () => {
        firmwareCalls.push({ kind: 'publishStatus', payload: null });
        return Promise.resolve();
      },
    },
    onDataTransfer: () => Promise.resolve({ status: 'UnknownVendorId' }),
    budget: {
      set: (request) => {
        budgets.push(request);
        return Promise.resolve('Accepted');
      },
      clear: (request) => {
        budgets.push({ clear: request });
        return Promise.resolve(
          request['chargingProfileId'] === 1_000_000_000 ? 'Accepted' : 'Unknown',
        );
      },
    },
    onCertificateSigned: () => Promise.resolve({ status: 'Rejected', reason: 'no open request' }),
    roots: {
      install: (pem) => {
        if (pem === 'bad') return Promise.resolve('not a root, whatever else it may be');
        roots.push(pem);
        return Promise.resolve(null);
      },
      list: () => roots.map(() => HASH),
      remove: () => Promise.resolve(roots.pop() === undefined ? 'NotFound' : 'Accepted'),
    },
    ownCertificate: {
      request: () => {
        ownRequests++;
        return Promise.resolve();
      },
    },
    lcCertificate: {
      canRequest: () => certificate.dnsName,
      forceRequest: (type) => {
        certificate.forced++;
        certificate.types.push(type ?? 'ec');
        return Promise.resolve('requested');
      },
    },
    authData: {
      listVersion: () => Promise.resolve(list.version),
      writeList: (mode, version, entries) => {
        if (mode === 'Full') list.entries.clear();
        for (const e of entries) {
          if (e.idTokenInfo === null) list.entries.delete(e.idToken);
          else list.entries.set(e.idToken, e.idTokenInfo);
        }
        list.version = version;
        return Promise.resolve();
      },
      clearCache: () => {
        list.cacheCleared++;
        return Promise.resolve();
      },
    },
  });
});

describe('local authorization list on the own connection (LC02.FR.130)', () => {
  const token = (id: string): { idToken: string; type: string } => ({
    idToken: id,
    type: 'ISO14443',
  });

  it('LC02.FR.130 stores a Full list, applies a Differential one and reports its version', async () => {
    await model.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'Functions' },
        attributeValue: 'LocalAuthorizationList,AuthorizationCache',
      },
    ]);
    expect(
      await handlers.handle('SendLocalList', {
        versionNumber: 3,
        updateType: 'Full',
        localAuthorizationList: [
          { idToken: token('A'), idTokenInfo: { status: 'Accepted' } },
          { idToken: token('B'), idTokenInfo: { status: 'Blocked' } },
        ],
      }),
    ).toEqual({ payload: { status: 'Accepted' } });
    expect(
      await handlers.handle('SendLocalList', {
        versionNumber: 4,
        updateType: 'Differential',
        localAuthorizationList: [{ idToken: token('A') }],
      }),
    ).toEqual({ payload: { status: 'Accepted' } });
    expect([...list.entries.keys()]).toEqual(['ISO14443:B']);
    expect(await handlers.handle('GetLocalListVersion', {})).toEqual({
      payload: { versionNumber: 4 },
    });
    // D01.FR.19: a Differential update at or below the current version is refused.
    expect(
      await handlers.handle('SendLocalList', { versionNumber: 4, updateType: 'Differential' }),
    ).toEqual({ payload: { status: 'VersionMismatch' } });
    expect(await handlers.handle('ClearCache', {})).toEqual({ payload: { status: 'Accepted' } });
    expect(list.cacheCleared).toBe(1);
  });

  it('refuses the list while LocalAuthorizationList is off and reports version 0 (D02.FR.03)', async () => {
    list.version = 7;
    expect(
      await handlers.handle('SendLocalList', { versionNumber: 8, updateType: 'Full' }),
    ).toEqual({ payload: { status: 'Failed' } });
    expect(await handlers.handle('GetLocalListVersion', {})).toEqual({
      payload: { versionNumber: 0 },
    });
    // C11.FR.04: the cache is off, so ClearCache is Rejected.
    expect(await handlers.handle('ClearCache', {})).toEqual({ payload: { status: 'Rejected' } });
    expect(list.version).toBe(7);
  });
});

describe('own connection handlers (plan 7.3)', () => {
  it('GetBaseReport answers Accepted, then sends the report in valid NotifyReport parts', async () => {
    const result = await handlers.handle('GetBaseReport', {
      requestId: 7,
      reportBase: 'FullInventory',
    });
    expect(result).toEqual({ payload: { status: 'Accepted' } });
    expect(calls).toEqual([]);
    scheduler.advance(0);
    await settle();
    await settle();
    const reports = calls.filter((c) => c.action === 'NotifyReport');
    const total = model.report('FullInventory').length;
    expect(reports).toHaveLength(Math.ceil(total / REPORT_CHUNK));
    reports.forEach((r, i) => {
      expect(ActionRegistry.NotifyReport.validateRequest(r.payload)).toBe(true);
      expect(r.payload).toMatchObject({ requestId: 7, seqNo: i, tbc: i < reports.length - 1 });
    });
    expect(reports.flatMap((r) => r.payload['reportData'] as unknown[])).toHaveLength(total);
  });

  it('GetReport (B08) answers Accepted and sends only the selected variables in valid NotifyReport parts', async () => {
    const result = await handlers.handle('GetReport', {
      requestId: 9,
      componentVariable: [
        { component: { name: 'LocalController' }, variable: { name: 'Functions' } },
      ],
    });
    expect(result).toEqual({ payload: { status: 'Accepted' } });
    expect('payload' in result && ActionRegistry.GetReport.validateResponse(result.payload)).toBe(
      true,
    );
    scheduler.advance(0);
    await settle();
    await settle();
    const reports = calls.filter((c) => c.action === 'NotifyReport');
    expect(reports).toHaveLength(1);
    expect(ActionRegistry.NotifyReport.validateRequest(reports[0]?.payload)).toBe(true);
    expect(reports[0]?.payload).toMatchObject({ requestId: 9, seqNo: 0, tbc: false });
    expect(reports[0]?.payload['reportData']).toEqual(
      model.customReport(undefined, [
        { component: { name: 'LocalController' }, variable: { name: 'Functions' } },
      ]),
    );
  });

  it('GetReport (B08.FR.15) answers EmptyResultSet and sends nothing when nothing matches', async () => {
    expect(
      await handlers.handle('GetReport', { requestId: 3, componentCriteria: ['Problem'] }),
    ).toEqual({ payload: { status: 'EmptyResultSet' } });
    expect(
      await handlers.handle('GetReport', {
        requestId: 4,
        componentVariable: [{ component: { name: 'ChargingStation' } }],
      }),
    ).toEqual({ payload: { status: 'EmptyResultSet' } });
    scheduler.advance(0);
    await settle();
    expect(calls.filter((c) => c.action === 'NotifyReport')).toEqual([]);
  });

  it('GetReport refuses a request that does not meet the schema (FormatViolation)', async () => {
    expect(await handlers.handle('GetReport', { componentCriteria: ['Problem'] })).toMatchObject({
      error: { code: 'FormatViolation' },
    });
  });

  it('GetVariables and SetVariables answer schema-valid responses', async () => {
    const got = await handlers.handle('GetVariables', {
      getVariableData: [
        { component: { name: 'LocalController' }, variable: { name: 'Functions' } },
      ],
    });
    expect('payload' in got && ActionRegistry.GetVariables.validateResponse(got.payload)).toBe(
      true,
    );
    const put = await handlers.handle('SetVariables', {
      setVariableData: [
        {
          component: { name: 'LocalController' },
          variable: { name: 'Functions' },
          attributeValue: 'AuthorizationCache',
        },
      ],
    });
    expect('payload' in put && ActionRegistry.SetVariables.validateResponse(put.payload)).toBe(
      true,
    );
    expect(model.functions()).toEqual(['AuthorizationCache']);
  });

  it('refuses an invalid request with FormatViolation, an unhandled 2.1 action with NotSupported, an unknown one with NotImplemented', async () => {
    expect(await handlers.handle('GetVariables', { getVariableData: 'x' })).toMatchObject({
      error: { code: 'FormatViolation' },
    });
    expect(
      await handlers.handle('GetLog', {
        logType: 'DiagnosticsLog',
        requestId: 1,
        log: { remoteLocation: 'https://x' },
      }),
    ).toMatchObject({
      error: { code: 'NotSupported' },
    });
    expect(await handlers.handle('FlyToTheMoon', {})).toMatchObject({
      error: { code: 'NotImplemented' },
    });
  });

  it('Reset answers Accepted and restarts after the reply; a reset of an EVSE is refused', async () => {
    expect(await handlers.handle('Reset', { type: 'Immediate', evseId: 1 })).toEqual({
      payload: { status: 'Rejected' },
    });
    expect(await handlers.handle('Reset', { type: 'OnIdle' })).toEqual({
      payload: { status: 'Accepted' },
    });
    expect(resets).toEqual([]);
    scheduler.advance(0);
    expect(resets).toEqual(['OnIdle']);
  });

  it('U2 Reset OnIdle while a member charges answers Scheduled and restarts only after the last session ended', async () => {
    charging = ['CS01'];
    expect(await handlers.handle('Reset', { type: 'OnIdle' })).toEqual({
      payload: { status: 'Scheduled' },
    });
    scheduler.advance(60_000);
    await settle();
    scheduler.advance(0);
    expect(resets).toEqual([]);
    charging = [];
    scheduler.advance(5_000);
    await settle();
    scheduler.advance(0);
    expect(resets).toEqual(['OnIdle']);
  });

  it('U2 Reset Immediate is the operator force: it restarts while a member charges', async () => {
    charging = ['CS01'];
    expect(await handlers.handle('Reset', { type: 'Immediate' })).toEqual({
      payload: { status: 'Accepted' },
    });
    scheduler.advance(0);
    expect(resets).toEqual(['Immediate']);
  });

  it('U2 a scheduled OnIdle reset is replaced by a later Immediate one, which restarts once', async () => {
    charging = ['CS01'];
    await handlers.handle('Reset', { type: 'OnIdle' });
    await handlers.handle('Reset', { type: 'Immediate' });
    scheduler.advance(0);
    charging = [];
    scheduler.advance(30_000);
    await settle();
    scheduler.advance(0);
    expect(resets).toEqual(['Immediate']);
  });

  it('routes UpdateFirmware, PublishFirmware and UnpublishFirmware and triggers both firmware statuses', async () => {
    const fw = {
      requestId: 4,
      firmware: { location: 'x', retrieveDateTime: '2026-12-12T10:00:00.000Z' },
    };
    expect(await handlers.handle('UpdateFirmware', fw)).toEqual({
      payload: { status: 'Accepted' },
    });
    expect(
      await handlers.handle('PublishFirmware', {
        location: 'https://files.example/fw.bin',
        checksum: '0'.repeat(32),
        requestId: 5,
      }),
    ).toEqual({ payload: { status: 'Accepted' } });
    expect(await handlers.handle('UnpublishFirmware', { checksum: '0'.repeat(32) })).toEqual({
      payload: { status: 'Unpublished' },
    });
    expect(
      await handlers.handle('TriggerMessage', { requestedMessage: 'FirmwareStatusNotification' }),
    ).toEqual({ payload: { status: 'Accepted' } });
    expect(
      await handlers.handle('TriggerMessage', {
        requestedMessage: 'PublishFirmwareStatusNotification',
      }),
    ).toEqual({ payload: { status: 'Accepted' } });
    scheduler.advance(0);
    expect(firmwareCalls.map((c) => c.kind)).toEqual([
      'update',
      'publish',
      'unpublish',
      'firmwareStatus',
      'publishStatus',
    ]);
  });

  it('TriggerMessage BootNotification runs a Triggered boot, refused once the boot was accepted (F06.FR.17)', async () => {
    expect(
      await handlers.handle('TriggerMessage', { requestedMessage: 'BootNotification' }),
    ).toEqual({ payload: { status: 'Accepted' } });
    flow.onConnected();
    await settle();
    scheduler.advance(0);
    await settle();
    expect(
      calls.filter((c) => c.action === 'BootNotification').map((c) => c.payload['reason']),
    ).toContain('Triggered');
    bootStatus = 'Accepted';
    await flow.boot();
    expect(flow.state()).toBe('accepted');
    expect(
      await handlers.handle('TriggerMessage', { requestedMessage: 'BootNotification' }),
    ).toEqual({ payload: { status: 'Rejected' } });
    expect(await handlers.handle('TriggerMessage', { requestedMessage: 'MeterValues' })).toEqual({
      payload: { status: 'NotImplemented' },
    });
    expect(
      await handlers.handle('TriggerMessage', { requestedMessage: 'Heartbeat', evse: { id: 1 } }),
    ).toEqual({ payload: { status: 'Rejected' } });
  });

  const lcCertificateTrigger = {
    requestedMessage: 'SignChargingStationCertificate',
    customData: {
      vendorId: 'org.openchargealliance.othercertificate',
      otherCertificateType: 'LCCertificate',
    },
  };

  it('TriggerMessage of the LCCertificate answers Accepted and requests a new certificate after the reply (LCD-53)', async () => {
    expect(await handlers.handle('TriggerMessage', lcCertificateTrigger)).toEqual({
      payload: { status: 'Accepted' },
    });
    expect(certificate.forced).toBe(0);
    scheduler.advance(0);
    await settle();
    // A00.FR.421: one request for each key type.
    expect(certificate.types).toEqual(['ec', 'rsa']);
  });

  it('TriggerMessage SignChargingStationCertificate is Rejected with other customData, for an EVSE, or without a DNS name (LCD-53)', async () => {
    for (const request of [
      {
        requestedMessage: 'SignChargingStationCertificate',
        customData: {
          vendorId: 'org.openchargealliance.othercertificate',
          otherCertificateType: 'V2GCertificate',
        },
      },
      {
        requestedMessage: 'SignChargingStationCertificate',
        customData: { vendorId: 'com.example', otherCertificateType: 'LCCertificate' },
      },
      { ...lcCertificateTrigger, evse: { id: 1 } },
    ]) {
      expect(await handlers.handle('TriggerMessage', request)).toEqual({
        payload: { status: 'Rejected' },
      });
    }
    certificate.dnsName = false;
    expect(await handlers.handle('TriggerMessage', lcCertificateTrigger)).toEqual({
      payload: { status: 'Rejected' },
    });
    scheduler.advance(0);
    expect(certificate.forced).toBe(0);
  });
});

describe('the zone budget on the own connection (plan 8.4, safety spec 10.6)', () => {
  const profile = {
    evseId: 0,
    chargingProfile: {
      id: 1_000_000_000,
      stackLevel: 1,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          chargingRateUnit: 'A',
          startSchedule: '2026-12-15T00:00:00Z',
          chargingSchedulePeriod: [{ startPeriod: 0, limit: 40 }],
        },
      ],
    },
  };

  it('hands a validated SetChargingProfile to the budget and answers its status', async () => {
    const result = await handlers.handle('SetChargingProfile', profile);
    expect(result).toEqual({ payload: { status: 'Accepted' } });
    expect(budgets).toEqual([profile]);
  });

  it('refuses an invalid SetChargingProfile before the budget sees it', async () => {
    const result = await handlers.handle('SetChargingProfile', { evseId: 0 });
    expect(result).toMatchObject({ error: { code: 'FormatViolation' } });
    expect(budgets).toEqual([]);
  });

  it('hands every validated ClearChargingProfile to the budget and answers its status', async () => {
    const byId = { chargingProfileId: 1_000_000_000 };
    const byPurpose = {
      chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
    };
    expect(await handlers.handle('ClearChargingProfile', byId)).toEqual({
      payload: { status: 'Accepted' },
    });
    expect(await handlers.handle('ClearChargingProfile', byPurpose)).toEqual({
      payload: { status: 'Unknown' },
    });
    expect(budgets).toEqual([{ clear: byId }, { clear: byPurpose }]);
  });
});

describe('the certificates of the controller itself (M03 to M05, A02)', () => {
  const payload = async (action: string, request: unknown) => {
    const result = await handlers.handle(action, request);
    return 'payload' in result ? result.payload : result;
  };
  const ask = { certificateType: ['CSMSRootCertificate'] };

  it('installs, lists and deletes CSMS roots, and no other kind', async () => {
    expect(await payload('GetInstalledCertificateIds', ask)).toEqual({ status: 'NotFound' });
    const install = (certificateType: string, certificate: string) =>
      payload('InstallCertificate', { certificateType, certificate });
    expect(await install('CSMSRootCertificate', 'root')).toEqual({ status: 'Accepted' });
    expect(await install('V2GRootCertificate', 'root')).toEqual({ status: 'Rejected' });
    expect(await install('CSMSRootCertificate', 'bad')).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'not a root, whatever' },
    });
    const chain = [{ certificateType: 'CSMSRootCertificate', certificateHashData: HASH }];
    const listed = { status: 'Accepted', certificateHashDataChain: chain };
    expect(await payload('GetInstalledCertificateIds', ask)).toEqual(listed);
    // Without a type every certificate is asked for.
    expect(await payload('GetInstalledCertificateIds', {})).toEqual(listed);
    const other = { certificateType: ['V2GRootCertificate'] };
    expect(await payload('GetInstalledCertificateIds', other)).toEqual({ status: 'NotFound' });
    const remove = { certificateHashData: HASH };
    expect(await payload('DeleteCertificate', remove)).toEqual({ status: 'Accepted' });
    expect(await payload('DeleteCertificate', remove)).toEqual({ status: 'NotFound' });
  });

  it('asks for its client certificate on a trigger without customData', async () => {
    const trigger = { requestedMessage: 'SignChargingStationCertificate' };
    expect(await payload('TriggerMessage', trigger)).toEqual({ status: 'Accepted' });
    scheduler.advance(0);
    expect([ownRequests, certificate.forced]).toEqual([1, 0]);
  });
});
