// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Universal mode (the design plan): a whole controller in-process
// between a third-party CSMS test double and TLS test stations. The CSMS knows only its stations;
// the controller has no own connection and takes its configuration from its store (the admin
// page's settings).

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { AdminClient } from '../../src/testing/admin-client.js';
import { OWN_ID } from '../../src/testing/modes.js';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeviceModel } from '../../src/device-model/index.js';
import type { WebSocket } from 'ws';
import type { CsmsStub } from '../../src/testing/csms-stub.js';
import { waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { PLAIN_TOP_LEVEL, SimStation, variablesReply } from '../../src/testing/sim-station.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { callMember, thirdPartyCsms } from '../../src/testing/third-party-csms.js';
import { LAYOUT } from '../../src/testing/layout.js';
import { compileLocalLayout } from '../../src/zone/local-layout.js';
import { CSMS_ZONE_KEY, LAYOUT_REMOVED } from '../../src/zone/effective.js';
import { MODES } from '../../src/testing/modes.js';

const FUNCTIONS = {
  'dm:LocalController.Functions': 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList',
};

function localZone(layout: unknown = LAYOUT): string {
  const compiled = compileLocalLayout(layout);
  if (!compiled.ok) throw new Error(compiled.problems.join('; '));
  return JSON.stringify(compiled.body);
}

/**
 * The station limits a test station received, in A per phase, each answered Accepted. The
 * station keeps and reports its profiles (the takeover's read-back, redesign U13).
 */
function limitsOf(socket: WebSocket): number[] {
  const limits: number[] = [];
  new SimStation(socket, {
    protocol: 'ocpp2.1',
    answer: (action, payload) => {
      if (action !== 'SetChargingProfile') return undefined;
      const profile = payload['chargingProfile'] as Record<string, unknown>;
      if (profile['chargingProfilePurpose'] === 'ChargingStationMaxProfile') {
        limits.push(SimStation.limitOf(profile) ?? Number.NaN);
      }
      return undefined;
    },
  });
  return limits;
}

const startTx = (socket: WebSocket, tx: string, evse = 1): void => {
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
        evse: { id: evse, connectorId: 1 },
      },
    ]),
  );
};

const PASSWORD = 'station-password-1';
let pki: TestPki;
let csms: CsmsStub;
let lc: TestController | undefined;

beforeAll(async () => {
  pki = createTestPki();
  csms = thirdPartyCsms({ pki, stations: { CS01: PASSWORD, CS02: PASSWORD, CS03: PASSWORD } });
  await csms.start();
});

afterAll(async () => {
  await csms.stop();
  rmSync(pki.dir, { recursive: true, force: true });
});

afterEach(async () => {
  await lc?.stop();
  lc = undefined;
});

/**
 * Answers every CALL the station gets with `status` (a plain station that keeps and reports its
 * profiles, so the takeover's read-back sees them).
 */
function answering(socket: WebSocket, status = 'Accepted', protocol = 'ocpp2.1'): void {
  const reads = new Set(['GetVariables', 'GetChargingProfiles', 'GetConfiguration']);
  new SimStation(socket, {
    protocol,
    answer: (action) => (status === 'Accepted' || reads.has(action) ? undefined : { status }),
  });
}

async function station(id: string, protocol = 'ocpp2.1') {
  return connectStation({
    port: lc?.controller.stationPort ?? 0,
    id,
    ca: pki.caCert,
    password: PASSWORD,
    protocols: [protocol],
  });
}

describe('Universal mode wiring (plan 4.2, 4.3, Tasks 1, 4 and 6)', () => {
  it('relays a listed member to a third-party CSMS and never opens a connection of its own', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: csms.url,
      mode: 'universal',
      seed: { 'lc:memberList': JSON.stringify(['CS01']) },
    });
    expect(lc.controller.mode.controllerMode()).toBe('universal');
    const one = await station('CS01');
    if (!one.ok) throw new Error(`CS01 refused: ${String(one.status)}`);
    answering(one.socket);
    await csms.waitForConnection('CS01');
    // Health: the station side listens; no own boot to wait for.
    const health = await fetch(`http://127.0.0.1:${String(lc.controller.healthPort)}/healthz`);
    expect(health.status).toBe(200);
    expect(csms.connections.some((c) => c.identity === 'LC01')).toBe(false);
    expect(csms.refused.some((r) => r.identity === 'LC01')).toBe(false);
    // A station that is not listed is refused.
    const two = await station('CS02');
    expect(two.ok ? 'connected' : two.status).toBe(404);
  });

  it('refuses every station with 503 until a CSMS is set up, even one it could admit offline', async () => {
    lc = await startTestController({
      pki,
      mode: 'universal',
      seed: {
        'lc:memberList': JSON.stringify(['CS01']),
        'dm:LocalController.AcceptConnectionWithoutAuthentication': 'true',
      },
    });
    const one = await station('CS01');
    expect(one.ok ? 'connected' : one.status).toBe(503);
    // The members are blocked: no connection attempt goes anywhere.
    expect(lc.logLines().some((l) => String(l['msg']).startsWith('no CSMS set up yet'))).toBe(true);
  });

  it('takes the CSMS set up on the admin page from the store', async () => {
    lc = await startTestController({
      pki,
      mode: 'universal',
      seed: {
        'lc:memberList': JSON.stringify(['CS01']),
        'lc:csmsUrl': csms.url,
        'lc:csmsRootCa': pki.caCert,
      },
    });
    const one = await station('CS01');
    if (!one.ok) throw new Error(`CS01 refused: ${String(one.status)}`);
    await csms.waitForConnection('CS01');
  });

  it('D6: an upgraded store with an EVtivity member list starts in EVtivity mode', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: csms.url,
      mode: null,
      seed: { 'lc:memberList': JSON.stringify(['CS01']) },
    });
    expect(lc.controller.mode.controllerMode()).toBe('evtivity');
    // EVtivity mode opens its own connection; the third-party CSMS refuses the unknown identity.
    await waitFor(() => csms.refused.some((r) => r.identity === 'LC01'), 'the own connection');
  });
});

