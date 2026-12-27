// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import type { LateReply } from '../lib/correlator.js';
import { isLcMessageId } from '../lib/ids.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import type { LcFunction } from '../device-model/index.js';
import type { MemberPair } from './members.js';
import {
  createBridgeSession,
  ProxyModeError,
  type BridgeSession,
  type BridgeStore,
} from './session.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  readyState = 1;
  sent: string[] = [];
  send(data: Buffer | string): void {
    this.sent.push(Buffer.isBuffer(data) ? data.toString('utf8') : data);
  }
  /** A text frame arriving from the far side. */
  receive(text: string): void {
    this.emit('message', Buffer.from(text, 'utf8'), false);
  }
}

class FakeStore implements BridgeStore {
  auth: { idToken: string; idTokenInfo: string; expiresAt: number | null }[] = [];
  putAuthCache(row: (typeof this.auth)[number]): Promise<void> {
    this.auth.push(row);
    return Promise.resolve();
  }
}

let station: FakeSocket;
let csms: FakeSocket;
let store: FakeStore;
let functions: LcFunction[];
let scheduler: ManualScheduler;

function bridge(protocol = 'ocpp2.1', early: string[] = []): BridgeSession {
  const pair: MemberPair = {
    stationId: 'CS01',
    protocol,
    station: station as unknown as WebSocket,
    csms: csms as unknown as WebSocket,
    early: early.map((e) => Buffer.from(e)),
  };
  return createBridgeSession(pair, {
    functions: () => functions,
    store,
    scheduler,
    logger: memoryLogger().logger,
    messageTimeoutS: () => 30,
  });
}

beforeEach(() => {
  station = new FakeSocket();
  csms = new FakeSocket();
  store = new FakeStore();
  functions = ['AuthorizationCache'];
  scheduler = new ManualScheduler();
});

/**
 * CSMS charging limit calls for a member, as received. Spacing, key order and escapes are odd on
 * purpose: a relay that parsed and re-serialized a frame would change its bytes.
 */
const LIMIT_CALLS_21 = [
  '[2,"c-1","SetChargingProfile",{"evseId":1,"chargingProfile":{"id":42,"stackLevel":1,"chargingProfilePurpose":"TxProfile","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
  '[2, "c-2", "SetChargingProfile", {"chargingProfile": {"chargingProfilePurpose": "TxDefaultProfile", "id": 43, "stackLevel": 0, "chargingProfileKind": "Absolute", "chargingSchedule": []}, "evseId": 0}]',
  '[2,"c-3","SetChargingProfile",{"evseId":0,"chargingProfile":{"id":44,"stackLevel":9,"chargingProfilePurpose":"ChargingStationMaxProfile","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
  '[2,"c-4","SetChargingProfile",{"evseId":1,"chargingProfile":{"id":45,"stackLevel":1,"chargingProfilePurpose":"PriorityCharging","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
  '[2,"c-5","SetChargingProfile",{"evseId":0,"chargingProfile":{"id":46,"stackLevel":1,"chargingProfilePurpose":"LocalGeneration","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
  '[2,"c-6","SetChargingProfile",{"evseId":1}]',
  '[2,"c-7","ClearChargingProfile",{"chargingProfileId":42}]',
  '[2,"c-8","ClearChargingProfile",{"chargingProfileCriteria":{"chargingProfilePurpose":"ChargingStationMaxProfile","stackLevel":1}}]',
  '[2,"c-9","RequestStartTransaction",{"idToken":{"idToken":"\\u0041A","type":"ISO14443"},"remoteStartId":7,"evseId":1,"chargingProfile":{"id":47,"stackLevel":0,"chargingProfilePurpose":"TxProfile","chargingProfileKind":"Absolute","chargingSchedule":[]}}]',
  '[2,"c-10","UsePriorityCharging",{"transactionId":"t-1","activate":true}]',
  '[2,"c-11","RequestStopTransaction",{"transactionId":"t-1"}]',
];

