// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { LocalAuthorizer } from '../auth/index.js';
import { isLcMessageId } from '../lib/ids.js';
import { ManualScheduler } from '../lib/scheduler.js';
import { OfflineQueue } from '../offline-queue/index.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import { MemoryAuthStore, MemoryQueueStore, MemoryStatusStore } from '../testing/offline.js';
import type { LcFunction } from '../device-model/index.js';
import type { MemberPair } from './members.js';
import {
  createBridgeSession,
  DRAIN_RETRY_MS,
  type BridgeSession,
  type OfflineServices,
} from './session.js';

class FakeSocket extends EventEmitter {
  readonly OPEN = 1;
  closed: number | undefined;
  close(code: number): void {
    this.closed = code;
    this.readyState = 3;
  }
  readyState = 1;
  sent: string[] = [];
  send(data: Buffer | string): void {
    this.sent.push(Buffer.isBuffer(data) ? data.toString('utf8') : data);
  }
  receive(text: string): void {
    this.emit('message', Buffer.from(text, 'utf8'), false);
  }
  /** The frames sent so far, parsed. */
  frames(): unknown[][] {
    return this.sent.map((t) => JSON.parse(t) as unknown[]);
  }
  take(): unknown[][] {
    const frames = this.frames();
    this.sent = [];
    return frames;
  }
}

const NOW = Date.parse('2026-12-15T12:00:00.000Z');

let station: FakeSocket;
let csms: FakeSocket;
let scheduler: ManualScheduler;
let queueStore: MemoryQueueStore;
let statuses: MemoryStatusStore;
let authStore: MemoryAuthStore;
let functions: LcFunction[];
let notStored: number;
let settings: {
  localBoot: string;
  unknownAllowed: boolean;
  attempts: number;
  intervalS: number;
  thresholdS: number;
};
let securityEvents: string[];
let securityInfo: string[];
let heldChanges: number;
let queueChanges: string[];
let bootRefused: string[];
let logger: ReturnType<typeof memoryLogger>;

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await settle();
}

function services(): OfflineServices {
  return {
    queue: new OfflineQueue(queueStore),
    statuses,
    auth: new LocalAuthorizer(authStore, {
      listActive: () => functions.includes('LocalAuthorizationList'),
      cacheActive: () => functions.includes('AuthorizationCache'),
      unknownAllowed: () => settings.unknownAllowed,
      cacheLifetimeS: () => 86_400,
      localNow: () => scheduler.now(),
    }),
    clock: { now: () => scheduler.now(), iso: () => new Date(scheduler.now()).toISOString() },
    heartbeatIntervalS: () => 300,
    offlineThresholdS: () => settings.thresholdS,
    localBootResponse: () => settings.localBoot,
    messageAttempts: () => settings.attempts,
    messageAttemptIntervalS: () => settings.intervalS,
    notStored: () => {
      notStored++;
    },
    securityEvent: (type, techInfo) => {
      securityEvents.push(type);
      securityInfo.push(techInfo);
    },
    heldChanged: () => {
      heldChanges++;
    },
    queueChanged: (id) => {
      queueChanges.push(id);
    },
  };
}

/** A pair whose CSMS socket is gone from the start (an offline admission) or that loses it. */
function session(
  options: { protocol?: string; online?: boolean; verified?: boolean } = {},
): BridgeSession {
  const pair: MemberPair = {
    stationId: 'CS01',
    protocol: options.protocol ?? 'ocpp2.1',
    station: station as unknown as WebSocket,
    ...(options.online === true ? { csms: csms as unknown as WebSocket } : {}),
    early: [],
    ...(options.verified === undefined ? {} : { verified: options.verified }),
  };
  return createBridgeSession(pair, {
    functions: () => functions,
    store: { putAuthCache: () => Promise.resolve() },
    scheduler,
    logger: logger.logger,
    messageTimeoutS: () => 30,
    offline: services(),
    onBootRefused: (id) => bootRefused.push(id),
  });
}

const TX_STARTED =
  '{"eventType":"Started","timestamp":"2026-12-15T11:00:00.0Z","triggerReason":"Authorized","seqNo":0,"transactionInfo":{"transactionId":"T1"},"idToken":{"idToken":"AA11","type":"ISO14443"},"evse":{"id":1,"connectorId":1},"meterValue":[{"timestamp":"2026-12-15T11:00:00Z","sampledValue":[{"value":1.50}]}]}';
const TX_UPDATED =
  '{"eventType":"Updated","timestamp":"2026-12-15T11:05:00Z","triggerReason":"MeterValuePeriodic","seqNo":1,"transactionInfo":{"transactionId":"T1"}}';
const TX_ENDED =
  '{"eventType":"Ended","timestamp":"2026-12-15T11:10:00Z","triggerReason":"StopAuthorized","seqNo":2,"transactionInfo":{"transactionId":"T1"}}';