// Owner decision 2026-12-19: in Universal mode the panel layout drives power sharing. Found on
// the beta chaos stack: a stored layout on a new store (Functions Proxy) limited no station, so
// four EVSEs on a 40 A layout drew about 140 A.
describe('Universal mode: the panel layout turns power sharing on (owner decision 2026-12-19)', () => {
  /** Three 32 A stations on one 40 A circuit (100 percent continuous): 96 A of demand. */
  function smallZone(): string {
    const station = (stationId: string) => ({
      stationId,
      maxPowerKw: 22.08,
      evses: [{ evseNumber: 1, kind: 'ac', ratingA: 32 }],
    });
    const compiled = compileLocalLayout({
      strategy: 'equal_share',
      root: {
        type: 'panel',
        id: 'main',
        name: 'Main panel',
        phases: 3,
        voltageV: 230,
        breakerRatingAmps: 40,
        continuousLoadPercent: 100,
        children: [
          {
            type: 'circuit',
            id: 'c1',
            name: 'Circuit 1',
            breakerRatingAmps: 40,
            continuousLoadPercent: 100,
            stations: [station('CS01'), station('CS02'), station('CS03')],
          },
        ],
      },
    });
    if (!compiled.ok) throw new Error(compiled.problems.join('; '));
    return JSON.stringify(compiled.body);
  }

  /** A Universal-mode controller on a new store's functions (Proxy), with `zone` stored. */
  function startProxy(zone: string, reuse?: { dir: string; storeKey: Buffer }) {
    return startTestController({
      pki,
      csmsUrl: csms.url,
      mode: 'universal',
      ...(reuse === undefined ? { seed: { 'lc:localZone': zone } } : { reuse }),
    });
  }

  /** Connects CS01 to CS03, starts a transaction on each and returns their limit lists. */
  async function chargeAll(): Promise<{ sockets: WebSocket[]; limits: number[][] }> {
    const sockets: WebSocket[] = [];
    const limits: number[][] = [];
    for (const id of ['CS01', 'CS02', 'CS03']) {
      const s = await station(id);
      if (!s.ok) throw new Error(`${id} refused`);
      sockets.push(s.socket);
      limits.push(limitsOf(s.socket));
      startTx(s.socket, `TX-${id}`);
    }
    return { sockets, limits };
  }

  /** The three stations together stay at or under the 40 A circuit. */
  async function expectShared(limits: number[][]): Promise<void> {
    await waitFor(
      () => limits.every((l) => (l.at(-1) ?? 0) > 0),
      'a limit on every charging station',
      30_000,
    );
    const sum = limits.reduce((total, l) => total + (l.at(-1) ?? 0), 0);
    expect(sum).toBeLessThanOrEqual(40 + 0.2);
  }

  it('shares a 40 A layout among three charging stations although Functions was Proxy, also after a restart', async () => {
    lc = await startProxy(smallZone());
    expect(lc.controller.deviceModel.functions()).toEqual(['LocalLoadBalancing']);
    let run = await chargeAll();
    await expectShared(run.limits);
    // A restart reads the same stored layout: power sharing stays on.
    const first = lc;
    for (const socket of run.sockets) socket.close();
    await first.stopKeepingStore();
    lc = await startProxy(smallZone(), { dir: first.dir, storeKey: first.storeKey });
    run = await chargeAll();
    await expectShared(run.limits);
  });

  it('review M1: a failed Functions write leaves Proxy stored, and the limits still go out', async () => {
    const set = vi.spyOn(DeviceModel.prototype, 'set').mockImplementation((requests) =>
      Promise.resolve(
        requests.map((r) => ({
          component: r.component,
          variable: r.variable,
          attributeStatus: 'Rejected' as const,
        })),
      ),
    );
    try {
      lc = await startProxy(smallZone());
      expect(lc.controller.deviceModel.functions()).toEqual(['Proxy']);
      const run = await chargeAll();
      await expectShared(run.limits);
    } finally {
      set.mockRestore();
    }
  });

  it('a removed layout holds the stations at 0 kW on a Proxy store, never at their rating', async () => {
    lc = await startTestController({
      pki,
      csmsUrl: csms.url,
      mode: 'universal',
      seed: { 'lc:localZone': LAYOUT_REMOVED, 'lc:memberList': JSON.stringify(['CS01']) },
    });
    // A Proxy controller sends no call of its own: the hold runs with LocalLoadBalancing.
    expect(lc.controller.deviceModel.functions()).toEqual(['LocalLoadBalancing']);
    const one = await station('CS01');
    if (!one.ok) throw new Error('CS01 refused');
    const limits = limitsOf(one.socket);
    startTx(one.socket, 'TX1');
    await waitFor(() => limits.length > 0, 'the hold', 20_000);
    expect(limits.every((l) => l === 0)).toBe(true);
  });
});