const LIMIT_CALLS_16 = [
  '[2,"c-1","SetChargingProfile",{"connectorId":1,"csChargingProfiles":{"chargingProfileId":9,"stackLevel":2,"chargingProfilePurpose":"TxProfile","chargingProfileKind":"Absolute","chargingSchedule":{}}}]',
  '[2,"c-2","SetChargingProfile",{"connectorId":0,"csChargingProfiles":{"chargingProfileId":10,"stackLevel":2,"chargingProfilePurpose":"TxDefaultProfile","chargingProfileKind":"Absolute","chargingSchedule":{}}}]',
  '[2,"c-3","SetChargingProfile",{"connectorId":0,"csChargingProfiles":{"chargingProfileId":11,"stackLevel":5,"chargingProfilePurpose":"ChargePointMaxProfile","chargingProfileKind":"Absolute","chargingSchedule":{}}}]',
  '[2,"c-4","ClearChargingProfile",{"id":9}]',
  '[2,"c-5","RemoteStartTransaction",{"idTag":"AA","connectorId":1,"chargingProfile":{"chargingProfileId":12,"stackLevel":0,"chargingProfilePurpose":"TxProfile","chargingProfileKind":"Absolute","chargingSchedule":{}}}]',
];

describe('relay (LC.030, LC.040)', () => {
  it('LC.030 forwards every station call to the CSMS and every CSMS call to the station, byte for byte', () => {
    bridge();
    const call = '[2,"s-1","Heartbeat",{}]';
    station.receive(call);
    expect(csms.sent).toEqual([call]);
    const down = '[2, "c-1", "GetVariables", {"getVariableData":[]}]';
    csms.receive(down);
    expect(station.sent).toEqual([down]);
  });

  it('LC.030 forwards a frame it cannot read unchanged; the receiver answers it', () => {
    bridge();
    station.receive('not json');
    csms.receive('[9,"x"]');
    expect(csms.sent).toEqual(['not json']);
    expect(station.sent).toEqual(['[9,"x"]']);
  });

  it('LC.040 forwards responses both ways, but keeps the replies to its own calls', async () => {
    const session = bridge();
    csms.receive('[2,"c-1","GetVariables",{"getVariableData":[]}]');
    station.receive('[3,"c-1",{"getVariableResult":[]}]');
    expect(csms.sent).toEqual(['[3,"c-1",{"getVariableResult":[]}]']);
    station.receive('[2,"s-2","Authorize",{"idToken":{"idToken":"A","type":"ISO14443"}}]');
    csms.receive('[3,"s-2",{"idTokenInfo":{"status":"Accepted"}}]');
    expect(station.sent.at(-1)).toBe('[3,"s-2",{"idTokenInfo":{"status":"Accepted"}}]');

    const reply = session.callStation('TriggerMessage', { requestedMessage: 'BootNotification' });
    const sent = JSON.parse(station.sent.at(-1) ?? '') as [number, string, string, unknown];
    expect(isLcMessageId(sent[1])).toBe(true);
    const before = csms.sent.length;
    station.receive(JSON.stringify([3, sent[1], { status: 'Accepted' }]));
    expect(await reply).toEqual({ status: 'Accepted' });
    expect(csms.sent.length).toBe(before);

    const failing = session.callStation('TriggerMessage', {
      requestedMessage: 'StatusNotification',
    });
    const second = JSON.parse(station.sent.at(-1) ?? '') as [number, string];
    station.receive(JSON.stringify([4, second[1], 'NotSupported', '', {}]));
    await expect(failing).rejects.toThrow(/NotSupported/);
    expect(csms.sent.length).toBe(before);
  });

  it('LC.040 never forwards a reply with an lc- id, even one it no longer knows (L5)', () => {
    bridge();
    station.receive('[3,"lc-00000000000040008000000000000000",{}]');
    station.receive('[4,"lc-00000000000040008000000000000001","GenericError","",{}]');
    expect(csms.sent).toEqual([]);
    // Any other id is relayed (LC.040).
    station.receive('[3,"c-9",{}]');
    expect(csms.sent).toEqual(['[3,"c-9",{}]']);
  });

  it('consumes a reply after its timeout and hands it to the late-reply hook (L5, plan 10.3)', async () => {
    const late: LateReply[] = [];
    const session = createBridgeSession(
      {
        stationId: 'CS01',
        protocol: 'ocpp2.1',
        station: station as unknown as WebSocket,
        csms: csms as unknown as WebSocket,
        early: [],
      },
      {
        functions: () => functions,
        store,
        scheduler,
        logger: memoryLogger().logger,
        messageTimeoutS: () => 30,
        onLateReply: (stationId, reply) => {
          expect(stationId).toBe('CS01');
          late.push(reply);
        },
      },
    );
    const first = session.callStation('SetChargingProfile', { evseId: 1 });
    const firstId = (JSON.parse(station.sent.at(-1) ?? '') as [number, string])[1];
    const second = session.callStation('SetChargingProfile', { evseId: 2 });
    const secondId = (JSON.parse(station.sent.at(-1) ?? '') as [number, string])[1];
    scheduler.advance(30_000);
    await expect(first).rejects.toThrow(/no answer/);
    await expect(second).rejects.toThrow(/no answer/);
    station.receive(JSON.stringify([3, firstId, { status: 'Accepted' }]));
    station.receive(JSON.stringify([4, secondId, 'GenericError', 'busy', {}]));
    expect(csms.sent).toEqual([]);
    expect(late).toMatchObject([
      { id: firstId, action: 'SetChargingProfile', payload: { status: 'Accepted' } },
      { id: secondId, action: 'SetChargingProfile', error: { code: 'GenericError' } },
    ]);
    // A second copy of the same late reply is consumed once only.
    station.receive(JSON.stringify([3, firstId, { status: 'Accepted' }]));
    expect(late).toHaveLength(2);
    expect(csms.sent).toEqual([]);
  });

  it('delivers CSMS frames that arrived before the station socket opened, first and in order', () => {
    bridge('ocpp2.1', ['[2,"c-1","A",{}]', '[2,"c-2","B",{}]']);
    csms.receive('[2,"c-3","C",{}]');
    expect(station.sent).toEqual(['[2,"c-1","A",{}]', '[2,"c-2","B",{}]', '[2,"c-3","C",{}]']);
  });

  it('times out an LC call the station never answers', async () => {
    const session = bridge();
    const reply = session.callStation('TriggerMessage', { requestedMessage: 'BootNotification' });
    scheduler.advance(30_000);
    await expect(reply).rejects.toThrow(/no answer/);
  });
});

