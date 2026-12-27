// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Local power sharing (plan Phase 5, safety spec 10.6): a whole controller in-process between a
// TLS CSMS stub and TLS test stations. The stub sends the zone configuration and the budget on
// the controller's own connection; the members get station limits within the budget, raises
// only after cuts, and the controller reports its zone status.

import { SimStation } from '../../src/testing/sim-station.js';
import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { CsmsStub, acceptingCsms, waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const PASSWORD = 'station-password-1';
const HASH = 'd'.repeat(64);
let pki: TestPki;
let stub: CsmsStub;
let lc: TestController | undefined;
let firstConnection = 0;
/** OCPP 1.6 transaction ids the stub hands out. */
let v16Transactions = 0;

beforeAll(async () => {
  pki = createTestPki();
  stub = new CsmsStub({
    pki,
    authorize: (identity, authorization) => {
      if (identity === 'LC01') return null;
      const expected = `Basic ${Buffer.from(`${identity}:${PASSWORD}`).toString('base64')}`;
      return authorization === expected ? null : 401;
    },
    answer: (identity, action) => {
      const own = acceptingCsms('LC01')(identity, action);
      if (own !== undefined) return own;
      if (identity === 'LC01') {
        if (action === 'DataTransfer') return { status: 'Accepted' };
        return action === 'SecurityEventNotification' ? {} : undefined;
      }
      if (action === 'BootNotification') {
        return { status: 'Accepted', interval: 300, currentTime: new Date().toISOString() };
      }
      if (action === 'StartTransaction') {
        return { transactionId: ++v16Transactions, idTagInfo: { status: 'Accepted' } };
      }
      return {};
    },
  });
  await stub.start();
});

afterAll(async () => {
  await stub.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  firstConnection = stub.connections.length;
  await lc?.stop();
  lc = undefined;
});

function member(n: number): Record<string, unknown> {
  return {
    id: `sta_${String(n)}`,
    stationId: `CS0${String(n)}`,
    circuitId: 'c1',
    maxPowerKw: 22,
    loadPriority: 1,
    configuredMinPowerKw: 0,
    rateUnit: 'A',
    supportedRateUnits: ['A', 'W'],
    profileId: 100,
    ocppProtocol: 'ocpp2.1',
    ocpp2x: true,
    limitMethod: 'station_max',
    balancingMode: 'station',
    circuitVoltageV: 230,
    circuitPhases: 3,
    circuitCapacityKw: 40,
    hasAcEvse: true,
    stationEvses: [
      { evseNumber: 1, unitId: null, kind: 'ac', typedKind: 'ac', ratingA: 32, ratingKw: 22 },
    ],
  };
}

const NODE = {
  safetyMarginKw: 0,
  unmanagedLoadKw: 0,
  supplyLoadKw: 0,
  supplySinglePhaseLoadKw: 0,
  localGenerationKw: 0,
  phases: 3,
  voltageV: 230,
  oversubscriptionRatio: 1,
  phaseConnections: null,
  perPhaseCapacityKw: null,
};

const ZONE = {
  schemaVersion: 2,
  hash: HASH,
  strategy: 'equal_share',
  root: {
    ...NODE,
    type: 'panel',
    id: 'pnl',
    name: 'Zone',
    maxContinuousKw: 50,
    breakerRatingAmps: 80,
    stations: [],
    children: [
      {
        ...NODE,
        type: 'circuit',
        id: 'c1',
        name: 'C1',
        maxContinuousKw: 40,
        breakerRatingAmps: 63,
        stations: [member(1), member(2)],
        children: [],
      },
    ],
  },
};

function budget(amps: number): Record<string, unknown> {
  return {
    evseId: 0,
    chargingProfile: {
      // The CSMS load management profile id (LOAD_MANAGEMENT_PROFILE_ID): the only budget (I14).
      id: 1_000_000_000,
      stackLevel: 1,
      chargingProfilePurpose: 'ChargingStationMaxProfile',
      chargingProfileKind: 'Absolute',
      chargingSchedule: [
        {
          id: 1,
          chargingRateUnit: 'A',
          startSchedule: new Date().toISOString(),
          chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }],
        },
      ],
    },
  };
}