// The zone, the guard and the takeover are shared code: they run in both modes (owner
// requirement). Universal mode stores the compiled local layout and meets a third-party CSMS;
// EVtivity mode stores the same zone as the CSMS sent it and meets the EVtivity CSMS double.
describe.each(MODES)('$name mode', (mode) => {
  let zoneCsms: CsmsStub;

  beforeAll(async () => {
    zoneCsms = mode.csms({
      pki,
      stations: { CS01: PASSWORD, CS02: PASSWORD, CS09: PASSWORD },
      answer: (_id, action) => (action === 'ReportChargingProfiles' ? {} : undefined),
    });
    await zoneCsms.start();
  });

  afterAll(async () => {
    await zoneCsms.stop();
  });

  /** Starts a controller on `zone`: the local layout, or the zone configuration the CSMS sent. */
  function startZone(
    zone: string,
    universalMembers: string[] | undefined,
    evtivityMembers: string[],
    admin = false,
    reuse?: { dir: string; storeKey: Buffer },
  ): Promise<TestController> {
    if (mode.name === 'universal') {
      return mode.start(zoneCsms, {
        pki,
        admin,
        ...(reuse === undefined ? {} : { reuse }),
        seed: {
          ...FUNCTIONS,
          'lc:localZone': zone,
          ...(universalMembers === undefined
            ? {}
            : { 'lc:memberList': JSON.stringify(universalMembers) }),
        },
      });
    }
    return mode.start(zoneCsms, {
      pki,
      ...(reuse === undefined ? {} : { reuse }),
      members: evtivityMembers,
      seed: { ...FUNCTIONS, [CSMS_ZONE_KEY]: zone },
    });
  }

  describe('power sharing on the stored zone (plan 5.2, U1, U2, U4, Tasks 7 to 9)', () => {
    it('admits the layout stations only and shares the circuit with a fixed budget', async () => {
      // Universal mode admits the layout stations (U2), whatever the member list says; EVtivity
      // mode admits the CSMS member list.
      lc = await startZone(localZone(), ['CS09'], ['CS01', 'CS02']);
      // Each station answers from the moment it connects (the takeover reads it at once).
      const one = await station('CS01');
      if (!one.ok) throw new Error('layout stations refused');
      const limits1 = limitsOf(one.socket);
      const two = await station('CS02');
      if (!two.ok) throw new Error('layout stations refused');
      const limits2 = limitsOf(two.socket);
      await waitFor(() => limits1.length > 0 && limits2.length > 0, 'the idle limits', 15_000);
      expect([limits1[0], limits2[0]]).toEqual([0, 0]);
      startTx(one.socket, 'TX1');
      startTx(two.socket, 'TX2');
      await waitFor(
        () => (limits1.at(-1) ?? 0) > 0 && (limits2.at(-1) ?? 0) > 0,
        'the shared limits',
        20_000,
      );
      // The 63 A circuit at 80 percent: 50.4 A per phase for both together.
      expect((limits1.at(-1) ?? 0) + (limits2.at(-1) ?? 0)).toBeLessThanOrEqual(50.4 + 0.2);
      // U2 (Universal): a station on the member list but not in the layout is not admitted;
      // EVtivity: a station off the CSMS member list is not admitted.
      const other = await station('CS09');
      expect(other.ok ? 'connected' : other.status).toBe(404);
    });

    it('U4: an unreadable stored zone holds the listed members at 0 kW', async () => {
      lc = await startZone('{"schemaVersion":1,', ['CS01'], ['CS01']);
      const one = await station('CS01');
      if (!one.ok) throw new Error('CS01 refused');
      const limits = limitsOf(one.socket);
      startTx(one.socket, 'TX1');
      await waitFor(() => limits.length > 0, 'the hold', 15_000);
      expect(limits.every((l) => l === 0)).toBe(true);
    });
  });

  /** Every CALL any station got, in arrival order across stations. */
  const timeline: { stationId: string; action: string; payload: Record<string, unknown> }[] = [];

  /** Every CALL a station got, by action, answered by `answer` (Accepted by default). */
  function callsOf(
    socket: WebSocket,
    stationId: string,
    answer?: (action: string, payload: Record<string, unknown>) => unknown,
    protocol = 'ocpp2.1',
  ): { action: string; payload: Record<string, unknown> }[] {
    const calls: { action: string; payload: Record<string, unknown> }[] = [];
    // A station that keeps and reports its profiles (the takeover's read-back, redesign U13);
    // `answer` overrides a reply where it returns one.
    new SimStation(socket, {
      protocol,
      answer: (action, payload) => {
        calls.push({ action, payload });
        timeline.push({ stationId, action, payload });
        return answer?.(action, payload);
      },
    });
    return calls;
  }

  function limitA(payload: Record<string, unknown>): number {
    const profile = payload['chargingProfile'] as Record<string, unknown>;
    const schedule = (profile['chargingSchedule'] as Record<string, unknown>[])[0];
    return (schedule?.['chargingSchedulePeriod'] as { limit: number }[])[0]?.limit ?? Number.NaN;
  }

  describe('member command guard against the CSMS (plan 6.3, 7, U1, U5, Tasks 12 and 13)', () => {
    async function zoneWithTwo(zone = localZone()) {
      lc = await startZone(zone, undefined, ['CS01', 'CS02']);
      // Each station answers from the moment it connects (the takeover calls it at once).
      const one = await station('CS01');
      if (!one.ok) throw new Error('CS01 refused');
      const calls1 = callsOf(one.socket, 'CS01', (action, payload) => {
        if (action !== 'SetVariables') return undefined;
        const item = (payload['setVariableData'] as Record<string, unknown>[] | undefined)?.[0];
        const component = item?.['component'] as Record<string, unknown> | undefined;
        // The takeover's own writes go to the station double; a CSMS heartbeat write answers here.
        return component?.['name'] === 'OCPPCommCtrlr'
          ? {
              setVariableResult: [
                {
                  attributeStatus: 'Accepted',
                  component: { name: 'OCPPCommCtrlr' },
                  variable: { name: 'HeartbeatInterval' },
                },
              ],
            }
          : undefined;
      });
      const two = await station('CS02');
      if (!two.ok) throw new Error('CS02 refused');
      const calls2 = callsOf(two.socket, 'CS02');
      const csms1 = await zoneCsms.waitForConnection('CS01');
      await zoneCsms.waitForConnection('CS02');
      return { one, two, calls1, calls2, csms1 };
    }

    it('redesign U5, U14: forwards a CSMS station maximum below the top level at once and caps the member at it; one above only after room', async () => {
      const { one, two, calls1, csms1 } = await zoneWithTwo();
      // H1 and U11: the takeover reads the top stack level, then the station maximums once the
      // member's limit is accepted (focused review L-B), then smart charging.
      await waitFor(
        () => calls1.filter((c) => c.action === 'GetVariables').length >= 2,
        'the takeover',
      );
      expect(calls1.findIndex((c) => c.action === 'SetChargingProfile')).toBeLessThan(
        calls1.findIndex((c) => c.action === 'GetChargingProfiles'),
      );
      startTx(one.socket, 'TX1');
      startTx(two.socket, 'TX2');
      const max = (id: number, stackLevel: number, amps: number) => ({
        evseId: 0,
        chargingProfile: {
          id,
          stackLevel,
          chargingProfilePurpose: 'ChargingStationMaxProfile',
          chargingProfileKind: 'Absolute',
          chargingSchedule: [
            {
              id: 1,
              startSchedule: new Date(Date.now() - 1000).toISOString(),
              chargingRateUnit: 'A',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: amps }],
            },
          ],
        },
      });
      // The station's top level is 1: a CSMS one at level 0 never leads and goes out at once.
      const lower = await callMember(csms1, 'SetChargingProfile', max(5, 0, 6));
      expect(lower[2]).toEqual({ status: 'Accepted' });
      expect(
        calls1.some(
          (c) =>
            c.action === 'SetChargingProfile' &&
            (c.payload['chargingProfile'] as { id: number }).id === 5,
        ),
      ).toBe(true);
      // U14: the controller's own station maximum follows the CSMS limit down to 6 A.
      const ownMax = () =>
        calls1.filter(
          (c) =>
            c.action === 'SetChargingProfile' &&
            (c.payload['chargingProfile'] as { id: number; chargingProfilePurpose: string })
              .chargingProfilePurpose === 'ChargingStationMaxProfile' &&
            (c.payload['chargingProfile'] as { id: number }).id !== 5,
        );
      await waitFor(
        () => limitA(ownMax().at(-1)?.payload ?? {}) <= 6.05,
        'the controller limit at the CSMS cap',
        30_000,
      );
      // One above the top level goes out only after room; the station refuses it (above its
      // top level), and that answer reaches the CSMS. No answer names the controller (C1).
      const above = await callMember(csms1, 'SetChargingProfile', max(6, 9, 63), 30_000);
      expect(above[0]).toBe(3);
      expect(JSON.stringify(above)).not.toContain('LocalControllerLimit');
    });

    it('LC01.FR.030 holds a CSMS TxDefaultProfile at the controller: never forwarded, applied per EVSE, reported, kept over a restart', async () => {
      const { one, calls1, csms1 } = await zoneWithTwo();
      await waitFor(() => calls1.some((c) => c.action === 'GetVariables'), 'the takeover');
      const txDefault = {
        id: 501,
        stackLevel: 0,
        chargingProfilePurpose: 'TxDefaultProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: [
          {
            id: 1,
            startSchedule: new Date(Date.now() - 60_000).toISOString(),
            chargingRateUnit: 'A',
            chargingSchedulePeriod: [{ startPeriod: 0, limit: 10 }],
          },
        ],
      };
      const reply = await callMember(csms1, 'SetChargingProfile', {
        evseId: 0,
        chargingProfile: txDefault,
      });
      expect(reply[2]).toEqual({ status: 'Accepted' });
      startTx(one.socket, 'TX1');
      const ownTx = () =>
        calls1.filter(
          (c) =>
            c.action === 'SetChargingProfile' &&
            (c.payload['chargingProfile'] as { chargingProfilePurpose: string })
              .chargingProfilePurpose === 'TxProfile',
        );
      await waitFor(() => ownTx().length > 0, 'the EVSE limit of the controller', 20_000);
      const sent = ownTx().at(-1)?.payload ?? {};
      expect(sent['evseId']).toBe(1);
      expect((sent['chargingProfile'] as { id: number; transactionId: string }).transactionId).toBe(
        'TX1',
      );
      expect(limitA(sent)).toBeLessThanOrEqual(10);
      // The CSMS's own profile never reached the station.
      expect(
        calls1.some(
          (c) =>
            c.action === 'SetChargingProfile' &&
            (c.payload['chargingProfile'] as { id: number }).id === 501,
        ),
      ).toBe(false);
      // GetChargingProfiles reports what the station holds, then the held profiles last (LC.040).
      const read = async (requestId: number): Promise<unknown[]> => {
        const got = await callMember(csms1, 'GetChargingProfiles', {
          requestId,
          chargingProfile: { chargingProfilePurpose: 'TxDefaultProfile' },
        });
        expect(got[2]).toEqual({ status: 'Accepted' });
        let report: unknown[] | undefined;
        await waitFor(() => {
          report = zoneCsms
            .connection('CS01')
            ?.frames.map((f) => JSON.parse(f) as unknown[])
            .find(
              (m) =>
                m[0] === 2 &&
                m[2] === 'ReportChargingProfiles' &&
                (m[3] as { requestId: number; tbc?: boolean }).requestId === requestId &&
                (m[3] as { tbc?: boolean }).tbc !== true,
            );
          return report !== undefined;
        }, 'the last report');
        return report ?? [];
      };
      const report = await read(77);
      expect(report[3]).toMatchObject({
        requestId: 77,
        evseId: 0,
        chargingLimitSource: 'CSO',
        tbc: false,
        chargingProfile: [txDefault],
      });
      // A restart keeps it.
      const first = lc;
      if (first === undefined) throw new Error('no controller');
      one.socket.close();
      await first.stopKeepingStore();
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02'], false, {
        dir: first.dir,
        storeKey: first.storeKey,
      });
      const again = await station('CS01');
      if (!again.ok) throw new Error('CS01 refused');
      callsOf(again.socket, 'CS01');
      await waitFor(
        () => zoneCsms.connection('CS01') !== undefined && zoneCsms.connection('CS01') !== csms1,
        'the reopened CSMS link',
      );
      const csmsAgain = zoneCsms.connection('CS01');
      if (csmsAgain === undefined) throw new Error('no CSMS link');
      const got = await callMember(csmsAgain, 'GetChargingProfiles', {
        requestId: 78,
        chargingProfile: { chargingProfilePurpose: 'TxDefaultProfile' },
      });
      expect(got[2]).toEqual({ status: 'Accepted' });
      // The CSMS clears it from the store; the station never got it, so it never sees the clear
      // (LC01.FR.030).
      const cleared = await callMember(
        csmsAgain,
        'ClearChargingProfile',
        { chargingProfileId: 501 },
        30_000,
      );
      expect(cleared[2]).toEqual({ status: 'Accepted' });
      // The held one is gone: only what the station holds itself is reported.
      const none = await callMember(csmsAgain, 'GetChargingProfiles', {
        requestId: 79,
        chargingProfile: { chargingProfileId: [501] },
      });
      expect(none[2]).toEqual({ status: 'NoProfiles' });
    });

    it('LC01.FR.030 holds one EVSE of a two-EVSE member to the CSMS limit and gives the freed power to the other member', async () => {
      // CS01 has a 31 A and a 10 A EVSE; the 63 A circuit at 80 percent leaves 50.4 A per phase.
      const layout = structuredClone(LAYOUT);
      const cs01 = layout.root.children[0]?.stations[0];
      if (cs01 === undefined) throw new Error('no CS01 in the layout');
      cs01.evses = [
        { evseNumber: 1, kind: 'ac', ratingA: 31 },
        { evseNumber: 2, kind: 'ac', ratingA: 10 },
      ];
      const { one, two, calls1, calls2, csms1 } = await zoneWithTwo(localZone(layout));
      await waitFor(() => calls1.some((c) => c.action === 'GetVariables'), 'the takeover');
      const reply = await callMember(csms1, 'SetChargingProfile', {
        evseId: 1,
        chargingProfile: {
          id: 601,
          stackLevel: 0,
          chargingProfilePurpose: 'TxDefaultProfile',
          chargingProfileKind: 'Absolute',
          chargingSchedule: [
            {
              id: 1,
              startSchedule: new Date(Date.now() - 60_000).toISOString(),
              chargingRateUnit: 'A',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 6 }],
            },
          ],
        },
      });
      expect(reply[2]).toEqual({ status: 'Accepted' });
      startTx(one.socket, 'TX1', 1);
      startTx(one.socket, 'TX2', 2);
      startTx(two.socket, 'TX3');
      const purposeOf = (c: { payload: Record<string, unknown> }) =>
        (c.payload['chargingProfile'] as { chargingProfilePurpose?: string } | undefined)
          ?.chargingProfilePurpose;
      const stationMax = (calls: typeof calls1) =>
        calls.filter(
          (c) => c.action === 'SetChargingProfile' && purposeOf(c) === 'ChargingStationMaxProfile',
        );
      const evseLimits = () =>
        calls1.filter(
          (c) =>
            c.action === 'SetChargingProfile' &&
            purposeOf(c) === 'TxProfile' &&
            c.payload['evseId'] === 1,
        );
      // Without the held limit both members would share 25.2 A each; CS01 needs only 6 + 10 A.
      await waitFor(() => evseLimits().length > 0, 'the EVSE limit of the controller', 30_000);
      const last = (calls: typeof calls1) =>
        stationMax(calls)
          .map((c) => limitA(c.payload))
          .at(-1) ?? 0;
      await waitFor(
        () => last(calls1) > 10 && last(calls1) <= 16.1 && last(calls2) > 30,
        'CS01 at its held needs and the freed power at CS02',
        30_000,
      );
      // Two more cycles (CS02 stops, then starts again): the controller's EVSE limits of every
      // earlier cycle, the one that raised CS01 included, have gone out by CS02's next raise.
      two.socket.send(
        JSON.stringify([
          2,
          's-TX3-end',
          'TransactionEvent',
          {
            eventType: 'Ended',
            timestamp: new Date().toISOString(),
            triggerReason: 'EVDeparted',
            seqNo: 1,
            transactionInfo: { transactionId: 'TX3' },
            evse: { id: 1, connectorId: 1 },
          },
        ]),
      );
      await waitFor(() => last(calls2) === 0, 'CS02 idle', 30_000);
      startTx(two.socket, 'TX4');
      await waitFor(() => last(calls2) > 30, 'CS02 charging again', 30_000);
      expect(evseLimits().length).toBeGreaterThan(0);
      for (const c of evseLimits()) expect(limitA(c.payload)).toBeLessThanOrEqual(6);
      // EVSE 2 has no CSMS limit: it gets the member share as the controller's TxProfile
      // (redesign LC01.FR.020), never above its 10 A rating.
      const evse2 = calls1.filter(
        (c) =>
          c.action === 'SetChargingProfile' &&
          purposeOf(c) === 'TxProfile' &&
          c.payload['evseId'] === 2,
      );
      expect(evse2.length).toBeGreaterThan(0);
      for (const c of evse2) expect(limitA(c.payload)).toBeLessThanOrEqual(10);
    });

    it('a clear of the controller limit goes out only after the others make room, then the limit comes back', async () => {
      const { one, two, calls1, calls2, csms1 } = await zoneWithTwo();
      startTx(one.socket, 'TX1');
      startTx(two.socket, 'TX2');
      await waitFor(
        () => calls2.some((c) => c.action === 'SetChargingProfile' && limitA(c.payload) > 18.6),
        'CS02 above the room CS01 needs',
        20_000,
      );
      const reply = callMember(csms1, 'ClearChargingProfile', {}, 30_000);
      await waitFor(
        () =>
          calls1.some(
            (c) => c.action === 'ClearChargingProfile' && Object.keys(c.payload).length === 0,
          ),
        'the clear at CS01',
        30_000,
      );
      // The CSMS's clear (the takeover sends its own clear by purpose at connect, review H1).
      const isCsmsClear = (c: { action: string; payload: Record<string, unknown> }): boolean =>
        c.action === 'ClearChargingProfile' && Object.keys(c.payload).length === 0;
      const clearAt = calls1.findIndex(isCsmsClear);
      // When the clear reached CS01, CS02's last limit (accepted at once) left CS01's 22 kW rating
      // free on the circuit: (34.776 - 22) kW over 230 V x 3 is 18.5 A.
      const clearInTimeline = timeline.findIndex((t) => t.stationId === 'CS01' && isCsmsClear(t));
      const before = timeline
        .slice(0, clearInTimeline)
        .filter((t) => t.stationId === 'CS02' && t.action === 'SetChargingProfile');
      expect(limitA(before.at(-1)?.payload ?? {})).toBeLessThanOrEqual(18.6);
      expect((await reply)[2]).toEqual({ status: 'Accepted' });
      await waitFor(
        () => calls1.slice(clearAt + 1).some((c) => c.action === 'SetChargingProfile'),
        'the controller limit sent again',
        20_000,
      );
    });

    it('redesign F15, F16: forwards a SetVariables that turns smart charging off whole, after room', async () => {
      const { calls1, csms1 } = await zoneWithTwo();
      const reply = await callMember(
        csms1,
        'SetVariables',
        {
          setVariableData: [
            {
              component: { name: 'SmartChargingCtrlr' },
              variable: { name: 'Enabled' },
              attributeValue: 'false',
            },
            {
              component: { name: 'OCPPCommCtrlr' },
              variable: { name: 'HeartbeatInterval' },
              attributeValue: '60',
            },
          ],
        },
        30_000,
      );
      const results = (reply[2] as { setVariableResult: { attributeStatus: string }[] })
        .setVariableResult;
      expect(results.map((r) => r.attributeStatus)).toEqual(['Accepted', 'Accepted']);
      const forwarded = calls1.find(
        (c) =>
          c.action === 'SetVariables' && JSON.stringify(c.payload).includes('HeartbeatInterval'),
      );
      expect((forwarded?.payload['setVariableData'] as unknown[]).length).toBe(2);
    });

    it('fails closed on frames a station may read otherwise, re-serializes inspected calls, relays the others byte for byte', async () => {
      const { one, csms1 } = await zoneWithTwo();
      const seen: string[] = [];
      one.socket.on('message', (raw: Buffer) => seen.push(raw.toString()));
      const repeated =
        '[2,"dup-1","SetChargingProfile",{"evseId":1,"chargingProfile":{"id":7,"stackLevel":0,"chargingProfilePurpose":"TxProfile","chargingProfilePurpose":"ChargingStationMaxProfile","chargingProfileKind":"Absolute","chargingSchedule":[{"id":1,"chargingRateUnit":"A","chargingSchedulePeriod":[{"startPeriod":0,"limit":16}]}]}}]';
      csms1.socket.send(repeated);
      await waitFor(
        () => csms1.frames.some((f) => f.startsWith('[4,"dup-1"')),
        'the refusal of the repeated key',
      );
      expect(csms1.frames.find((f) => f.startsWith('[4,"dup-1"'))).toContain('FormatViolation');
      csms1.socket.send('[2,"bad-1","Reset"');
      const plain =
        '[2, "ok-1", "ClearChargingProfile", {"chargingProfileCriteria": {"stackLevel": 5}}]';
      csms1.socket.send(plain);
      // A call the guard inspected goes on as the canonical serialization of what it read.
      const canonical = JSON.stringify(JSON.parse(plain));
      expect(canonical).not.toBe(plain);
      await waitFor(() => seen.includes(canonical), 'the inspected call re-serialized');
      expect(seen.includes(plain)).toBe(false);
      // A call the guard does not inspect goes on byte for byte (LC03.FR.020).
      const other = '[2, "ok-2", "GetVariables", {"getVariableData": [ ]}]';
      csms1.socket.send(other);
      await waitFor(() => seen.includes(other), 'the other call relayed unchanged');
      expect(seen.some((f) => f.includes('dup-1') || f.includes('bad-1'))).toBe(false);
    });

    it('refuses a clear while the zone holds every member at 0 kW (no room)', async () => {
      lc = await startZone('{"schemaVersion":1,', ['CS01'], ['CS01']);
      const one = await station('CS01');
      if (!one.ok) throw new Error('CS01 refused');
      const calls = callsOf(one.socket, 'CS01');
      const csms1 = await zoneCsms.waitForConnection('CS01');
      const reply = await callMember(csms1, 'ClearChargingProfile', {});
      expect(reply[0]).toBe(4);
      expect(
        calls.some(
          (c) => c.action === 'ClearChargingProfile' && Object.keys(c.payload).length === 0,
        ),
      ).toBe(false);
    });
  });

  describe('the one limit path (second review, safety spec U9 to U11)', () => {
    /** A foreign station maximum the member holds when it joins (stack level 3, 63 A). */
    // A controller station maximum left from an earlier id generation (redesign F21): the
    // takeover clears it by its id through the one limit path. A CSMS profile below the top level
    // would stay and cap the member instead (U14).
    const LEFTOVER_ID = 1_500_000_077;
    const foreignMax = (v16: boolean) => ({
      evse: 0,
      profile: {
        [v16 ? 'chargingProfileId' : 'id']: LEFTOVER_ID,
        stackLevel: 3,
        chargingProfilePurpose: v16 ? 'ChargePointMaxProfile' : 'ChargingStationMaxProfile',
        chargingProfileKind: 'Absolute',
        chargingSchedule: v16
          ? { chargingRateUnit: 'A', chargingSchedulePeriod: [{ startPeriod: 0, limit: 63 }] }
          : [
              {
                id: 1,
                chargingRateUnit: 'A',
                chargingSchedulePeriod: [{ startPeriod: 0, limit: 63 }],
              },
            ],
      },
    });

    async function sim(
      id: string,
      protocol: string,
      profiles: { evse: number; profile: Record<string, unknown> }[] = [],
      topLevel?: number | null,
    ): Promise<{ socket: WebSocket; station: SimStation }> {
      const joined = await station(id, protocol);
      if (!joined.ok) throw new Error(`${id} refused`);
      return {
        socket: joined.socket,
        station: new SimStation(joined.socket, {
          protocol,
          profiles,
          ...(topLevel === undefined ? {} : { topLevel }),
        }),
      };
    }

    it('U16: a charger that reports no highest stack level is named on the Status page and gets its limit once', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02'], true);
      const one = await sim('CS01', 'ocpp2.1', [], null);
      await sim('CS02', 'ocpp2.1');
      await waitFor(
        () => one.station.calls.filter((c) => c.action === 'GetVariables').length >= 2,
        'the stack level asked for again',
        60_000,
      );
      // 30 s are four cycles: one limit before the first answer, one once the level is unknown.
      expect(one.station.limitsA().length).toBeLessThanOrEqual(2);
      // `startZone` gives only the Universal mode controller an admin page.
      if (mode.name !== 'universal') return;
      const client = new AdminClient(lc.controller.adminPort ?? 0, pki.caCert);
      const code = readFileSync(join(lc.dir, 'admin-first-run-code'), 'utf8').trim();
      const password = 'a-long-admin-password-1';
      await client.send('POST', '/setup', { code, password });
      await client.send('POST', '/sign-in', { user: 'admin', password });
      const { body } = await client.send('GET', '/');
      expect(body).toContain('CS01: This charger does not report its highest stack level');
      expect(body).not.toContain('CS02: This charger');
      // 22 kW against the idle zone's own capacity: the page says how the zone counts.
      expect(body).toContain('Zone within its budget</th><td>');
    }, 90_000);

    it('R2-H1: a clear by an unknown id with station maximum criteria goes out only after the other member makes room', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      const one = await sim('CS01', 'ocpp2.1');
      const two = await sim('CS02', 'ocpp2.1');
      const csms1 = await zoneCsms.waitForConnection('CS01');
      await zoneCsms.waitForConnection('CS02');
      const timeline: { id: string; action: string; payload: Record<string, unknown> }[] = [];
      for (const [id, s] of [
        ['CS01', one],
        ['CS02', two],
      ] as const) {
        s.socket.on('message', (raw: Buffer) => {
          const msg = JSON.parse(raw.toString()) as unknown[];
          if (msg[0] === 2) {
            timeline.push({
              id,
              action: String(msg[2]),
              payload: msg[3] as Record<string, unknown>,
            });
          }
        });
      }
      startTx(one.socket, 'TX1');
      startTx(two.socket, 'TX2');
      await waitFor(
        () => two.station.limitsA().some((l) => l > 18.6),
        'CS02 above the room CS01 needs',
        20_000,
      );
      const payload = {
        chargingProfileId: 424242,
        chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
      };
      const reply = callMember(csms1, 'ClearChargingProfile', payload, 30_000);
      const isClear = (t: { id: string; action: string; payload: Record<string, unknown> }) =>
        t.id === 'CS01' &&
        t.action === 'ClearChargingProfile' &&
        t.payload['chargingProfileId'] === 424242;
      await waitFor(() => timeline.some(isClear), 'the clear at CS01', 30_000);
      const before = timeline
        .slice(0, timeline.findIndex(isClear))
        .filter((t) => t.id === 'CS02' && t.action === 'SetChargingProfile');
      // (34.776 - 22) kW over 230 V x 3 is 18.5 A: CS01's rating fits beside CS02.
      expect(limitA(before.at(-1)?.payload ?? {})).toBeLessThanOrEqual(18.6);
      expect((await reply)[2]).toEqual({ status: 'Accepted' });
    });

    it('R2-H2: a member that reconnects while the other charges gets its takeover clear only with room', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      const first = await sim('CS01', 'ocpp2.1');
      const two = await sim('CS02', 'ocpp2.1');
      startTx(first.socket, 'TX1');
      startTx(two.socket, 'TX2');
      // Both charge and share the circuit: 25.2 A each.
      await waitFor(
        () =>
          (first.station.limitsA().at(-1) ?? 0) > 24 && (two.station.limitsA().at(-1) ?? 0) > 24,
        'both at their share',
        30_000,
      );
      first.socket.terminate();
      const timeline: { id: string; action: string; payload: Record<string, unknown> }[] = [];
      two.socket.on('message', (raw: Buffer) => {
        const msg = JSON.parse(raw.toString()) as unknown[];
        if (msg[0] === 2)
          timeline.push({
            id: 'CS02',
            action: String(msg[2]),
            payload: msg[3] as Record<string, unknown>,
          });
      });
      const again = await station('CS01', 'ocpp2.1');
      if (!again.ok) throw new Error('CS01 refused');
      again.socket.on('message', (raw: Buffer) => {
        const msg = JSON.parse(raw.toString()) as unknown[];
        if (msg[0] === 2)
          timeline.push({
            id: 'CS01',
            action: String(msg[2]),
            payload: msg[3] as Record<string, unknown>,
          });
      });
      // It comes back holding a foreign 63 A station maximum the takeover must clear.
      const back = new SimStation(again.socket, {
        protocol: 'ocpp2.1',
        profiles: [foreignMax(false)],
      });
      startTx(again.socket, 'TX1');
      const isClear = (t: { id: string; action: string }) =>
        t.id === 'CS01' && t.action === 'ClearChargingProfile';
      await waitFor(() => timeline.some(isClear), 'the takeover clear at CS01', 30_000);
      const before = timeline
        .slice(0, timeline.findIndex(isClear))
        .filter((t) => t.id === 'CS02' && t.action === 'SetChargingProfile');
      expect(limitA(before.at(-1)?.payload ?? {})).toBeLessThanOrEqual(18.6);
      // Only the foreign profile went, by its id.
      expect(back.calls.find((c) => c.action === 'ClearChargingProfile')?.payload).toEqual({
        chargingProfileId: LEFTOVER_ID,
      });
      await waitFor(
        () => back.profiles.every((p) => p.profile['id'] !== LEFTOVER_ID),
        'the foreign maximum gone',
      );
    });

    it('R2-H3: a member with a foreign LocalGeneration profile gets the 0 kW one above it', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      const generation = {
        evse: 0,
        profile: {
          id: 8,
          stackLevel: 4,
          chargingProfilePurpose: 'LocalGeneration',
          chargingProfileKind: 'Absolute',
          chargingSchedule: [
            {
              id: 1,
              chargingRateUnit: 'W',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 50000 }],
            },
          ],
        },
      };
      const one = await sim('CS01', 'ocpp2.1', [generation], 9);
      await waitFor(
        () =>
          one.station.profiles.some(
            (p) =>
              p.profile['chargingProfilePurpose'] === 'LocalGeneration' &&
              p.profile['id'] !== 8 &&
              (p.profile['stackLevel'] as number) > 4,
          ),
        'the 0 kW LocalGeneration profile above the foreign one',
        20_000,
      );
      const own = one.station.profiles.find(
        (p) => p.profile['chargingProfilePurpose'] === 'LocalGeneration' && p.profile['id'] !== 8,
      );
      const period = (
        (own?.profile['chargingSchedule'] as Record<string, unknown>[])[0]?.[
          'chargingSchedulePeriod'
        ] as { limit: number }[]
      )[0];
      expect(period?.limit).toBe(0);
      // No clear can remove a LocalGeneration profile; none was sent for it.
      expect(one.station.calls.some((c) => c.action === 'ClearChargingProfile')).toBe(false);
    });

    it('third review H1: two clears at once go out one after the other, never into the same room', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      const timeline: { id: string; action: string }[] = [];
      const joined: Record<string, SimStation> = {};
      for (const id of ['CS01', 'CS02']) {
        const s = await sim(id, 'ocpp2.1');
        joined[id] = s.station;
        s.socket.on('message', (raw: Buffer) => {
          const msg = JSON.parse(raw.toString()) as unknown[];
          if (msg[0] === 2) timeline.push({ id, action: String(msg[2]) });
        });
      }
      const csms1 = await zoneCsms.waitForConnection('CS01');
      const csms2 = await zoneCsms.waitForConnection('CS02');
      // Both idle at 0 kW; the circuit (34.8 kW) holds one 22 kW rating, not two.
      await waitFor(
        () =>
          (joined['CS01']?.limitsA().length ?? 0) > 0 &&
          (joined['CS02']?.limitsA().length ?? 0) > 0,
        'the idle limits',
        20_000,
      );
      const replies = Promise.all([
        callMember(csms1, 'ClearChargingProfile', {}, 60_000),
        callMember(csms2, 'ClearChargingProfile', {}, 60_000),
      ]);
      const clears = (): { id: string; at: number }[] =>
        timeline.map((t, at) => ({ ...t, at })).filter((t) => t.action === 'ClearChargingProfile');
      await waitFor(() => clears().length === 2, 'both clears', 60_000);
      const [first, second] = clears();
      if (first === undefined || second === undefined) throw new Error('clears');
      // Between them the first member got its limit back.
      expect(
        timeline
          .slice(first.at + 1, second.at)
          .some((t) => t.id === first.id && t.action === 'SetChargingProfile'),
      ).toBe(true);
      expect((await replies).map((r) => r[2])).toEqual([
        { status: 'Accepted' },
        { status: 'Accepted' },
      ]);
    }, 90_000);

    it('third review M1: a station maximum that reuses the controller id at another level never survives', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      const spoof = foreignMax(false);
      spoof.profile['id'] = 1_000_000_000;
      spoof.profile['stackLevel'] = 9;
      const one = await sim('CS01', 'ocpp2.1', [spoof]);
      await sim('CS02', 'ocpp2.1');
      // The controller's own limit under that id replaces it (K01.FR.05); a spoof still found
      // after that is cleared by its id. Either way only the controller's level-1 profile stays.
      await waitFor(
        () => lc?.logLines().some((l) => l['msg'] === 'member taken over') === true,
        'the takeover',
        30_000,
      );
      const left = one.station.profiles.filter((p) => p.profile['id'] === 1_000_000_000);
      expect(left.map((p) => p.profile['stackLevel'])).toEqual([1]);
    });

    it('H1: a member with smart charging off has it turned on before it counts below its rating', async () => {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      let enabled = 'false';
      const joined = await station('CS01', 'ocpp2.1');
      if (!joined.ok) throw new Error('CS01 refused');
      const one = new SimStation(joined.socket, {
        protocol: 'ocpp2.1',
        answer: (action, payload) => {
          if (action === 'GetVariables') {
            return variablesReply(
              payload,
              new Map([
                ['SmartChargingCtrlr.Enabled', enabled],
                ['SmartChargingCtrlr.ProfileStackLevel', String(PLAIN_TOP_LEVEL)],
              ]),
            );
          }
          if (action === 'SetVariables') {
            const item = (payload['setVariableData'] as Record<string, unknown>[])[0];
            enabled = String(item?.['attributeValue']);
            return {
              setVariableResult: [
                {
                  attributeStatus: 'Accepted',
                  component: { name: 'SmartChargingCtrlr' },
                  variable: { name: 'Enabled' },
                },
              ],
            };
          }
          return undefined;
        },
      });
      await waitFor(() => enabled === 'true', 'smart charging turned on', 20_000);
      const set = one.calls.find((c) => c.action === 'SetVariables');
      expect(set?.payload).toEqual({
        setVariableData: [
          {
            component: { name: 'SmartChargingCtrlr' },
            variable: { name: 'Enabled' },
            attributeValue: 'true',
          },
        ],
      });
    });

    it('U4: while the zone is held no takeover clear goes out; once the hold ends it does, with room', async () => {
      lc = await startZone('{"schemaVersion":1,', ['CS01', 'CS02'], ['CS01', 'CS02'], true);
      const one = await sim('CS01', 'ocpp2.1', [foreignMax(false)]);
      // CS02 holds an accepted limit once the zone runs; a member that never answers would count
      // at its rating and leave CS01 no room (R7).
      await sim('CS02', 'ocpp2.1');
      // While held the member has no plan (redesign): the takeover reads it but clears nothing.
      await waitFor(
        () => one.station.calls.some((c) => c.action === 'GetVariables'),
        'the takeover read while held',
        20_000,
      );
      expect(one.station.calls.some((c) => c.action === 'ClearChargingProfile')).toBe(false);
      expect(one.station.limitsA().every((l) => l === 0)).toBe(true);
      // Every call the member got while held, up to here: no clear is among them (checked once
      // the clear after the hold came, no fixed wait).
      const heldCalls = one.station.calls.length;
      // The hold ends: a valid zone is stored the mode's way.
      const zone = compileLocalLayout(LAYOUT);
      if (!zone.ok) throw new Error('layout');
      if (mode.name === 'evtivity') {
        const link = await zoneCsms.waitForConnection(OWN_ID);
        link.socket.send(
          JSON.stringify([
            2,
            'zc-1',
            'DataTransfer',
            { vendorId: 'com.evtivity.lc', messageId: 'ZoneConfig', data: zone.body },
          ]),
        );
        await waitFor(
          () => link.frames.some((f) => f.startsWith('[3,"zc-1"')),
          'the ZoneConfig reply',
        );
        expect(link.frames.find((f) => f.startsWith('[3,"zc-1"'))).toContain('Accepted');
      } else {
        const controller = lc;
        const client = new AdminClient(controller.controller.adminPort ?? 0, pki.caCert);
        const code = readFileSync(join(controller.dir, 'admin-first-run-code'), 'utf8').trim();
        await client.send('POST', '/setup', { code, password: 'a-long-admin-password-1' });
        await client.send('POST', '/sign-in', {
          user: 'admin',
          password: 'a-long-admin-password-1',
        });
        const page = await client.send('GET', '/layout');
        const version = /name="version" value="(\d+)"/.exec(page.body)?.[1] ?? '';
        const csrf = await client.csrf('/layout');
        const saved = await client.send('POST', '/layout', {
          csrf,
          version,
          layout: JSON.stringify(LAYOUT),
        });
        expect(saved.status).toBe(200);
      }
      await waitFor(
        () => one.station.calls.some((c) => c.action === 'ClearChargingProfile'),
        'the takeover clear after the hold',
        40_000,
      );
      expect(
        one.station.calls.findIndex((c) => c.action === 'ClearChargingProfile'),
      ).toBeGreaterThanOrEqual(heldCalls);
      expect(one.station.profiles.some((p) => p.profile['id'] === LEFTOVER_ID)).toBe(false);
    }, 60_000);
  });
});