describe('Proxy (LC03)', () => {
  beforeEach(() => {
    functions = ['Proxy'];
  });

  it('LC03.FR.010 passes every CSMS message to the station unaltered, charging limits included', () => {
    bridge();
    const frames = [
      ...LIMIT_CALLS_21,
      '[3,"s-1",{"idTokenInfo":{"status":"Accepted"}}]',
      'garbage',
    ];
    for (const f of frames) csms.receive(f);
    expect(station.sent).toEqual(frames);
    expect(store.auth).toEqual([]);
  });

  it('LC03.FR.020 passes every station message to the CSMS unaltered, replies included', () => {
    bridge();
    const frames = [
      '[2,"s-1","Authorize",{"idToken":{"idToken":"A","type":"ISO14443"}}]',
      '[3, "lc-1", {}]',
      '{}',
    ];
    for (const f of frames) station.receive(f);
    expect(csms.sent).toEqual(frames);
  });

  it('sends no call of its own in Proxy mode', async () => {
    await expect(bridge().callStation('Reset', { type: 'Immediate' })).rejects.toBeInstanceOf(
      ProxyModeError,
    );
    expect(station.sent).toEqual([]);
  });
});

describe('CSMS charging limits for members pass through unchanged (LCD-39)', () => {
  const functionSets: { active: LcFunction[] }[] = [
    { active: [] },
    { active: ['AuthorizationCache'] },
    { active: ['AuthorizationCache', 'LocalAuthorizationList'] },
    { active: ['LocalLoadBalancing', 'AuthorizationCache'] },
  ];

  it.each(functionSets)(
    'relays 2.1 limit calls byte for byte with functions $active',
    ({ active }) => {
      functions = active;
      bridge();
      for (const f of LIMIT_CALLS_21) csms.receive(f);
      expect(station.sent).toEqual(LIMIT_CALLS_21);
      expect(csms.sent).toEqual([]);
      expect(store.auth).toEqual([]);
    },
  );

  it.each(functionSets)(
    'relays 1.6 limit calls byte for byte with functions $active',
    ({ active }) => {
      functions = active;
      bridge('ocpp1.6');
      for (const f of LIMIT_CALLS_16) csms.receive(f);
      expect(station.sent).toEqual(LIMIT_CALLS_16);
      expect(csms.sent).toEqual([]);
    },
  );

  it('relays the station replies to those calls back to the CSMS unchanged', () => {
    bridge();
    for (const f of LIMIT_CALLS_21) csms.receive(f);
    const replies = [
      '[3,"c-1",{"status":"Accepted"}]',
      '[3, "c-4", {"status": "Rejected", "statusInfo": {"reasonCode": "UnknownEvse"}}]',
      '[4,"c-10","NotImplemented","",{}]',
    ];
    for (const r of replies) station.receive(r);
    expect(csms.sent).toEqual(replies);
  });
});

