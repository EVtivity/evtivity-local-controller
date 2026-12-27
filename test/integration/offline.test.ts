// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// A whole controller in-process between a TLS CSMS stub and TLS test stations, with the WAN cut
// by refusing and dropping every CSMS connection (plan 10.3, 12, 13): charging records queued and
// delivered in order after the CSMS returns, also across a controller restart, offline
// authorization, and the 1.6 cut-off. Every test runs in both modes (owner requirement); where a
// step uses the own connection, Universal mode takes the admin page instead, as each test says.

import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { isLcMessageId } from '../../src/lib/ids.js';
import { AdminClient } from '../../src/testing/admin-client.js';
import { type CsmsStub, waitFor, waitForValue } from '../../src/testing/csms-stub.js';
import type { TestController } from '../../src/testing/controller.js';
import { MODES, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const PASSWORD = 'station-password-1';
const ADMIN_PASSWORD = 'correct horse battery staple 1';

describe.each(MODES)('$name mode', (mode) => {
  let pki: TestPki;
  let stub: CsmsStub;
  let lc: TestController | undefined;
  let csmsDown = false;
  /** The CSMS leaves members' TransactionEvents unanswered (a refusal by timeout, E13). */
  let refuseTransactions = false;
  /** How the CSMS answers a member BootNotification (LC.098: Rejected or Pending). */
  let memberBoot = 'Accepted';
  /** Stub connections before this index belong to earlier tests. */
  let firstConnection = 0;
  /** EVtivity mode only: the own connection. */
  const own = mode.sources.ownConnection;

  beforeAll(async () => {
    pki = createTestPki();
    stub = mode.csms({
      pki,
      stations: { CS01: PASSWORD, CS16: PASSWORD },
      authorize: () => (csmsDown ? 503 : undefined),
      answer: (identity, action, _payload, messageId) => {
        if (identity === OWN_ID) {
          if (action === 'DataTransfer') return { status: 'Accepted' };
          return action === 'SecurityEventNotification' ? {} : undefined;
        }
        if (action === 'TransactionEvent' && refuseTransactions) return null;
        if (action === 'TransactionEvent' && txSilent) return null;
        if (action === 'TransactionEvent' && txReplies.length > 0) {
          const next = txReplies.shift();
          if (next === 'drop') return null;
          setImmediate(() => {
            stub.connection(identity)?.socket.send(JSON.stringify([3, messageId, {}]));
          });
        }
        if (action === 'Authorize') return { idTokenInfo: { status: 'Accepted' } };
        if (action === 'BootNotification') {
          return { status: memberBoot, interval: 300, currentTime: new Date().toISOString() };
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
    csmsDown = false;
    refuseTransactions = false;
    memberBoot = 'Accepted';
    txReplies = [];
    txSilent = false;
  });

  async function start(
    functions = 'AuthorizationCache,LocalAuthorizationList',
  ): Promise<TestController> {
    lc = await mode.start(stub, { pki, members: ['CS01', 'CS16'] });
    // The CSMS (or, in Universal mode, the operator) turns the offline functions on (LC.014: none
    // stored means Proxy).
    await lc.controller.deviceModel.set([
      {
        component: { name: 'LocalController' },
        variable: { name: 'Functions' },
        attributeValue: functions,
      },
    ]);
    return lc;
  }

  /** A restart on the same store while the CSMS may be away (no wait for the own connection). */
  async function restart(
    reuse: { dir: string; storeKey: Buffer },
    admin = false,
  ): Promise<TestController> {
    lc = await mode.start(stub, { pki, members: ['CS01'], reuse, admin }, false);
    return lc;
  }

  const station = (id: string, protocols = ['ocpp2.1']) =>
    connectStation({
      port: lc?.controller.stationPort ?? 0,
      id,
      ca: pki.caCert,
      password: PASSWORD,
      protocols,
    });

  /** The WAN goes down: the CSMS refuses and every open CSMS socket drops. */
  function cutWan(): void {
    csmsDown = true;
    for (const conn of stub.connections) conn.socket.terminate();
  }

  /**
   * How the CSMS answers the next member TransactionEvent deliveries (L16): each entry is used
   * once, then deliveries are answered normally. 'drop' leaves one unanswered (a lost reply),
   * 'twice' answers it two times (a duplicate reply), 'none' leaves every one unanswered.
   */
  let txReplies: ('drop' | 'twice')[] = [];
  let txSilent = false;

  /** Sends a call and resolves with the reply frame, or null after `ms`. */
  function call(
    socket: WebSocket,
    frames: string[],
    text: string,
    ms = 1500,
  ): Promise<unknown[] | null> {
    const id = (JSON.parse(text) as unknown[])[1];
    socket.send(text);
    return waitFor(
      () => frames.some((f) => (JSON.parse(f) as unknown[])[1] === id),
      `the reply to ${String(id)}`,
      ms,
    ).then(
      () =>
        JSON.parse(frames.find((f) => (JSON.parse(f) as unknown[])[1] === id) ?? '[]') as unknown[],
      () => null,
    );
  }

  const TX = [
    '{"eventType":"Started","timestamp":"2026-12-15T11:00:00.000Z","triggerReason":"Authorized","seqNo":0,"offline":true,"transactionInfo":{"transactionId":"TX1"},"idToken":{"idToken":"04A1","type":"ISO14443"},"evse":{"id":1,"connectorId":1}}',
    '{"eventType":"Updated","timestamp":"2026-12-15T11:05:00.000Z","triggerReason":"MeterValuePeriodic","seqNo":1,"offline":true,"transactionInfo":{"transactionId":"TX1"},"meterValue":[{"timestamp":"2026-12-15T11:05:00.000Z","sampledValue":[{"value":1500.50}]}]}',
    '{"eventType":"Ended","timestamp":"2026-12-15T11:10:00.000Z","triggerReason":"StopAuthorized","seqNo":2,"offline":true,"transactionInfo":{"transactionId":"TX1","stoppedReason":"Local"}}',
  ];

  /** The TransactionEvent payload texts the CSMS stub received from a member, in order. */
  function deliveredTransactions(identity: string): string[] {
    return stub.connections
      .slice(firstConnection)
      .filter((c) => c.identity === identity)
      .flatMap((c) => c.frames)
      .filter((f) => f.includes('"TransactionEvent"'))
      .map((f) => {
        const id = (JSON.parse(f) as unknown[])[1] as string;
        expect(isLcMessageId(id)).toBe(true);
        return f.slice(f.indexOf('"TransactionEvent",') + '"TransactionEvent",'.length, -1);
      });
  }

  describe('WAN cut with a 2.x member (plan 10.3 "CSMS link lost", I6, I7)', () => {
    it('keeps the station connected, answers it locally, and delivers its records in order byte for byte once the CSMS is back', async () => {
      await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      // Online: the CSMS accepts the token; the reply fills the shared cache.
      expect(
        await call(
          cs.socket,
          cs.frames,
          '[2,"a0","Authorize",{"idToken":{"idToken":"04A1","type":"ISO14443"}}]',
        ),
      ).toEqual([3, 'a0', { idTokenInfo: { status: 'Accepted' } }]);
      await waitForValue(
        () => lc?.controller.store.getAuthCache('ISO14443:04A1') ?? Promise.resolve(null),
        'the cache entry',
      );
      cutWan();
      await waitFor(
        () => conn.socket.readyState === conn.socket.CLOSED,
        'the member CSMS socket to drop',
      );
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'offline',
        'the pair to answer locally',
      );
      expect(cs.socket.readyState).toBe(cs.socket.OPEN);
      // I7: the cached token is accepted, an unknown one refused.
      expect(
        await call(
          cs.socket,
          cs.frames,
          '[2,"a1","Authorize",{"idToken":{"idToken":"04A1","type":"ISO14443"}}]',
        ),
      ).toEqual([3, 'a1', { idTokenInfo: { status: 'Accepted' } }]);
      expect(
        await call(
          cs.socket,
          cs.frames,
          '[2,"a2","Authorize",{"idToken":{"idToken":"FFFF","type":"ISO14443"}}]',
        ),
      ).toEqual([3, 'a2', { idTokenInfo: { status: 'Unknown' } }]);
      for (const [i, payload] of TX.entries()) {
        expect(
          await call(cs.socket, cs.frames, `[2,"t${String(i)}","TransactionEvent",${payload}]`),
        ).toEqual([3, `t${String(i)}`, {}]);
      }
      // LC.125: MeterValues get no answer while offline.
      expect(
        await call(
          cs.socket,
          cs.frames,
          '[2,"mv","MeterValues",{"evseId":1,"meterValue":[{"timestamp":"2026-12-15T11:06:00Z","sampledValue":[{"value":1}]}]}]',
          300,
        ),
      ).toBeNull();
      expect(await lc?.controller.store.queueDepth()).toBe(3);
      csmsDown = false;
      await waitFor(() => deliveredTransactions('CS01').length === 3, 'the queue to drain', 20_000);
      expect(deliveredTransactions('CS01')).toEqual(TX);
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'online',
        'the pair to relay again',
      );
      expect(await lc?.controller.store.queueDepth()).toBe(0);
    }, 30_000);

    it('LC.110 and LC.140 keep the station connected and its transaction records at the store quota', async () => {
      const running = await start();
      const { store, deviceModel } = running.controller;
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      cutWan();
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'offline',
        'the pair to answer locally',
      );
      await deviceModel.set([
        {
          component: { name: 'EVtivityLocalController' },
          variable: { name: 'StoreQuotaMB' },
          attributeValue: '64',
        },
      ]);
      const quota = 64 * 1024 * 1024;
      const answer = (i: number, payload: string): Promise<unknown[] | null> =>
        call(cs.socket, cs.frames, `[2,"q${String(i)}","TransactionEvent",${payload}]`);
      expect(await answer(0, TX[0] ?? '')).toEqual([3, 'q0', {}]);
      // The outage before: Updated events up to the quota.
      const padded = (seqNo: number): string =>
        JSON.stringify({
          eventType: 'Updated',
          triggerReason: 'MeterValuePeriodic',
          seqNo,
          transactionInfo: { transactionId: 'TX0' },
          customData: { vendorId: 'x'.repeat(256 * 1024) },
        });
      for (let i = 1; (await store.sizeBytes()) < quota; i++) {
        await store.enqueue('CS01', 'TransactionEvent', padded(i));
      }
      await waitForValue(
        async () => ((await store.sizeBytes()) < quota * 0.95 ? true : null),
        'the store to be thinned',
        20_000,
      );
      expect(cs.socket.readyState).toBe(cs.socket.OPEN);
      expect(await answer(1, TX[1] ?? '')).toEqual([3, 'q1', {}]);
      expect(await answer(2, TX[2] ?? '')).toEqual([3, 'q2', {}]);
      const kept = (await store.peekQueue('CS01', 10_000)).map((m) => m.payload);
      expect(kept.filter((p) => TX.includes(p))).toEqual(TX);
    }, 60_000);

    it('LC.080, LC.121 and LC.200 in Proxy mode: admits the known station while the CSMS is away, stores its records and delivers them', async () => {
      await start('Proxy');
      const first = await station('CS01');
      if (!first.ok) throw new Error('station did not connect');
      const conn = await stub.waitForConnection('CS01');
      await waitForValue(
        () => lc?.controller.store.getCredential('CS01') ?? Promise.resolve(null),
        'the cached credentials',
      );
      cutWan();
      await waitFor(
        () => conn.socket.readyState === conn.socket.CLOSED,
        'the member CSMS socket to drop',
      );
      first.socket.terminate();
      await waitFor(() => lc?.controller.members.session('CS01') === undefined, 'the pair to end');
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station not admitted while the CSMS is away');
      // No card is accepted, and none refused: Proxy has no list and no cache (LC.125).
      expect(
        await call(
          cs.socket,
          cs.frames,
          '[2,"a1","Authorize",{"idToken":{"idToken":"04A1","type":"ISO14443"}}]',
          300,
        ),
      ).toBeNull();
      for (const [i, payload] of TX.entries()) {
        expect(
          await call(cs.socket, cs.frames, `[2,"t${String(i)}","TransactionEvent",${payload}]`),
        ).toEqual([3, `t${String(i)}`, {}]);
      }
      csmsDown = false;
      await waitFor(() => deliveredTransactions('CS01').length === 3, 'the queue to drain', 20_000);
      expect(deliveredTransactions('CS01')).toEqual(TX);
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'online',
        'the pair to relay again',
      );
      // Relayed as bytes again, under the station's own message id.
      const up = '[2, "u9", "Heartbeat", { } ]';
      cs.socket.send(up);
      await waitFor(
        () => stub.connection('CS01')?.frames.includes(up) === true,
        'the relayed frame',
      );
    }, 40_000);

    it('keeps the queue through a controller restart and delivers it once (no lost record)', async () => {
      const first = await start();
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      // Accepted credentials are cached (LC.052), so the station can come back offline (LC.080).
      await waitForValue(
        () => first.controller.store.getCredential('CS01'),
        'the cached credentials',
      );
      cutWan();
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'offline',
        'the pair to answer locally',
      );
      expect(
        await call(cs.socket, cs.frames, `[2,"t0","TransactionEvent",${TX[0] ?? ''}]`),
      ).toEqual([3, 't0', {}]);
      cs.socket.terminate();
      await first.stopKeepingStore();
      lc = undefined;
      await restart({ dir: first.dir, storeKey: first.storeKey });
      // The CSMS is still away: the station connects with its cached password (LC.080).
      const again = await station('CS01');
      if (!again.ok) throw new Error('station did not reconnect offline');
      expect(
        await call(again.socket, again.frames, `[2,"t1","TransactionEvent",${TX[1] ?? ''}]`),
      ).toEqual([3, 't1', {}]);
      csmsDown = false;
      await waitFor(() => deliveredTransactions('CS01').length === 2, 'the queue to drain', 20_000);
      expect(deliveredTransactions('CS01')).toEqual([TX[0], TX[1]]);
    }, 30_000);
  });

  describe('boot sent for the station answered Rejected or Pending (LC.098, safety spec K1)', () => {
    it.each(['Rejected', 'Pending'])(
      'LC.098 drops the cached credentials for good when the CSMS answers %s, also while the reopen still hashes',
      async (status) => {
        const first = await start();
        const cs = await station('CS01');
        if (!cs.ok) throw new Error('station did not connect');
        await waitForValue(
          () => first.controller.store.getCredential('CS01'),
          'the cached credentials',
        );
        cutWan();
        await waitFor(
          () => lc?.controller.members.session('CS01')?.mode() === 'offline',
          'the pair to answer locally',
        );
        cs.socket.terminate();
        // Offline, with its cached password (LC.080): its boot is answered locally.
        const offline = await station('CS01');
        if (!offline.ok) throw new Error('station did not connect offline');
        offline.socket.on('message', (data) => {
          const frame = JSON.parse((data as Buffer).toString('utf8')) as unknown[];
          if (frame[0] !== 2) return;
          // F06.FR.17: a station answered Accepted rejects the boot trigger; it takes the Reset.
          const answer =
            frame[2] === 'TriggerMessage' ? { status: 'Rejected' } : { status: 'Accepted' };
          offline.socket.send(JSON.stringify([3, frame[1], answer]));
        });
        expect(
          await call(
            offline.socket,
            offline.frames,
            '[2,"b0","BootNotification",{"reason":"PowerUp","chargingStation":{"model":"M","vendorName":"V"}}]',
          ),
        ).toMatchObject([3, 'b0', {}]);
        // The CSMS is back and refuses the boot the controller sends for the station (LC.097).
        memberBoot = status;
        csmsDown = false;
        await waitFor(
          () =>
            stub.connections
              .slice(firstConnection)
              .filter((c) => c.identity === 'CS01')
              .flatMap((c) => c.frames)
              .some((f) => f.includes('"BootNotification"')),
          'the boot sent for the station',
          20_000,
        );
        await waitFor(
          () => offline.frames.some((f) => f.includes('"Reset"')),
          'the Reset (LC.099)',
          20_000,
        );
        // The drop commits with the next store commit.
        const later = first.controller.store;
        await waitForValue(
          async () => ((await later.getCredential('CS01')) === null ? true : null),
          'the dropped credentials',
        );
        expect(await later.getCredential('CS01')).toBeNull();
        offline.socket.terminate();
        cutWan();
        await waitFor(
          () => lc?.controller.members.session('CS01') === undefined,
          'the pair to end',
          20_000,
        );
        // Offline again, without AcceptConnectionWithoutAuthentication: refused (LC.060).
        expect(await station('CS01')).toMatchObject({ ok: false });
        expect(await later.getCredential('CS01')).toBeNull();
      },
      40_000,
    );
  });

  /** The `data` of each HeldMessages DataTransfer the LC sent on its own connection. */
  function heldSnapshots(): unknown[] {
    return stub.connections
      .slice(firstConnection)
      .filter((c) => c.identity === OWN_ID)
      .flatMap((c) => c.frames)
      .map((f) => JSON.parse(f) as unknown[])
      .filter((f) => f[0] === 2 && f[2] === 'DataTransfer')
      .map((f) => f[3] as { messageId?: string; data?: unknown })
      .filter((p) => p.messageId === 'HeldMessages')
      .map((p) => p.data);
  }

  describe('E13 hold of a refused TransactionEvent (LCD-49)', () => {
    it('holds the event, keeps it through a restart, reports it and sends it on a retry', async () => {
      const first = await start();
      await first.controller.deviceModel.set([
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: { name: 'MessageAttempts', instance: 'TransactionEvent' },
          attributeValue: '1',
        },
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: { name: 'MessageTimeout', instance: 'Default' },
          attributeValue: '1',
        },
      ]);
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      await waitForValue(
        () => first.controller.store.getCredential('CS01'),
        'the cached credentials',
      );
      cutWan();
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'offline',
        'the pair to answer locally',
      );
      expect(
        await call(cs.socket, cs.frames, `[2,"t0","TransactionEvent",${TX[0] ?? ''}]`),
      ).toEqual([3, 't0', {}]);
      refuseTransactions = true;
      csmsDown = false;
      // One unanswered delivery holds it (MessageAttempts 1). EVtivity mode: the snapshot on the
      // own connection names the member; Universal mode: the store the admin page lists.
      if (own) {
        await waitFor(
          () =>
            heldSnapshots().some(
              (d) => (d as { held: { stationId: string }[] }).held[0]?.stationId === 'CS01',
            ),
          'the HeldMessages snapshot',
          15_000,
        );
      } else {
        await waitForValue(
          async () =>
            (await first.controller.store.heldSummary()).some((h) => h.stationId === 'CS01')
              ? true
              : null,
          'the held event',
          15_000,
        );
      }
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'online',
        'the drain to finish past the held event',
      );
      // The refused event is a copy, not part of the queue.
      expect(await first.controller.store.queueDepth()).toBe(0);
      expect(await first.controller.store.peekHeld('CS01', 10)).toHaveLength(1);
      cs.socket.terminate();
      await first.stopKeepingStore();
      lc = undefined;
      firstConnection = stub.connections.length;
      const next = await restart({ dir: first.dir, storeKey: first.storeKey }, !own);
      if (own) {
        // After the Accepted own boot the held event is reported again.
        await waitFor(() => heldSnapshots().length > 0, 'the snapshot after the boot');
        expect(heldSnapshots()[0]).toMatchObject({
          schemaVersion: 1,
          held: [{ stationId: 'CS01', count: 1 }],
        });
      }
      // Both modes: the held event survived the restart.
      expect(await next.controller.store.heldSummary()).toMatchObject([
        { stationId: 'CS01', count: 1 },
      ]);
      const again = await station('CS01');
      if (!again.ok) throw new Error('station did not reconnect');
      await stub.waitForConnection('CS01');
      expect(deliveredTransactions('CS01')).toEqual([]);
      refuseTransactions = false;
      // EVtivity mode: the CSMS retries over the own connection; Universal mode: the operator on
      // the admin page.
      if (own) {
        const link = await stub.waitForConnection(OWN_ID);
        link.socket.send(
          '[2,"r1","DataTransfer",{"vendorId":"com.evtivity.lc","messageId":"RetryHeldMessages","data":{"schemaVersion":1}}]',
        );
        await waitFor(() => link.frames.some((f) => f.startsWith('[3,"r1"')), 'the retry reply');
        expect(JSON.parse(link.frames.find((f) => f.startsWith('[3,"r1"')) ?? '[]')).toEqual([
          3,
          'r1',
          { status: 'Accepted', data: { released: 1 } },
        ]);
      } else {
        const client = new AdminClient(next.controller.adminPort ?? 0, pki.caCert);
        const code = readFileSync(join(next.dir, 'admin-first-run-code'), 'utf8').trim();
        expect(
          (await client.send('POST', '/setup', { code, password: ADMIN_PASSWORD })).status,
        ).toBe(303);
        expect(
          (await client.send('POST', '/sign-in', { user: 'admin', password: ADMIN_PASSWORD }))
            .status,
        ).toBe(303);
        expect((await client.send('GET', '/held')).body).toContain('CS01');
        const csrf = await client.csrf('/held');
        const exported = await client.send('POST', '/held/export', { csrf });
        const file = JSON.parse(exported.body) as {
          stations: { stationId: string; messages: { payload: string }[] }[];
        };
        expect(file.stations.map((s) => [s.stationId, s.messages.map((m) => m.payload)])).toEqual([
          ['CS01', [TX[0]]],
        ]);
        const retried = await client.send('POST', '/held/retry', { csrf, stationId: '' });
        expect(retried.status).toBe(200);
        expect(retried.body).toContain('1 messages released for delivery');
      }
      await waitFor(() => deliveredTransactions('CS01').length === 1, 'the released event');
      expect(deliveredTransactions('CS01')).toEqual([TX[0]]);
      if (own) {
        await waitFor(
          () =>
            JSON.stringify(heldSnapshots().at(-1)) === '{"schemaVersion":1,"held":[],"queued":[]}',
          'the empty snapshot',
        );
      }
      const controller = next.controller;
      await waitForValue(
        async () => ((await controller.store.queueDepth()) === 0 ? true : null),
        'the delivered event to leave the queue',
      );
    }, 40_000);
  });

  /** The delivered payloads with repeats of the same record next to each other merged. */
  function deliveredOnce(identity: string): string[] {
    return deliveredTransactions(identity).filter((t, i, all) => i === 0 || all[i - 1] !== t);
  }

  describe('failure matrix of the drain (plan 10.3, L16)', () => {
    /** Short timeouts and retry intervals, so a lost reply is retried within the test. */
    async function fastRetries(controller: TestController): Promise<void> {
      await controller.controller.deviceModel.set([
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: { name: 'MessageTimeout', instance: 'Default' },
          attributeValue: '1',
        },
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: { name: 'MessageAttemptInterval', instance: 'TransactionEvent' },
          attributeValue: '1',
        },
      ]);
    }

    /** Station CS01 online with cached credentials, then the WAN cut and the pair local. */
    async function offlineStation(): Promise<{ socket: WebSocket; frames: string[] }> {
      const cs = await station('CS01');
      if (!cs.ok) throw new Error('station did not connect');
      await waitForValue(
        () => lc?.controller.store.getCredential('CS01') ?? Promise.resolve(null),
        'the cached credentials',
      );
      cutWan();
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'offline',
        'the pair to answer locally',
      );
      return cs;
    }

    async function queue(cs: { socket: WebSocket; frames: string[] }, from: number, to: number) {
      for (let i = from; i < to; i++) {
        expect(
          await call(cs.socket, cs.frames, `[2,"q${String(i)}","TransactionEvent",${TX[i] ?? ''}]`),
        ).toEqual([3, `q${String(i)}`, {}]);
      }
    }

    async function drained(): Promise<void> {
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'online',
        'the pair to relay again',
        20_000,
      );
      const controller = lc?.controller;
      await waitForValue(
        async () => ((await controller?.store.queueDepth()) === 0 ? true : null),
        'an empty queue',
      );
    }

    it('a lost CSMS reply during the drain: the record goes again and the order holds', async () => {
      await fastRetries(await start());
      const cs = await offlineStation();
      await queue(cs, 0, 3);
      txReplies = ['drop'];
      csmsDown = false;
      await drained();
      expect(deliveredTransactions('CS01')[0]).toBe(TX[0]);
      expect(deliveredTransactions('CS01')[1]).toBe(TX[0]);
      expect(deliveredOnce('CS01')).toEqual(TX);
    }, 30_000);

    it('a duplicate CSMS reply: each record goes once, and no reply reaches the station', async () => {
      await start();
      const cs = await offlineStation();
      await queue(cs, 0, 3);
      const before = cs.frames.length;
      txReplies = ['twice', 'twice', 'twice'];
      csmsDown = false;
      await drained();
      expect(deliveredTransactions('CS01')).toEqual(TX);
      // LC.123: the replies (lc- ids) stay at the LC; the station sees none of them.
      const replies = cs.frames
        .slice(before)
        .map((f) => JSON.parse(f) as unknown[])
        .filter((f) => f[0] === 3 && isLcMessageId(String(f[1])));
      expect(replies).toEqual([]);
    }, 30_000);

    it('a flapping link: the WAN goes again during the drain and nothing is lost or reordered', async () => {
      await fastRetries(await start());
      const cs = await offlineStation();
      await queue(cs, 0, 2);
      txSilent = true; // The first delivery hangs, then the link drops again.
      csmsDown = false;
      await waitFor(() => deliveredTransactions('CS01').length >= 1, 'the first delivery');
      cutWan();
      await waitFor(
        () => lc?.controller.members.session('CS01')?.mode() === 'offline',
        'the pair local again',
      );
      await queue(cs, 2, 3);
      txSilent = false;
      csmsDown = false;
      await drained();
      expect(deliveredOnce('CS01')).toEqual(TX);
    }, 40_000);

    it('a controller restart during the drain: the queue survives and goes once, in order', async () => {
      const first = await start();
      const cs = await offlineStation();
      await queue(cs, 0, 3);
      txSilent = true; // The drain waits on the first delivery when the controller stops.
      csmsDown = false;
      await waitFor(() => deliveredTransactions('CS01').length >= 1, 'the first delivery');
      cs.socket.terminate();
      await first.stopKeepingStore();
      lc = undefined;
      txSilent = false;
      await restart({ dir: first.dir, storeKey: first.storeKey });
      const again = await station('CS01');
      if (!again.ok) throw new Error('station did not reconnect');
      await drained();
      expect(deliveredOnce('CS01')).toEqual(TX);
    }, 40_000);
  });

  describe('WAN cut with a 1.6 member (plan 7.8)', () => {
    it('closes the 1.6 station, refuses it with 503 while the CSMS is away, also past OfflineThreshold, until the CSMS is back, then relays it again and asks for its status', async () => {
      const running = await start();
      // Past it no member socket shows the CSMS any more.
      await running.controller.deviceModel.set([
        {
          component: { name: 'OCPPCommCtrlr' },
          variable: { name: 'OfflineThreshold' },
          attributeValue: '0',
        },
      ]);
      const cs = await station('CS16', ['ocpp1.6']);
      if (!cs.ok) throw new Error('station did not connect');
      const closed = new Promise<number>((resolve) => cs.socket.once('close', resolve));
      cutWan();
      expect(await closed).toBe(1001);
      expect(await station('CS16', ['ocpp1.6'])).toMatchObject({ ok: false, status: 503 });
      csmsDown = false;
      // EVtivity mode admits members once the own connection is back; Universal mode tries the
      // member's own CSMS socket on the next attempt.
      if (own) {
        await waitFor(() => stub.connection(OWN_ID) !== undefined, 'the own connection', 20_000);
      }
      const back = await station('CS16', ['ocpp1.6']);
      if (!back.ok) throw new Error('station did not reconnect');
      await waitFor(() => back.frames.length === 1, 'the status trigger');
      expect(JSON.parse(back.frames[0] ?? '[]')).toMatchObject([
        2,
        expect.any(String),
        'TriggerMessage',
        { requestedMessage: 'StatusNotification' },
      ]);
    }, 30_000);
  });
});