/** Sends a CSMS call on the controller's own connection and resolves its reply payload. */
async function csmsCall(action: string, payload: unknown): Promise<Record<string, unknown>> {
  const own = stub.connections.slice(firstConnection).find((c) => c.identity === 'LC01');
  if (own === undefined) throw new Error('no own connection');
  const id = `csms-${String(Math.random()).slice(2, 10)}`;
  own.socket.send(JSON.stringify([2, id, action, payload]));
  let reply: unknown[] | undefined;
  await waitFor(
    () => {
      reply = own.frames
        .map((f) => JSON.parse(f) as unknown[])
        .find((m) => m[0] === 3 && m[1] === id);
      return reply !== undefined;
    },
    `the reply to ${action}`,
    10_000,
  );
  return (reply?.[2] ?? {}) as Record<string, unknown>;
}

/**
 * The station limits a test station received, in A per phase, answered with `status`. The
 * station keeps its profiles and reports them (the takeover's read-back, redesign U13).
 */
function limitsOf(socket: WebSocket, status: () => string): number[] {
  const limits: number[] = [];
  new SimStation(socket, {
    protocol: 'ocpp2.1',
    answer: (action, payload) => {
      if (action !== 'SetChargingProfile') return undefined;
      const profile = payload['chargingProfile'] as Record<string, unknown>;
      // The station maximum only: the share as Tx profiles (redesign LC01.FR.020) is left out
      // of the limits this test follows.
      if (profile['chargingProfilePurpose'] !== 'ChargingStationMaxProfile') return undefined;
      limits.push(SimStation.limitOf(profile) ?? Number.NaN);
      return status() === 'Accepted' ? undefined : { status: status() };
    },
  });
  return limits;
}

async function startZone(): Promise<void> {
  lc = await startTestController({ pki, csmsUrl: stub.url, members: ['CS01', 'CS02'] });
  await stub.waitForConnection('LC01');
  await lc.controller.deviceModel.set([
    {
      component: { name: 'LocalController' },
      variable: { name: 'Functions' },
      attributeValue: 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList',
    },
  ]);
}

const startTx = (socket: WebSocket, tx: string): void => {
  socket.send(
    JSON.stringify([
      2,
      `s-${tx}`,
      'TransactionEvent',
      {
        eventType: 'Started',
        timestamp: new Date().toISOString(),
        triggerReason: 'CablePluggedIn',
        seqNo: 0,
        transactionInfo: { transactionId: tx },
        evse: { id: 1, connectorId: 1 },
      },
    ]),
  );
};

function zoneStatuses(): Record<string, unknown>[] {
  return stub.connections
    .slice(firstConnection)
    .filter((c) => c.identity === 'LC01')
    .flatMap((c) => c.frames)
    .map((f) => JSON.parse(f) as unknown[])
    .filter(
      (m) => m[2] === 'DataTransfer' && (m[3] as { messageId?: string }).messageId === 'ZoneStatus',
    )
    .map((m) => (m[3] as { data: Record<string, unknown> }).data);
}