describe('U4 member firmware updates and resets pass through unchanged (safety spec 10.7)', () => {
  const CALLS_21 = [
    '[2,"f-1","UpdateFirmware",{"requestId":3,"firmware":{"location":"https://lc01.site.example:8443/firmware/0123456789abcdef0123456789abcdef/fw.bin","retrieveDateTime":"2026-12-15T10:00:00Z","signingCertificate":"-----BEGIN CERTIFICATE-----\\nAA==\\n-----END CERTIFICATE-----","signature":"c2ln"}, "retries": 2}]',
    '[2, "f-2", "Reset", {"type": "Immediate"}]',
    '[2,"f-3","Reset",{"type":"OnIdle","evseId":1}]',
    '[2,"f-4","PublishFirmware",{"location":"https://v.example/fw.bin","checksum":"0123456789abcdef0123456789abcdef","requestId":4}]',
  ];
  const UP_21 = [
    '[2,"s-1","FirmwareStatusNotification",{"status":"Downloading","requestId":3}]',
    '[2, "s-2", "FirmwareStatusNotification", {"status": "Installing", "requestId": 3}]',
    '[2,"s-3","SecurityEventNotification",{"type":"FirmwareUpdated","timestamp":"2026-12-15T10:05:00Z"}]',
  ];

  it.each([
    { active: [] as LcFunction[] },
    { active: ['LocalLoadBalancing', 'AuthorizationCache'] as LcFunction[] },
  ])(
    'relays UpdateFirmware and Reset to a 2.1 member and its firmware statuses back, byte for byte, with functions $active',
    ({ active }) => {
      functions = active;
      bridge();
      for (const f of CALLS_21) csms.receive(f);
      expect(station.sent).toEqual(CALLS_21);
      for (const f of UP_21) station.receive(f);
      expect(csms.sent).toEqual(UP_21);
    },
  );

  it('relays 1.6 UpdateFirmware, SignedUpdateFirmware and Reset and the 1.6 statuses byte for byte', () => {
    bridge('ocpp1.6');
    const down = [
      '[2,"f-1","UpdateFirmware",{"location":"https://v.example/fw.bin","retrieveDate":"2026-12-15T10:00:00Z"}]',
      '[2,"f-2","SignedUpdateFirmware",{"requestId":5,"firmware":{"location":"https://v.example/fw.bin","retrieveDateTime":"2026-12-15T10:00:00Z","signingCertificate":"x","signature":"y"}}]',
      '[2, "f-3", "Reset", {"type": "Hard"}]',
    ];
    for (const f of down) csms.receive(f);
    expect(station.sent).toEqual(down);
    const up = [
      '[2,"s-1","FirmwareStatusNotification",{"status":"Installing"}]',
      '[2,"s-2","SignedFirmwareStatusNotification",{"status":"Installed","requestId":5}]',
    ];
    for (const f of up) station.receive(f);
    expect(csms.sent).toEqual(up);
  });
});

