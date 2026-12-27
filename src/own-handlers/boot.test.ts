// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { ActionRegistry } from '@evtivity/ocpp-protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { CONTEXT, MemoryConfigStore, memoryLogger, settle } from '../testing/fakes.js';
import { CsmsClock } from '../lib/csms-clock.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { DeviceModel } from '../device-model/index.js';
import {
  BOOT_ERROR_RETRY_MS,
  MAX_INTERVAL_S,
  OwnBootFlow,
  type MemberLinkGate,
  type OwnLink,
} from './boot.js';

type Reply = Record<string, unknown> | Error;

class FakeLink implements OwnLink {
  calls: { action: string; payload: Record<string, unknown> }[] = [];
  replies = new Map<string, Reply[]>();
  connected = false;
  connects = 0;
  disconnects: string[] = [];
  flow!: OwnBootFlow;

  call(action: string, payload: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.calls.push({ action, payload });
    const next = this.replies.get(action)?.shift() ?? new Error(`no reply scripted for ${action}`);
    return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
  }
  connect(): void {
    this.connects++;
    this.connected = true;
    this.flow.onConnected();
  }
  disconnect(reason: string): void {
    this.connected = false;
    this.disconnects.push(reason);
    this.flow.onDisconnected();
  }
  script(action: string, ...replies: Reply[]): void {
    this.replies.set(action, [...(this.replies.get(action) ?? []), ...replies]);
  }
  actions(): string[] {
    return this.calls.map((c) => c.action);
  }
}

class GateSpy implements MemberLinkGate {
  blocked = false;
  closed: string[] = [];
  setBlocked(blocked: boolean): void {
    this.blocked = blocked;
  }
  closeAll(reason: string): void {
    this.closed.push(reason);
  }
}

const NOW = Date.parse('2026-12-12T10:00:00.000Z');
const boot = (status: string, interval = 300, currentTime = '2026-12-12T10:00:05.000Z') => ({
  status,
  interval,
  currentTime,
});

let scheduler: ManualScheduler;
let link: FakeLink;
let gate: GateSpy;
let model: DeviceModel;
let clock: CsmsClock;
let flow: OwnBootFlow;

beforeEach(async () => {
  scheduler = new ManualScheduler(NOW);
  link = new FakeLink();
  gate = new GateSpy();
  model = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, new MemoryConfigStore());
  clock = new CsmsClock(scheduler);
  flow = new OwnBootFlow({
    link,
    gate,
    scheduler,
    clock,
    deviceModel: model,
    chargingStation: {
      model: 'Local Controller',
      vendorName: 'EVtivity',
      firmwareVersion: '0.1.0',
    },
    logger: memoryLogger().logger,
  });
  link.flow = flow;
});