describe('local power sharing through a controller (plan 13, safety spec 10.6)', () => {
  it('shares the CSMS budget between the members and reports the zone', async () => {
    await startZone();
    expect(
      await csmsCall('DataTransfer', {
        vendorId: 'com.evtivity.lc',
        messageId: 'ZoneConfig',
        data: ZONE,
      }),
    ).toEqual({ status: 'Accepted' });
    // 20 A per phase on the 230 V three-phase zone root.
    expect(await csmsCall('SetChargingProfile', budget(20))).toEqual({ status: 'Accepted' });
    // Each station answers from the moment it connects (the takeover calls it at once).
    const one = await connectStation({
      port: lc?.controller.stationPort ?? 0,
      id: 'CS01',
      ca: pki.caCert,
      password: PASSWORD,
      protocols: ['ocpp2.1'],
    });
    if (!one.ok) throw new Error('CS01 did not connect');
    const limits1 = limitsOf(one.socket, () => 'Accepted');
    const two = await connectStation({
      port: lc?.controller.stationPort ?? 0,
      id: 'CS02',
      ca: pki.caCert,
      password: PASSWORD,
      protocols: ['ocpp2.1'],
    });
    if (!two.ok) throw new Error('CS02 did not connect');
    const limits2 = limitsOf(two.socket, () => 'Accepted');
    // I5: idle members hold 0 first.
    await waitFor(() => limits1.length > 0 && limits2.length > 0, 'the idle limits', 15_000);
    expect([limits1[0], limits2[0]]).toEqual([0, 0]);
    startTx(one.socket, 'TX1');
    startTx(two.socket, 'TX2');
    // Like the CSMS, the budget for the new sessions follows once their starts were relayed: the
    // controller holds a session that started after the stored budget for that one (LCD-76).
    const relayedStart = (id: string): boolean =>
      stub.connections
        .slice(firstConnection)
        .filter((c) => c.identity === id)
        .some((c) => c.frames.some((f) => f.includes('"TransactionEvent"')));
    await waitFor(() => relayedStart('CS01') && relayedStart('CS02'), 'the relayed starts', 15_000);
    expect(await csmsCall('SetChargingProfile', budget(20))).toEqual({ status: 'Accepted' });
    await waitFor(
      () => (limits1.at(-1) ?? 0) > 0 && (limits2.at(-1) ?? 0) > 0,
      'both shares',
      30_000,
    );
    // I11: the two together stay within the 20 A budget.
    expect((limits1.at(-1) ?? 0) + (limits2.at(-1) ?? 0)).toBeLessThanOrEqual(20 + 1e-6);
    await waitFor(
      () => zoneStatuses().some((s) => s['counted'] !== null),
      'a zone status that counts both',
      30_000,
    );
    expect(zoneStatuses().at(-1)).toMatchObject({ schemaVersion: 2, configHash: HASH });
    one.socket.close();
    two.socket.close();
  }, 60_000);

  it('G_01 holds the members within the current period of the budget schedule, not its first (B1)', async () => {
    await startZone();
    expect(
      await csmsCall('DataTransfer', {
        vendorId: 'com.evtivity.lc',
        messageId: 'ZoneConfig',
        data: ZONE,
      }),
    ).toEqual({ status: 'Accepted' });
    const connect = async (id: string): Promise<{ socket: WebSocket; limits: number[] }> => {
      const st = await connectStation({
        port: lc?.controller.stationPort ?? 0,
        id,
        ca: pki.caCert,
        password: PASSWORD,
        protocols: ['ocpp2.1'],
      });
      if (!st.ok) throw new Error(`${id} did not connect`);
      return { socket: st.socket, limits: limitsOf(st.socket, () => 'Accepted') };
    };
    expect(await csmsCall('SetChargingProfile', budget(20))).toEqual({ status: 'Accepted' });
    const one = await connect('CS01');
    const two = await connect('CS02');
    await waitFor(() => one.limits.length > 0 && two.limits.length > 0, 'the idle limits', 15_000);
    startTx(one.socket, 'TX1');
    startTx(two.socket, 'TX2');
    const relayedStart = (id: string): boolean =>
      stub.connections
        .slice(firstConnection)
        .filter((c) => c.identity === id)
        .some((c) => c.frames.some((f) => f.includes('"TransactionEvent"')));
    await waitFor(() => relayedStart('CS01') && relayedStart('CS02'), 'the relayed starts', 15_000);
    // The schedule started two minutes ago: its first period (20 A) is over, the second (14 A)
    // runs now.
    const twoPeriods = budget(20);
    const schedule = (
      (twoPeriods['chargingProfile'] as Record<string, unknown>)['chargingSchedule'] as Record<
        string,
        unknown
      >[]
    )[0] as Record<string, unknown>;
    schedule['startSchedule'] = new Date(Date.now() - 120_000).toISOString();
    schedule['chargingSchedulePeriod'] = [
      { startPeriod: 0, limit: 20 },
      { startPeriod: 60, limit: 14 },
    ];
    expect(await csmsCall('SetChargingProfile', twoPeriods)).toEqual({ status: 'Accepted' });
    await waitFor(
      () => (one.limits.at(-1) ?? 0) > 0 && (two.limits.at(-1) ?? 0) > 0,
      'both shares',
      30_000,
    );
    expect((one.limits.at(-1) ?? 0) + (two.limits.at(-1) ?? 0)).toBeLessThanOrEqual(14 + 1e-6);
    expect(lc?.controller.zoneBudgetKw()).toBeCloseTo((14 * 230 * 3) / 1000, 3);
    one.socket.close();
    two.socket.close();
  }, 60_000);

  it('G_01 and G_02 on 1.6: three 11 kW members under a 22 kW budget all get their shares, never above it (S2)', async () => {
    const v16 = (n: number): Record<string, unknown> => ({
      ...member(n),
      maxPowerKw: 11,
      ocppProtocol: 'ocpp1.6',
      ocpp2x: false,
      supportedRateUnits: ['A'],
      stationEvses: [
        { evseNumber: 1, unitId: null, kind: 'ac', typedKind: 'ac', ratingA: 16, ratingKw: 11 },
      ],
    });
    const zone16 = {
      ...ZONE,
      hash: 'e'.repeat(64),
      root: {
        ...ZONE.root,
        children: [{ ...ZONE.root.children[0], stations: [v16(1), v16(2), v16(3)] }],
      },
    };
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      members: ['CS01', 'CS02', 'CS03'],
    });
    await stub.waitForConnection('LC01');
    await lc.controller.deviceModel.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'Functions' },
        attributeValue: 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList',
      },
    ]);
    expect(
      await csmsCall('DataTransfer', {
        vendorId: 'com.evtivity.lc',
        messageId: 'ZoneConfig',
        data: zone16,
      }),
    ).toEqual({ status: 'Accepted' });
    // 22 kW in A per phase on the 230 V three-phase root.
    const budgetA = 22_000 / (230 * 3);
    expect(await csmsCall('SetChargingProfile', budget(budgetA))).toEqual({ status: 'Accepted' });
    const stations: { socket: WebSocket; sim: SimStation }[] = [];
    for (const id of ['CS01', 'CS02', 'CS03']) {
      const st = await connectStation({
        port: lc.controller.stationPort,
        id,
        ca: pki.caCert,
        password: PASSWORD,
        protocols: ['ocpp1.6'],
      });
      if (!st.ok) throw new Error(`${id} did not connect`);
      stations.push({ socket: st.socket, sim: new SimStation(st.socket, { protocol: 'ocpp1.6' }) });
    }
    for (const [i, st] of stations.entries()) {
      st.socket.send(
        JSON.stringify([
          2,
          `st-${String(i)}`,
          'StartTransaction',
          { connectorId: 1, idTag: 'TAG', meterStart: 0, timestamp: new Date().toISOString() },
        ]),
      );
    }
    const relayed = (id: string): boolean =>
      stub.connections
        .slice(firstConnection)
        .filter((c) => c.identity === id)
        .some((c) => c.frames.some((f) => f.includes('"StartTransaction"')));
    await waitFor(() => ['CS01', 'CS02', 'CS03'].every(relayed), 'the relayed starts', 15_000);
    expect(await csmsCall('SetChargingProfile', budget(budgetA))).toEqual({ status: 'Accepted' });
    // Every station's leading charge point maximum: what it may draw, A per phase.
    const limits = (): number[] => stations.map((st) => st.sim.stationLimit());
    // Sampled while the shares settle: once every member holds a maximum, never above the budget.
    let worst = 0;
    await waitFor(
      () => {
        const now = limits();
        if (now.every((l) => Number.isFinite(l))) {
          worst = Math.max(
            worst,
            now.reduce((a, b) => a + b, 0),
          );
        }
        return now.every((l) => l > 0 && Number.isFinite(l));
      },
      'every member above 0 A',
      60_000,
    );
    expect(worst).toBeLessThanOrEqual(budgetA + 1e-6);
    const total = limits().reduce((a, b) => a + b, 0);
    expect(total).toBeLessThanOrEqual(budgetA + 1e-6);
    expect(total).toBeGreaterThan(budgetA * 0.9);
    for (const st of stations) st.socket.close();
  }, 90_000);

  it('refuses a budget while LocalLoadBalancing is off, and a zone configuration that is not valid', async () => {
    lc = await startTestController({ pki, csmsUrl: stub.url, members: ['CS01', 'CS02'] });
    await stub.waitForConnection('LC01');
    expect(
      await csmsCall('DataTransfer', {
        vendorId: 'com.evtivity.lc',
        messageId: 'ZoneConfig',
        data: { ...ZONE, schemaVersion: 9 },
      }),
    ).toEqual({ status: 'Rejected' });
    expect(
      await csmsCall('DataTransfer', {
        vendorId: 'com.evtivity.lc',
        messageId: 'ZoneConfig',
        data: ZONE,
      }),
    ).toEqual({ status: 'Accepted' });
    expect(await csmsCall('SetChargingProfile', budget(20))).toEqual({ status: 'Rejected' });
    expect(lc.controller.deviceModel.value('EVtivityLocalController', 'ZoneConfigHash')).toBe(HASH);
  }, 30_000);
});