beforeEach(() => {
  station = new FakeSocket();
  csms = new FakeSocket();
  scheduler = new ManualScheduler(NOW);
  queueStore = new MemoryQueueStore();
  statuses = new MemoryStatusStore();
  authStore = new MemoryAuthStore();
  functions = ['AuthorizationCache', 'LocalAuthorizationList'];
  notStored = 0;
  settings = {
    localBoot: 'Accepted',
    unknownAllowed: false,
    attempts: 3,
    intervalS: 60,
    thresholdS: 60,
  };
  securityEvents = [];
  securityInfo = [];
  heldChanges = 0;
  queueChanges = [];
  bootRefused = [];
  logger = memoryLogger();
});

describe('offline answers (table 7.4, LC.120 to LC.130)', () => {
  it('LC.121 answers {} only after the TransactionEvent is stored, and queues its payload byte for byte', async () => {
    session();
    station.receive(`[2,"m1","TransactionEvent", ${TX_STARTED} ]`);
    await flush();
    expect(queueStore.rows.map((r) => [r.action, r.payload])).toEqual([
      ['TransactionEvent', TX_STARTED],
    ]);
    expect(station.frames()).toEqual([[3, 'm1', {}]]);
    expect(csms.sent).toEqual([]);
  });

  it('G5 leaves a TransactionEvent it could not store unanswered and closes that station, so the station keeps it (LC.121, I6)', async () => {
    session();
    queueStore.failNext = true;
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    expect(queueStore.rows).toEqual([]);
    expect(station.sent).toEqual([]);
    expect(notStored).toBe(1);
  });

  it('LC.120 answers a StatusNotification and keeps only the latest per EVSE and connector', async () => {
    session();
    const status = (s: string): string =>
      `{"timestamp":"2026-12-15T11:00:00Z","connectorStatus":"${s}","evseId":1,"connectorId":1}`;
    station.receive(`[2,"s1","StatusNotification",${status('Occupied')}]`);
    station.receive(`[2,"s2","StatusNotification",${status('Available')}]`);
    await flush();
    expect(station.frames()).toEqual([
      [3, 's1', {}],
      [3, 's2', {}],
    ]);
    expect([...statuses.rows.values()].map((r) => [r.payload, r.sent])).toEqual([
      [status('Available'), false],
    ]);
    expect(queueStore.rows).toEqual([]);
  });

  it('LC.122 queues NotifyEvents other than AvailabilityState, which LC.120 keeps as a status', async () => {
    session();
    const availability =
      '{"generatedAt":"2026-12-15T11:00:00Z","seqNo":0,"eventData":[{"eventId":1,"timestamp":"2026-12-15T11:00:00Z","trigger":"Delta","actualValue":"Occupied","eventNotificationType":"HardWiredNotification","component":{"name":"Connector","evse":{"id":2,"connectorId":1}},"variable":{"name":"AvailabilityState"}}]}';
    const fault =
      '{"generatedAt":"2026-12-15T11:00:00Z","seqNo":1,"eventData":[{"eventId":2,"timestamp":"2026-12-15T11:00:00Z","trigger":"Alerting","actualValue":"true","eventNotificationType":"HardWiredMonitor","component":{"name":"EVSE","evse":{"id":2}},"variable":{"name":"Problem"}}]}';
    station.receive(`[2,"n1","NotifyEvent",${availability}]`);
    station.receive(`[2,"n2","NotifyEvent",${fault}]`);
    await flush();
    expect(station.frames()).toEqual([
      [3, 'n1', {}],
      [3, 'n2', {}],
    ]);
    expect([...statuses.rows.values()].map((r) => [r.evseId, r.connectorId, r.action])).toEqual([
      [2, 1, 'NotifyEvent'],
    ]);
    expect(queueStore.rows.map((r) => [r.action, r.payload])).toEqual([['NotifyEvent', fault]]);
  });

  it('LC.124 answers Heartbeat with the LC clock and Authorize from the list; LC.125 leaves MeterValues unanswered', async () => {
    session();
    authStore.list.set('ISO14443:AA11', JSON.stringify({ status: 'Accepted' }));
    station.receive('[2,"h1","Heartbeat",{}]');
    station.receive('[2,"a1","Authorize",{"idToken":{"idToken":"AA11","type":"ISO14443"}}]');
    station.receive(
      '[2,"mv","MeterValues",{"evseId":1,"meterValue":[{"timestamp":"2026-12-15T11:00:00Z","sampledValue":[{"value":1}]}]}]',
    );
    await flush();
    expect(station.frames()).toEqual([
      [3, 'h1', { currentTime: '2026-12-15T12:00:00.000Z' }],
      [3, 'a1', { idTokenInfo: { status: 'Accepted' } }],
    ]);
  });

  it('LC.125 leaves Authorize unanswered when no list, cache or unknown option is active', async () => {
    functions = [];
    session();
    station.receive('[2,"a1","Authorize",{"idToken":{"idToken":"AA11","type":"ISO14443"}}]');
    await flush();
    expect(station.sent).toEqual([]);
  });

  it('I7 refuses an unknown token offline and answers a queued transaction of a refused token with its status', async () => {
    session();
    authStore.cache.set('ISO14443:AA11', {
      idTokenInfo: JSON.stringify({ status: 'Blocked' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    station.receive('[2,"a1","Authorize",{"idToken":{"idToken":"ZZ99","type":"ISO14443"}}]');
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    expect(station.frames()).toEqual([
      [3, 'a1', { idTokenInfo: { status: 'Unknown' } }],
      [3, 't1', { idTokenInfo: { status: 'Blocked' } }],
    ]);
    // The event is still queued: the CSMS gets the whole record (I6).
    expect(queueStore.rows).toHaveLength(1);
  });

  it('LC.130 drops a station reply to a CSMS call that arrives while the CSMS is away', async () => {
    const s = session({ online: true });
    csms.receive('[2,"c1","GetVariables",{"getVariableData":[]}]');
    s.csmsLost();
    station.receive('[3,"c1",{"getVariableResult":[]}]');
    await flush();
    expect(csms.sent).toEqual([]);
  });

  it('LC.063 and LC.064 answer an unverified station Pending and SecurityError for anything else', async () => {
    session({ verified: false });
    station.receive(
      '[2,"b1","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V"}}]',
    );
    station.receive('[2,"h1","Heartbeat",{}]');
    await flush();
    const [boot, heartbeat] = station.frames();
    expect(boot).toEqual([
      3,
      'b1',
      { currentTime: '2026-12-15T12:00:00.000Z', interval: 300, status: 'Pending' },
    ]);
    expect(heartbeat?.slice(0, 3)).toEqual([4, 'h1', 'SecurityError']);
  });

  it('LC.090 to LC.092 answer a verified station with LocalBootNotificationResponse', async () => {
    for (const status of ['Accepted', 'Pending', 'Rejected']) {
      station = new FakeSocket();
      settings.localBoot = status;
      session();
      station.receive(
        '[2,"b1","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V"}}]',
      );
      await flush();
      expect(station.frames()[0]?.[2]).toMatchObject({ status });
    }
  });

  it('answers a 1.6 station waiting for its cut-off limit as 7.8 step 4 says, and leaves its transactions unanswered', async () => {
    session({ protocol: 'ocpp1.6' });
    authStore.cache.set('1.6:TAG1', {
      idTokenInfo: JSON.stringify({ status: 'Accepted' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    station.receive('[2,"h","Heartbeat",{}]');
    station.receive('[2,"a","Authorize",{"idTag":"TAG1"}]');
    station.receive(
      '[2,"s","StatusNotification",{"connectorId":1,"errorCode":"NoError","status":"Charging"}]',
    );
    station.receive(
      '[2,"t","StartTransaction",{"connectorId":1,"idTag":"TAG1","meterStart":0,"timestamp":"2026-12-15T11:00:00Z"}]',
    );
    station.receive('[2,"m","MeterValues",{"connectorId":1,"meterValue":[]}]');
    await flush();
    expect(station.frames()).toEqual([
      [3, 'h', { currentTime: '2026-12-15T12:00:00.000Z' }],
      [3, 'a', { idTagInfo: { status: 'Accepted' } }],
      [3, 's', {}],
    ]);
    expect(queueStore.rows).toEqual([]);
  });
});

/** Answers every call the LC sent to the CSMS socket with `reply` and returns them. */
function answerCsms(reply: (frame: unknown[]) => string | null): unknown[][] {
  const frames = csms.take();
  for (const frame of frames) {
    if (frame[0] !== 2) continue;
    const text = reply(frame);
    if (text !== null) csms.receive(text);
  }
  return frames;
}

const ok = (frame: unknown[]): string => `[3,${JSON.stringify(frame[1])},{}]`;

/** Marks a queued row held, as E13 leaves it (LCD-49). */
function markHeld(index: number, attempts = 3): void {
  const row = queueStore.rows[index];
  if (row === undefined) throw new Error('no queued row');
  row.held = true;
  row.attempts = attempts;
}

describe('drain after the CSMS returns (plan 12, LC.150 to LC.230)', () => {
  it('LC.200 delivers the queue in seq order under lc- ids with each payload byte for byte, and LC.123 keeps the replies at the LC', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    station.receive(`[2,"m2","TransactionEvent",${TX_UPDATED}]`);
    station.receive(`[2,"m3","TransactionEvent",${TX_ENDED}]`);
    await flush();
    station.take();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    const delivered: string[] = [];
    for (let i = 0; i < 6; i++) {
      await flush();
      for (const frame of answerCsms(ok)) {
        expect(isLcMessageId(frame[1] as string)).toBe(true);
        delivered.push(JSON.stringify(frame[3]));
      }
    }
    expect(await drained).toBe('online');
    // Raw text check: the LC rebuilt the frame around the stored payload text.
    expect(delivered).toEqual(
      [TX_STARTED, TX_UPDATED, TX_ENDED].map((t) => JSON.stringify(JSON.parse(t))),
    );
    expect(queueStore.rows).toEqual([]);
    expect(station.sent).toEqual([]);
    expect(s.mode()).toBe('online');
  });

  it('sends a status whose store write was still running when a drain round began, before the pair goes online', async () => {
    // The write commits while the round reads the statuses: the round must not end on it.
    let commit: () => void = () => undefined;
    const committed = new Promise<void>((resolve) => (commit = resolve));
    const put = statuses.putStatus.bind(statuses);
    statuses.putStatus = async (row) => {
      await committed;
      return put(row);
    };
    const list = statuses.listStatus.bind(statuses);
    statuses.listStatus = async (id, unsentOnly) => {
      const rows = await list(id, unsentOnly);
      commit();
      await flush();
      return rows;
    };
    const s = session();
    station.receive(
      '[2,"s1","StatusNotification",{"timestamp":"2026-12-15T11:00:00Z","connectorStatus":"Occupied","evseId":1,"connectorId":1}]',
    );
    await flush();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    const sent: unknown[] = [];
    for (let i = 0; i < 6; i++) {
      await flush();
      sent.push(...answerCsms(ok).map((f) => f[2]));
    }
    expect(await drained).toBe('online');
    expect(sent).toEqual(['StatusNotification']);
    expect([...statuses.rows.values()].map((r) => r.sent)).toEqual([true]);
  });

  it('sends the stored payload text unchanged inside the frame (I6)', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    void s.csmsBack(csms as unknown as WebSocket);
    await flush();
    expect(csms.sent[0]).toContain(`"TransactionEvent",${TX_STARTED}]`);
  });

  it('keeps new transaction messages behind the queue while it drains, so the CSMS sees the station order', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    // Seq 0 is in flight; the station sends seq 1 now: it is answered locally and queued.
    station.receive(`[2,"m2","TransactionEvent",${TX_UPDATED}]`);
    station.receive('[2,"h1","Heartbeat",{}]');
    await flush();
    const first = csms.take();
    expect(first.map((f) => f[2])).toEqual(['TransactionEvent', 'Heartbeat']);
    expect((first[0]?.[3] as { seqNo: number }).seqNo).toBe(0);
    for (const frame of first) if (frame[2] === 'TransactionEvent') csms.receive(ok(frame));
    await flush();
    const second = answerCsms(ok);
    expect(second.map((f) => (f[3] as { seqNo: number }).seqNo)).toEqual([1]);
    await flush();
    expect(await drained).toBe('online');
    // Once drained, the station's messages are relayed again.
    station.receive(`[2,"m3","TransactionEvent",${TX_ENDED}]`);
    expect(csms.frames().at(-1)).toEqual([2, 'm3', 'TransactionEvent', JSON.parse(TX_ENDED)]);
  });

  it('LC.220 retries a refused TransactionEvent after MessageAttemptInterval times the failures and holds it after MessageAttempts (E13, LCD-49)', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    station.receive(`[2,"m2","TransactionEvent",${TX_UPDATED}]`);
    await flush();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    const refuse = (frame: unknown[]): string =>
      `[4,${JSON.stringify(frame[1])},"InternalError","busy",{}]`;
    await flush();
    expect(answerCsms(refuse)).toHaveLength(1);
    await flush();
    expect(queueStore.rows[0]).toMatchObject({ attempts: 1, nextAttemptAt: NOW + 60_000 });
    scheduler.advance(59_999);
    await flush();
    expect(csms.sent).toEqual([]);
    scheduler.advance(1);
    await flush();
    expect(answerCsms(refuse)).toHaveLength(1);
    await flush();
    expect(queueStore.rows[0]).toMatchObject({
      attempts: 2,
      nextAttemptAt: NOW + 60_000 + 120_000,
    });
    scheduler.advance(120_000);
    await flush();
    // Third failure: held, not discarded (LCD-49); the next message still goes.
    expect(answerCsms(refuse)).toHaveLength(1);
    await flush();
    expect(securityEvents).toEqual(['TransactionEventHeld']);
    expect(securityInfo).toEqual(['CS01 seq 1: InternalError: busy']);
    expect(heldChanges).toBe(1);
    const next = answerCsms(ok);
    expect(next.map((f) => (f[3] as { seqNo: number }).seqNo)).toEqual([1]);
    await flush();
    expect(await drained).toBe('online');
    // The held event stays stored, counted, and is not sent again by itself.
    expect(queueStore.rows).toEqual([
      expect.objectContaining({ seq: 1, attempts: 3, held: true, payload: TX_STARTED }),
    ]);
    scheduler.advance(3_600_000);
    await flush();
    expect(csms.sent).toEqual([]);
  });

  it('LCD-49 skips a held event in the drain, so the later messages of the station go after a reconnect', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    station.receive(`[2,"m2","TransactionEvent",${TX_UPDATED}]`);
    station.receive(`[2,"m3","TransactionEvent",${TX_ENDED}]`);
    await flush();
    markHeld(0);
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    const first = answerCsms(ok);
    await flush();
    const second = answerCsms(ok);
    await flush();
    expect([...first, ...second].map((f) => (f[3] as { seqNo: number }).seqNo)).toEqual([1, 2]);
    expect(await drained).toBe('online');
    expect(queueStore.rows.map((r) => r.seq)).toEqual([1]);
    expect(securityEvents).toEqual([]);
  });

  it('LCD-49 resumeDrain sends released events of an online pair, and is ignored while offline', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    markHeld(0);
    s.resumeDrain(); // Offline: nothing to send on.
    await flush();
    expect(s.mode()).toBe('offline');
    expect(await s.csmsBack(csms as unknown as WebSocket)).toBe('online');
    expect(csms.sent).toEqual([]);
    await queueStore.releaseHeld(null);
    s.resumeDrain();
    expect(s.mode()).toBe('draining');
    await flush();
    expect(answerCsms(ok).map((f) => (f[3] as { seqNo: number }).seqNo)).toEqual([0]);
    await flush();
    expect(s.mode()).toBe('online');
    expect(queueStore.rows).toEqual([]);
  });

  it('LC.220 counts a message timeout as a failure while the CSMS socket stays open', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    void s.csmsBack(csms as unknown as WebSocket);
    await flush();
    csms.take();
    scheduler.advance(30_000);
    await flush();
    expect(queueStore.rows[0]).toMatchObject({ attempts: 1 });
  });

  it('keeps a message whose delivery the lost link cut, with no attempt counted, and delivers it again (idempotent replay)', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    const first = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    expect(csms.take()).toHaveLength(1);
    s.csmsLost();
    expect(await first).toBe('lost');
    expect(queueStore.rows[0]).toMatchObject({ attempts: 0 });
    const again = new FakeSocket();
    csms = again;
    const second = s.csmsBack(again as unknown as WebSocket);
    await flush();
    const frames = answerCsms(ok);
    expect(frames.map((f) => (f[3] as { seqNo: number }).seqNo)).toEqual([0]);
    await flush();
    expect(await second).toBe('online');
    expect(queueStore.rows).toEqual([]);
  });

  it('LC.230 drops a queued NotifyEvent after one timeout', async () => {
    const s = session();
    station.receive(
      '[2,"n1","NotifyEvent",{"generatedAt":"2026-12-15T11:00:00Z","seqNo":0,"eventData":[{"eventId":1,"timestamp":"2026-12-15T11:00:00Z","trigger":"Alerting","actualValue":"x","eventNotificationType":"HardWiredMonitor","component":{"name":"EVSE"},"variable":{"name":"Problem"}}]}]',
    );
    await flush();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    csms.take();
    scheduler.advance(30_000);
    await flush();
    expect(await drained).toBe('online');
    expect(queueStore.rows).toEqual([]);
  });

  it('LC.150 resends every status after more than OfflineThreshold, and only the unsent ones (LC.120) after a shorter outage', async () => {
    const s = session({ online: true });
    station.receive(
      '[2,"s1","StatusNotification",{"timestamp":"2026-12-15T11:00:00Z","connectorStatus":"Available","evseId":1,"connectorId":1}]',
    );
    await flush();
    expect(csms.take()).toHaveLength(1); // relayed online and kept as sent
    s.csmsLost();
    station.receive(
      '[2,"s2","StatusNotification",{"timestamp":"2026-12-15T11:00:00Z","connectorStatus":"Occupied","evseId":2,"connectorId":1}]',
    );
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    // Short outage: only the unsent status, then the queue.
    let drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    let frames = answerCsms(ok);
    expect(frames.map((f) => [f[2], (f[3] as { evseId?: number }).evseId])).toEqual([
      ['StatusNotification', 2],
    ]);
    await flush();
    expect(answerCsms(ok).map((f) => f[2])).toEqual(['TransactionEvent']);
    await flush();
    expect(await drained).toBe('online');
    // Long outage: every status of the station goes again.
    s.csmsLost();
    scheduler.advance(60_001);
    drained = s.csmsBack(csms as unknown as WebSocket);
    frames = [];
    for (let i = 0; i < 3; i++) {
      await flush();
      frames.push(...answerCsms(ok));
    }
    expect(frames.map((f) => (f[3] as { evseId: number }).evseId).sort()).toEqual([1, 2]);
    await flush();
    expect(await drained).toBe('online');
  });

  it('LC.095 and LC.096 trigger the boot of a station booted locally; the station boot is relayed', async () => {
    const s = session();
    station.receive(
      '[2,"b1","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V"}}]',
    );
    await flush();
    station.take();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    const [trigger] = station.take();
    expect(trigger?.slice(2)).toEqual(['TriggerMessage', { requestedMessage: 'BootNotification' }]);
    station.receive(`[3,${JSON.stringify(trigger?.[1])},{"status":"Accepted"}]`);
    station.receive(
      '[2,"b2","BootNotification",{"reason":"Triggered","chargingStation":{"model":"M","vendorName":"V"}}]',
    );
    await flush();
    expect(csms.frames()).toEqual([
      [
        2,
        'b2',
        'BootNotification',
        { reason: 'Triggered', chargingStation: { model: 'M', vendorName: 'V' } },
      ],
    ]);
    expect(await drained).toBe('online');
  });

  it('LC.097 to LC.099 send the boot for a station that refuses the trigger, and reset it when the CSMS does not accept', async () => {
    const s = session();
    const boot =
      '{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V","serialNumber":"S1"}}';
    station.receive(`[2,"b1","BootNotification",${boot}]`);
    await flush();
    station.take();
    void s.csmsBack(csms as unknown as WebSocket);
    await flush();
    const [trigger] = station.take();
    station.receive(`[3,${JSON.stringify(trigger?.[1])},{"status":"Rejected"}]`);
    await flush();
    const [onBehalf] = csms.take();
    expect(onBehalf?.[2]).toBe('BootNotification');
    expect(csms.sent).toEqual([]);
    expect(isLcMessageId(onBehalf?.[1] as string)).toBe(true);
    csms.receive(
      `[3,${JSON.stringify(onBehalf?.[1])},{"currentTime":"2026-12-15T12:00:00Z","interval":60,"status":"Pending"}]`,
    );
    await flush();
    expect(bootRefused).toEqual(['CS01']);
    expect(station.frames().at(-1)?.slice(2)).toEqual(['Reset', { type: 'Immediate' }]);
  });

  const BOOT =
    '{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V","serialNumber":"S1"}}';
  const bootReply = (id: string, status: string): string =>
    `[3,"${id}",{"currentTime":"2026-12-15T12:00:00Z","interval":60,"status":"${status}"}]`;

  it.each([[['AuthorizationCache']], [['Proxy']]] as LcFunction[][][])(
    'LC.064 and G8 answer an unverified station SecurityError until its own boot is Accepted, with %s',
    async (active) => {
      functions = active;
      const s = session({ verified: false });
      const probe = async (id: string): Promise<void> => {
        station.take();
        station.receive(`[2,"${id}","TransactionEvent",${TX_STARTED}]`);
        await flush();
        expect(station.take().map((f) => f.slice(0, 3))).toEqual([[4, id, 'SecurityError']]);
      };
      await probe('p1');
      const drained = s.csmsBack(csms as unknown as WebSocket);
      await flush();
      const [trigger] = station.take();
      // The CSMS took the connection; the station has no boot answer yet.
      await probe('p2');
      station.receive(`[3,${JSON.stringify(trigger?.[1])},{"status":"Accepted"}]`);
      expect(await drained).toBe('online');
      await probe('p3');
      station.receive(`[2,"b1","BootNotification",${BOOT}]`);
      csms.receive(bootReply('b1', 'Pending'));
      await probe('p4');
      station.receive(`[2,"b2","BootNotification",${BOOT}]`);
      await probe('p5');
      // The CSMS is lost with the answer open.
      s.csmsLost();
      await probe('p6');
      expect(csms.take().map((f) => f[1])).toEqual(['b1', 'b2']);
      csms = new FakeSocket();
      void s.csmsBack(csms as unknown as WebSocket);
      station.receive(`[2,"b3","BootNotification",${BOOT}]`);
      // An answer later than the message timeout still counts: the station gets it.
      scheduler.advance(30_000);
      csms.receive(bootReply('b3', 'Accepted'));
      station.take();
      station.receive('[2,"h1","Heartbeat",{}]');
      await flush();
      expect(csms.frames().at(-1)).toEqual([2, 'h1', 'Heartbeat', {}]);
      expect(station.closed).toBeUndefined();
      expect(queueStore.rows).toEqual([]);
    },
  );

  it.each(['Rejected', 'no answer'])(
    'LC.064 closes an unverified station whose trigger got %s, so it connects again instead of staying locked out',
    async (answer) => {
      const s = session({ verified: false });
      station.receive(`[2,"b1","BootNotification",${BOOT}]`);
      await flush();
      station.take();
      void s.csmsBack(csms as unknown as WebSocket);
      await flush();
      const [trigger] = station.take();
      if (answer === 'no answer') scheduler.advance(30_000);
      else station.receive(`[3,${JSON.stringify(trigger?.[1])},{"status":"Rejected"}]`);
      await flush();
      expect(station.closed).toBe(1000);
      // No boot on its behalf (LC.097 is for cached credentials): it would stay Pending itself.
      expect(csms.sent).toEqual([]);
    },
  );

  it('LC.066 triggers the boot of a station admitted unverified once the CSMS accepted it', async () => {
    const s = session({ verified: false });
    void s.csmsBack(csms as unknown as WebSocket);
    await flush();
    expect(station.frames().at(-1)?.slice(2)).toEqual([
      'TriggerMessage',
      { requestedMessage: 'BootNotification' },
    ]);
  });
});