describe('the shared authorization cache (LC02, C12)', () => {
  it('stores the idTokenInfo of Authorize and TransactionEvent replies while AuthorizationCache is on', async () => {
    bridge();
    station.receive('[2,"s-1","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive(
      '[3,"s-1",{"idTokenInfo":{"status":"Accepted","cacheExpiryDateTime":"2026-12-13T00:00:00.000Z"}}]',
    );
    station.receive(
      '[2,"s-2","TransactionEvent",{"eventType":"Started","timestamp":"2026-12-12T10:00:00.000Z","triggerReason":"Authorized","seqNo":0,"transactionInfo":{"transactionId":"t-1"},"idToken":{"idToken":"BB","type":"ISO14443"}}]',
    );
    csms.receive('[3,"s-2",{"idTokenInfo":{"status":"Blocked"}}]');
    await settle();
    expect(store.auth).toEqual([
      {
        idToken: 'ISO14443:AA',
        idTokenInfo: '{"status":"Accepted","cacheExpiryDateTime":"2026-12-13T00:00:00.000Z"}',
        expiresAt: Date.parse('2026-12-13T00:00:00.000Z'),
      },
      { idToken: 'ISO14443:BB', idTokenInfo: '{"status":"Blocked"}', expiresAt: null },
    ]);
  });

  it('keeps 1.6 idTags apart from 2.x tokens', async () => {
    bridge('ocpp1.6');
    station.receive('[2,"s-1","Authorize",{"idTag":"AA"}]');
    csms.receive('[3,"s-1",{"idTagInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth[0]?.idToken).toBe('1.6:AA');
  });

  it('stores nothing while AuthorizationCache is off, or for a CALLERROR', async () => {
    functions = ['LocalAuthorizationList'];
    bridge();
    station.receive('[2,"s-1","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive('[3,"s-1",{"idTokenInfo":{"status":"Accepted"}}]');
    functions = ['AuthorizationCache'];
    station.receive('[2,"s-2","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive('[4,"s-2","InternalError","",{}]');
    await settle();
    expect(store.auth).toEqual([]);
  });

  it('refuses a second call under a message id still in use and caches only for the first (M2)', async () => {
    bridge();
    station.receive('[2,"dup","Authorize",{"idToken":{"idToken":"MINE","type":"ISO14443"}}]');
    station.receive('[2,"dup","Authorize",{"idToken":{"idToken":"BLOCKED","type":"ISO14443"}}]');
    // OCPP-J 4.2.3: answered with a CALLERROR, never forwarded.
    expect(csms.sent).toHaveLength(1);
    expect(JSON.parse(station.sent.at(-1) ?? '')).toEqual([
      4,
      'dup',
      'RpcFrameworkError',
      'a call with this message id is still being handled',
      {},
    ]);
    csms.receive('[3,"dup",{"idTokenInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth.map((a) => a.idToken)).toEqual(['ISO14443:MINE']);
  });

  it('answers a duplicate 1.6 id with the 1.6 code (ProtocolError)', () => {
    bridge('ocpp1.6');
    station.receive('[2,"dup","Authorize",{"idTag":"A"}]');
    station.receive('[2,"dup","Authorize",{"idTag":"B"}]');
    expect(csms.sent).toHaveLength(1);
    expect((JSON.parse(station.sent.at(-1) ?? '') as unknown[])[2]).toBe('ProtocolError');
  });

  it('caches nothing for a reply after MessageTimeout, or for a call that reused a timed-out id (L3, M2)', async () => {
    bridge();
    station.receive('[2,"slow","Authorize",{"idToken":{"idToken":"MINE","type":"ISO14443"}}]');
    scheduler.advance(30_000);
    // The id left the call map; a reused id is a new call (a legal retry), forwarded, never cached.
    station.receive('[2,"slow","Authorize",{"idToken":{"idToken":"BLOCKED","type":"ISO14443"}}]');
    expect(csms.sent).toHaveLength(2);
    csms.receive('[3,"slow",{"idTokenInfo":{"status":"Accepted"}}]');
    csms.receive('[3,"slow",{"idTokenInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth).toEqual([]);
    expect(station.sent.filter((f) => f.startsWith('[3,"slow"'))).toHaveLength(2);
  });

  it('drops an unanswered call from the map after MessageTimeout (L3)', async () => {
    bridge();
    station.receive('[2,"gone","Authorize",{"idToken":{"idToken":"A","type":"ISO14443"}}]');
    expect(scheduler.pending()).toBe(1);
    scheduler.advance(30_000);
    expect(scheduler.pending()).toBe(0);
    csms.receive('[3,"gone",{"idTokenInfo":{"status":"Accepted"}}]');
    await settle();
    expect(store.auth).toEqual([]);
  });

  it('caches no reply that is not valid for its action and version (M2)', async () => {
    bridge();
    station.receive('[2,"s-1","Authorize",{"idToken":{"idToken":"AA","type":"ISO14443"}}]');
    csms.receive('[3,"s-1",{"idTokenInfo":{"status":"Accepted","bogus":1},"extra":true}]');
    station.receive('[2,"s-2","Authorize",{"idToken":{"idToken":"BB","type":"ISO14443"}}]');
    csms.receive('[3,"s-2",{"idTokenInfo":{"status":"NotAStatus"}}]');
    await settle();
    expect(store.auth).toEqual([]);
  });
});

describe('zone state reads (plan Phase 5)', () => {
  it('hands the zone state every station call and relayed result, and keeps relaying when it throws', () => {
    const pair: MemberPair = {
      stationId: 'CS01',
      protocol: 'ocpp1.6',
      station: station as unknown as WebSocket,
      csms: csms as unknown as WebSocket,
      early: [],
    };
    const seen: string[] = [];
    createBridgeSession(pair, {
      functions: () => functions,
      store,
      scheduler,
      logger: memoryLogger().logger,
      messageTimeoutS: () => 30,
      observe: {
        call: (_id, action) => {
          seen.push(action);
          throw new Error('observer broke');
        },
        result: (_id, action, _req, response) => {
          seen.push(`${action}:${String(response['transactionId'])}`);
          throw new Error('observer broke');
        },
      },
    });
    station.receive(
      '[2,"s-1","StartTransaction",{"connectorId":1,"idTag":"A","meterStart":0,"timestamp":"2026-12-15T00:00:00Z"}]',
    );
    expect(csms.sent).toHaveLength(1);
    csms.receive('[3,"s-1",{"transactionId":7,"idTagInfo":{"status":"Accepted"}}]');
    expect(station.sent).toEqual([
      '[3,"s-1",{"transactionId":7,"idTagInfo":{"status":"Accepted"}}]',
    ]);
    expect(seen).toEqual(['StartTransaction', 'StartTransaction:7']);
  });

  it('U2 in Proxy mode still reads station calls and the 1.6 start reply, and forwards the bytes unchanged', () => {
    functions = ['Proxy'];
    const pair: MemberPair = {
      stationId: 'CS01',
      protocol: 'ocpp1.6',
      station: station as unknown as WebSocket,
      csms: csms as unknown as WebSocket,
      early: [],
    };
    const seen: string[] = [];
    createBridgeSession(pair, {
      functions: () => functions,
      store,
      scheduler,
      logger: memoryLogger().logger,
      messageTimeoutS: () => 30,
      observe: {
        call: (_id, action) => seen.push(action),
        result: (_id, action, _req, response) =>
          seen.push(`${action}:${String(response['transactionId'])}`),
      },
    });
    const start =
      '[2, "s-1", "StartTransaction", {"connectorId":1,"idTag":"A","meterStart":0,"timestamp":"2026-12-15T00:00:00Z"}]';
    const status =
      '[2,"s-2","StatusNotification",{"connectorId":1,"errorCode":"NoError","status":"Charging"}]';
    station.receive(start);
    station.receive(status);
    expect(csms.sent).toEqual([start, status]);
    const reply = '[3,"s-1",{"transactionId":7,"idTagInfo":{"status":"Accepted"}}]';
    csms.receive(reply);
    expect(station.sent).toEqual([reply]);
    expect(seen).toEqual(['StartTransaction', 'StatusNotification', 'StartTransaction:7']);
  });
});
