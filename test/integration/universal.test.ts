// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Universal mode (plan docs/plans/2026-12-18-universal-mode.md): a whole controller in-process
// between a third-party CSMS test double and TLS test stations. The CSMS knows only its stations;
// the controller has no own connection and takes its configuration from its store (the admin
// page's settings).

import { rmSync } from 'node:fs';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { CsmsStub } from '../../src/testing/csms-stub.js';
import { waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';
import { callMember, thirdPartyCsms } from '../../src/testing/third-party-csms.js';
import { LAYOUT } from '../../src/testing/layout.js';
import { compileLocalLayout } from '../../src/zone/local-layout.js';
import { CSMS_ZONE_KEY } from '../../src/zone/effective.js';
import { MODES } from '../../src/testing/modes.js';

const FUNCTIONS = {
  'dm:LocalController.Functions': 'LocalLoadBalancing,AuthorizationCache,LocalAuthorizationList',
};

function localZone(): string {
  const compiled = compileLocalLayout(LAYOUT);
  if (!compiled.ok) throw new Error(compiled.problems.join('; '));
  return JSON.stringify(compiled.body);
}

/** The station limits a test station received, in A per phase, each answered Accepted. */
function limitsOf(socket: WebSocket): number[] {
  const limits: number[] = [];
  socket.on('message', (raw: Buffer) => {
    const msg = JSON.parse(raw.toString()) as unknown[];
    if (msg[0] !== 2) return;
    socket.send(JSON.stringify([3, msg[1], plainStation(String(msg[2]))]));
    if (msg[2] !== 'SetChargingProfile') return;
    const profile = (msg[3] as { chargingProfile: Record<string, unknown> }).chargingProfile;
    const schedule = (profile['chargingSchedule'] as Record<string, unknown>[])[0];
    const period = (schedule?.['chargingSchedulePeriod'] as { limit: number }[])[0];
    limits.push(period?.limit ?? Number.NaN);
  });
  return limits;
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

const PASSWORD = 'station-password-1';
let pki: TestPki;
let csms: CsmsStub;
let lc: TestController | undefined;

beforeAll(async () => {
  pki = createTestPki();
  csms = thirdPartyCsms({ pki, stations: { CS01: PASSWORD, CS02: PASSWORD } });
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

/** Answers every CALL the station gets with `status` (a plain station). */
function answering(socket: WebSocket, status = 'Accepted'): void {
  socket.on('message', (raw: Buffer) => {
    const msg = JSON.parse(raw.toString()) as unknown[];
    if (msg[0] === 2) socket.send(JSON.stringify([3, msg[1], { status }]));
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

/** A plain station's answers: smart charging on, every request accepted (the takeover reads it). */
function plainStation(action: string): unknown {
  if (action === 'GetVariables') {
    return {
      getVariableResult: [
        {
          attributeStatus: 'Accepted',
          attributeValue: 'true',
          component: { name: 'SmartChargingCtrlr' },
          variable: { name: 'Enabled' },
        },
      ],
    };
  }
  if (action === 'SetVariables') {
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
  return { status: 'Accepted' };
}

// The zone, the guard and the takeover are shared code: they run in both modes (owner
// requirement). Universal mode stores the compiled local layout and meets a third-party CSMS;
// EVtivity mode stores the same zone as the CSMS sent it and meets the EVtivity CSMS double.
describe.each(MODES)('$name mode', (mode) => {
  let zoneCsms: CsmsStub;

  beforeAll(async () => {
    zoneCsms = mode.csms({ pki, stations: { CS01: PASSWORD, CS02: PASSWORD, CS09: PASSWORD } });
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
  ): Promise<TestController> {
    if (mode.name === 'universal') {
      return mode.start(zoneCsms, {
        pki,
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
      members: evtivityMembers,
      seed: { ...FUNCTIONS, [CSMS_ZONE_KEY]: zone },
    });
  }

  describe('power sharing on the stored zone (plan 5.2, U1, U2, U4, Tasks 7 to 9)', () => {
    it('admits the layout stations only and shares the circuit with a fixed budget', async () => {
      // Universal mode admits the layout stations (U2), whatever the member list says; EVtivity
      // mode admits the CSMS member list.
      lc = await startZone(localZone(), ['CS09'], ['CS01', 'CS02']);
      const one = await station('CS01');
      const two = await station('CS02');
      if (!one.ok || !two.ok) throw new Error('layout stations refused');
      const limits1 = limitsOf(one.socket);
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
    answer: (action: string, payload: Record<string, unknown>) => unknown = plainStation,
  ): { action: string; payload: Record<string, unknown> }[] {
    const calls: { action: string; payload: Record<string, unknown> }[] = [];
    socket.on('message', (raw: Buffer) => {
      const msg = JSON.parse(raw.toString()) as unknown[];
      if (msg[0] !== 2) return;
      const action = String(msg[2]);
      const payload = msg[3] as Record<string, unknown>;
      calls.push({ action, payload });
      timeline.push({ stationId, action, payload });
      socket.send(JSON.stringify([3, msg[1], answer(action, payload)]));
    });
    return calls;
  }

  function limitA(payload: Record<string, unknown>): number {
    const profile = payload['chargingProfile'] as Record<string, unknown>;
    const schedule = (profile['chargingSchedule'] as Record<string, unknown>[])[0];
    return (schedule?.['chargingSchedulePeriod'] as { limit: number }[])[0]?.limit ?? Number.NaN;
  }

  describe('member command guard against the CSMS (plan 6.3, 7, U1, U5, Tasks 12 and 13)', () => {
    async function zoneWithTwo() {
      lc = await startZone(localZone(), undefined, ['CS01', 'CS02']);
      // Each station answers from the moment it connects (the takeover calls it at once).
      const one = await station('CS01');
      if (!one.ok) throw new Error('CS01 refused');
      const calls1 = callsOf(one.socket, 'CS01', (action) =>
        action === 'GetVariables'
          ? plainStation(action)
          : action === 'SetVariables'
            ? {
                setVariableResult: [
                  {
                    attributeStatus: 'Accepted',
                    component: { name: 'OCPPCommCtrlr' },
                    variable: { name: 'HeartbeatInterval' },
                  },
                ],
              }
            : { status: 'Accepted' },
      );
      const two = await station('CS02');
      if (!two.ok) throw new Error('CS02 refused');
      const calls2 = callsOf(two.socket, 'CS02');
      const csms1 = await zoneCsms.waitForConnection('CS01');
      await zoneCsms.waitForConnection('CS02');
      return { one, two, calls1, calls2, csms1 };
    }

    it('refuses a CSMS station maximum profile and never lets the station see it', async () => {
      const { calls1, csms1 } = await zoneWithTwo();
      // H1: on joining, the member's station maximum profiles are cleared by purpose and its smart
      // charging read before it counts below its rating.
      await waitFor(() => calls1.some((c) => c.action === 'GetVariables'), 'the takeover');
      expect(calls1[0]?.action).toBe('ClearChargingProfile');
      expect(calls1[0]?.payload).toEqual({
        chargingProfileCriteria: { chargingProfilePurpose: 'ChargingStationMaxProfile' },
      });
      const reply = await callMember(csms1, 'SetChargingProfile', {
        evseId: 0,
        chargingProfile: {
          id: 5,
          stackLevel: 9,
          chargingProfilePurpose: 'ChargingStationMaxProfile',
          chargingProfileKind: 'Absolute',
          chargingSchedule: [
            {
              id: 1,
              chargingRateUnit: 'A',
              chargingSchedulePeriod: [{ startPeriod: 0, limit: 63 }],
            },
          ],
        },
      });
      expect(reply[0]).toBe(3);
      expect(reply[2]).toEqual({
        status: 'Rejected',
        statusInfo: { reasonCode: 'LocalControllerLimit' },
      });
      expect(
        calls1.some(
          (c) =>
            c.action === 'SetChargingProfile' &&
            (c.payload['chargingProfile'] as { id: number }).id === 5,
        ),
      ).toBe(false);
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

    it('forwards only the SetVariables items that keep smart charging on, merging the reply', async () => {
      const { calls1, csms1 } = await zoneWithTwo();
      const reply = await callMember(csms1, 'SetVariables', {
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
      });
      const results = (reply[2] as { setVariableResult: { attributeStatus: string }[] })
        .setVariableResult;
      expect(results.map((r) => r.attributeStatus)).toEqual(['Rejected', 'Accepted']);
      const forwarded = calls1.find((c) => c.action === 'SetVariables');
      expect((forwarded?.payload['setVariableData'] as unknown[]).length).toBe(1);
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
        '[2, "ok-1", "SetChargingProfile", {"evseId": 1, "chargingProfile": {"id": 7, "stackLevel": 0, "chargingProfilePurpose": "TxProfile", "chargingProfileKind": "Absolute", "chargingSchedule": [{"id": 1, "chargingRateUnit": "A", "chargingSchedulePeriod": [{"startPeriod": 0, "limit": 16}]}]}}]';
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
});