describe('review fixes of the offline answers and the drain', () => {
  it('L1 leaves a TransactionEvent unanswered, still queued, when the refusal check fails', async () => {
    session();
    authStore.getAuthCache = () => Promise.reject(new Error('store read failed'));
    authStore.cache.set('ISO14443:AA11', {
      idTokenInfo: JSON.stringify({ status: 'Blocked' }),
      expiresAt: NOW + 60_000,
      updatedAt: NOW,
    });
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    expect(station.sent).toEqual([]);
    expect(queueStore.rows).toHaveLength(1);
  });

  it('L2 leaves an offline Authorize unanswered when the store read fails, and the process keeps running', async () => {
    session();
    authStore.getLocalListEntry = () => Promise.reject(new Error('store read failed'));
    station.receive('[2,"a1","Authorize",{"idToken":{"idToken":"AA11","type":"ISO14443"}}]');
    await flush();
    expect(station.sent).toEqual([]);
    expect(logger.lines().some((l) => l['msg'] === 'station message not answered locally')).toBe(
      true,
    );
  });

  it('L3 reports a queue change when a TransactionEvent is queued and when it is delivered', async () => {
    const s = session();
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    expect(queueChanges).toEqual(['CS01']);
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    answerCsms(ok);
    expect(await drained).toBe('online');
    expect(queueChanges).toEqual(['CS01', 'CS01']);
  });

  it('L5 starts a failed drain again after DRAIN_RETRY_MS while the pair drains', async () => {
    const s = session();
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    const peek = queueStore.peekQueue.bind(queueStore);
    let fail = true;
    queueStore.peekQueue = (id, limit) => {
      if (fail) {
        fail = false;
        return Promise.reject(new Error('store read failed'));
      }
      return peek(id, limit);
    };
    expect(await s.csmsBack(csms as unknown as WebSocket)).toBe('lost');
    expect(s.mode()).toBe('draining');
    expect(csms.sent).toEqual([]);
    scheduler.advance(DRAIN_RETRY_MS);
    await flush();
    expect(answerCsms(ok).map((f) => f[2])).toEqual(['TransactionEvent']);
    await flush();
    expect(s.mode()).toBe('online');
    expect(queueStore.rows).toEqual([]);
  });

  it('LC.123 keeps a duplicate or late CSMS reply to a drain delivery at the LC', async () => {
    const s = session();
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    station.take();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    const frames = answerCsms(ok);
    expect(await drained).toBe('online');
    csms.receive(ok(frames[0] ?? []));
    expect(station.sent).toEqual([]);
  });

  it('M2 relays a CSMS RequestStopTransaction to the station unchanged while the pair drains', async () => {
    const s = session();
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    station.take();
    void s.csmsBack(csms as unknown as WebSocket);
    await flush();
    expect(s.mode()).toBe('draining');
    const stop = '[2,"c9","RequestStopTransaction",{"transactionId":"T1"}]';
    csms.receive(stop);
    expect(station.sent).toEqual([stop]);
  });

  it('M4 never goes online while a station TransactionEvent is still being stored after the last head()', async () => {
    const s = session();
    // The store commits the enqueue only when the test opens the gate; reads yield to the loop.
    const enqueue = queueStore.enqueue.bind(queueStore);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    queueStore.enqueue = async (id, action, payload) => {
      await gate;
      return enqueue(id, action, payload);
    };
    const peek = queueStore.peekQueue.bind(queueStore);
    queueStore.peekQueue = async (id, limit) => {
      await settle();
      return peek(id, limit);
    };
    const drained = s.csmsBack(csms as unknown as WebSocket);
    // Draining: the station's event is answered locally and its write is still running.
    station.receive(`[2,"t1","TransactionEvent",${TX_STARTED}]`);
    await flush();
    expect(s.mode()).toBe('draining');
    open();
    await flush();
    // The event went through the drain before the pair went online: the order holds (I6).
    const frames = answerCsms(ok);
    expect(frames.map((f) => f[2])).toEqual(['TransactionEvent']);
    expect(isLcMessageId(frames[0]?.[1] as string)).toBe(true);
    expect(await drained).toBe('online');
    expect(queueStore.rows).toEqual([]);
  });
});

