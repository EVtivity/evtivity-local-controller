// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONTEXT, MemoryConfigStore, memoryLogger, settle } from '../testing/fakes.js';
import { CsmsClock } from '../lib/csms-clock.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { DeviceModel } from '../device-model/index.js';
import { OwnBootFlow, REPORT_CHUNK, createOwnHandlers, type OwnLink } from './index.js';

let scheduler: ManualScheduler;
let calls: { action: string; payload: Record<string, unknown> }[];
let resets: string[];
let model: DeviceModel;
let flow: OwnBootFlow;
let handlers: ReturnType<typeof createOwnHandlers>;
let bootStatus: 'Pending' | 'Accepted';

beforeEach(async () => {
  scheduler = new ManualScheduler(Date.parse('2026-12-12T10:00:00.000Z'));
  calls = [];
  resets = [];
  bootStatus = 'Pending';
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
  handlers = createOwnHandlers({
    deviceModel: model,
    bootFlow: flow,
    link,
    scheduler,
    clock,
    logger,
    onReset: (t) => resets.push(t),
    onDataTransfer: () => Promise.resolve({ status: 'UnknownVendorId' }),
    onCertificateSigned: () => Promise.resolve({ status: 'Rejected', reason: 'no open request' }),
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
    expect(await handlers.handle('ClearCache', {})).toMatchObject({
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
});