describe('the own BootNotification flow (plan 7.5, 12)', () => {
  it('LC.010 sends a valid OCPP 2.1 BootNotification on its own connection and heartbeats at the accepted interval', async () => {
    link.script('BootNotification', boot('Accepted', 120));
    link.script('Heartbeat', { currentTime: '2026-12-12T10:02:10.000Z' });
    link.connect();
    await settle();
    expect(flow.state()).toBe('accepted');
    expect(ActionRegistry.BootNotification.validateRequest(link.calls[0]?.payload)).toBe(true);
    expect(link.calls[0]?.payload).toMatchObject({
      reason: 'PowerUp',
      chargingStation: { vendorName: 'EVtivity' },
    });
    expect(model.integer('OCPPCommCtrlr', 'HeartbeatInterval')).toBe(120);
    expect(clock.offsetMs()).toBe(5000);
    scheduler.advance(119_999);
    expect(link.actions()).toEqual(['BootNotification']);
    scheduler.advance(1);
    await settle();
    expect(link.actions()).toEqual(['BootNotification', 'Heartbeat']);
    // The Heartbeat reply moves the clock (10.3 clock drift).
    expect(clock.offsetMs()).toBe(10_000);
  });

  it('caps a huge boot interval at one day for the heartbeat and the Pending retry (L2)', async () => {
    link.script('BootNotification', boot('Pending', 10 ** 12), boot('Accepted', 10 ** 12));
    link.script('Heartbeat', { currentTime: '2026-12-12T10:00:05.000Z' });
    link.connect();
    await settle();
    expect(flow.state()).toBe('pending');
    scheduler.advance(MAX_INTERVAL_S * 1000 - 1);
    expect(link.actions()).toEqual(['BootNotification']);
    scheduler.advance(1);
    await settle();
    expect(flow.state()).toBe('accepted');
    expect(model.integer('OCPPCommCtrlr', 'HeartbeatInterval')).toBe(MAX_INTERVAL_S);
    scheduler.advance(MAX_INTERVAL_S * 1000);
    await settle();
    expect(link.actions()).toEqual(['BootNotification', 'BootNotification', 'Heartbeat']);
  });

  it('sends no second BootNotification on a reconnect after an accepted boot', async () => {
    link.script('BootNotification', boot('Accepted'));
    link.connect();
    await settle();
    link.disconnect('network');
    link.connect();
    await settle();
    expect(link.actions()).toEqual(['BootNotification']);
  });

  it('LC.015 a Rejected boot closes every CSMS connection and opens none until a reply that is not Rejected', async () => {
    link.script('BootNotification', boot('Rejected', 60), boot('Accepted'));
    link.connect();
    await settle();
    expect(flow.state()).toBe('rejected');
    expect(gate.blocked).toBe(true);
    expect(gate.closed).toHaveLength(1);
    expect(link.disconnects).toEqual(['boot rejected']);
    expect(link.connected).toBe(false);
    scheduler.advance(59_999);
    expect(link.connects).toBe(1);
    expect(gate.blocked).toBe(true);
    scheduler.advance(1);
    await settle();
    expect(link.connects).toBe(2);
    expect(flow.state()).toBe('accepted');
    expect(gate.blocked).toBe(false);
  });

  it('LC.015 a Pending reply after a Rejected one lets member connections open again', async () => {
    link.script('BootNotification', boot('Rejected', 10), boot('Pending', 10));
    link.connect();
    await settle();
    scheduler.advance(10_000);
    await settle();
    expect(flow.state()).toBe('pending');
    expect(gate.blocked).toBe(false);
  });

  it('LC.016 a Pending boot leaves member connections alone and asks again after the interval', async () => {
    link.script('BootNotification', boot('Pending', 30), boot('Accepted'));
    link.connect();
    await settle();
    expect(flow.state()).toBe('pending');
    expect(gate.blocked).toBe(false);
    expect(gate.closed).toEqual([]);
    expect(link.disconnects).toEqual([]);
    // No Heartbeat while Pending.
    scheduler.advance(29_999);
    expect(link.actions()).toEqual(['BootNotification']);
    scheduler.advance(1);
    await settle();
    expect(link.actions()).toEqual(['BootNotification', 'BootNotification']);
    expect(flow.state()).toBe('accepted');
  });

  it('retries a failed or invalid BootNotification after the error wait', async () => {
    link.script('BootNotification', new Error('timeout'), { status: 'Maybe' }, boot('Accepted'));
    link.connect();
    await settle();
    expect(flow.state()).toBe('idle');
    scheduler.advance(BOOT_ERROR_RETRY_MS);
    await settle();
    expect(flow.state()).toBe('idle');
    scheduler.advance(BOOT_ERROR_RETRY_MS);
    await settle();
    expect(flow.state()).toBe('accepted');
    expect(link.actions()).toEqual(['BootNotification', 'BootNotification', 'BootNotification']);
  });

  it('a Triggered reason goes out once, then PowerUp again', async () => {
    link.script('BootNotification', boot('Pending', 5), boot('Pending', 5));
    link.connect();
    await settle();
    flow.setReason('Triggered');
    void flow.boot();
    await settle();
    expect(link.calls.map((c) => c.payload['reason'])).toEqual(['PowerUp', 'Triggered']);
  });

  it('never rejects when the store fails to keep the accepted interval (the LC is stopping)', async () => {
    const failing = new MemoryConfigStore();
    failing.setConfig = () => Promise.reject(new Error('the store worker stopped'));
    const failingModel = await DeviceModel.load(CONTEXT, { queueDepth: () => 0 }, failing);
    const failingFlow = new OwnBootFlow({
      link,
      gate,
      scheduler,
      clock,
      deviceModel: failingModel,
      chargingStation: { model: 'm', vendorName: 'v', firmwareVersion: 'f' },
      logger: memoryLogger().logger,
    });
    link.flow = failingFlow;
    link.script('BootNotification', boot('Accepted', 120), boot('Accepted', 120));
    link.connect();
    await settle();
    await expect(failingFlow.boot()).resolves.toBeUndefined();
    expect(failingFlow.state()).toBe('accepted');
    expect(link.actions()).toEqual(['BootNotification', 'BootNotification']);
  });
});