describe('Proxy while the CSMS is away and coming back (LC.110 to LC.230, safety spec G1, G3)', () => {
  beforeEach(() => {
    functions = ['Proxy'];
  });

  it('LC.120 to LC.125 answer and store like every other function, and leave an Authorize unanswered', async () => {
    const s = session({ online: true });
    s.csmsLost();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    station.receive('[2,"a1","Authorize",{"idToken":{"idToken":"AA11","type":"ISO14443"}}]');
    station.receive('[2,"h1","Heartbeat",{}]');
    station.receive(
      '[2,"s1","StatusNotification",{"timestamp":"2026-12-15T11:00:00Z","connectorStatus":"Occupied","evseId":1,"connectorId":1}]',
    );
    await flush();
    expect(
      station
        .frames()
        .map((f) => f[1])
        .sort(),
    ).toEqual(['h1', 'm1', 's1']);
    expect(queueStore.rows.map((r) => r.payload)).toEqual([TX_STARTED]);
    expect((await statuses.listStatus('CS01')).map((r) => r.sent)).toEqual([false]);
  });

  it('G3 accepts no card, also not one that waits in the cache or the list of another function', async () => {
    authStore.list.set('ISO14443:AA11', JSON.stringify({ status: 'Accepted' }));
    session();
    station.receive('[2,"a1","Authorize",{"idToken":{"idToken":"AA11","type":"ISO14443"}}]');
    await flush();
    expect(station.sent).toEqual([]);
    settings.unknownAllowed = true;
    station.receive('[2,"a2","Authorize",{"idToken":{"idToken":"AA11","type":"ISO14443"}}]');
    await flush();
    expect(station.frames()).toEqual([[3, 'a2', { idTokenInfo: { status: 'Accepted' } }]]);
  });

  it('G1 drains, then relays byte for byte again, with late and repeated lc- replies kept at the LC', async () => {
    const s = session();
    station.receive(`[2,"m1","TransactionEvent",${TX_STARTED}]`);
    station.receive(
      '[2,"b1","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V"}}]',
    );
    await flush();
    station.take();
    const drained = s.csmsBack(csms as unknown as WebSocket);
    await flush();
    const [trigger] = station.take();
    expect(trigger?.[2]).toBe('TriggerMessage');
    // The trigger times out; the boot on behalf is Accepted; the queue follows.
    scheduler.advance(30_000);
    await flush();
    const [boot] = csms.take();
    expect(boot?.[2]).toBe('BootNotification');
    csms.receive(`[3,${JSON.stringify(boot?.[1])},{"status":"Accepted"}]`);
    await flush();
    const delivered = answerCsms(ok);
    expect(delivered.map((f) => f[3])).toEqual([JSON.parse(TX_STARTED)]);
    expect(await drained).toBe('online');
    station.take();
    // Late and repeated replies to the LC's own calls stay here, both ways.
    station.receive(`[3,${JSON.stringify(trigger?.[1])},{"status":"Accepted"}]`);
    csms.receive(ok(delivered[0] ?? []));
    expect(station.sent).toEqual([]);
    expect(csms.sent).toEqual([]);
    // Everything else passes with its bytes, odd spacing included.
    const up = `[2, "x1", "TransactionEvent", ${TX_ENDED} ]`;
    const down = '[2, "x2", "SetChargingProfile", {"evseId": 1.0}]';
    station.receive(up);
    csms.receive(down);
    expect(csms.sent).toEqual([up]);
    expect(station.sent).toEqual([down]);
    await expect(s.callStation('Reset', { type: 'Immediate' })).rejects.toThrow(/Proxy/);
  });
});

describe('Proxy mode keeps the latest status (safety spec 10.7, U2)', () => {
  it('stores a relayed StatusNotification as sent, so the charging check reads it after a restart', async () => {
    functions = ['Proxy'];
    session({ online: true });
    const raw =
      '{"timestamp":"2026-12-15T11:00:00Z","connectorStatus":"Occupied","evseId":1,"connectorId":1}';
    station.receive(`[2,"p1","StatusNotification",${raw}]`);
    await flush();
    expect(csms.frames().at(-1)).toEqual([2, 'p1', 'StatusNotification', JSON.parse(raw)]);
    const rows = await statuses.listStatus('CS01');
    expect(rows.map((r) => [r.payload, r.sent])).toEqual([[raw, true]]);
  });
});
