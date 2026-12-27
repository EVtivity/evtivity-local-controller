// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Firmware, updates and resets (plan Phase 6, safety spec 10.7): a whole controller in-process
// between a TLS CSMS stub and TLS test stations. The controller publishes a file a member then
// downloads over the controller's TLS port (U5); relays a member's UpdateFirmware unchanged (U4);
// waits with its own install and an OnIdle reset while a member charges (U2); and forwards the
// host updater's steps through a restart, Installed and a rollback (U3). The host updater is
// played by the test through the spool files. Every test runs in both modes (owner requirement):
// Universal mode requests its own update on the admin page and logs the statuses no CSMS hears;
// the calls to the controller itself (PublishFirmware, Reset) exist only on the own connection.

import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { get as httpsGet } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { AdminClient } from '../../src/testing/admin-client.js';
import { type CsmsStub, waitFor, waitForValue } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { MODES, OWN_ID } from '../../src/testing/modes.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const PASSWORD = 'station-password-1';
const FILE = Buffer.from('member firmware 2.0\n'.repeat(5000));
const MD5 = createHash('md5').update(FILE).digest('hex');
const IMAGE = `ghcr.io/evtivity/evtivity-local-controller@sha256:${'c'.repeat(64)}`;
const ADMIN_PASSWORD = 'a-long-admin-password-1';

describe.each(MODES)('$name mode', (mode) => {
  let pki: TestPki;
  let stub: CsmsStub;
  let origin: Server;
  let originPort: number;
  let lc: TestController | undefined;
  let firstConnection = 0;
  /** EVtivity mode only: the own connection. */
  const own = mode.sources.ownConnection;

  beforeAll(async () => {
    pki = createTestPki();
    stub = mode.csms({
      pki,
      stations: { CS01: PASSWORD },
      answer: (identity, action) => {
        if (identity === OWN_ID) {
          if (action === 'BootNotification' || action === 'Heartbeat') return undefined;
          return action === 'DataTransfer' ? { status: 'Accepted' } : {};
        }
        if (action === 'BootNotification') {
          return { status: 'Accepted', interval: 300, currentTime: new Date().toISOString() };
        }
        return {};
      },
    });
    await stub.start();
    origin = createServer((_req, res) => {
      res.writeHead(200, { 'content-length': String(FILE.length) }).end(FILE);
    });
    await new Promise<void>((resolve) => origin.listen(0, '127.0.0.1', resolve));
    originPort = (origin.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await stub.stop();
    await new Promise((resolve) => origin.close(resolve));
    rmSync(pki.dir, { recursive: true, force: true });
  });

  afterEach(async () => {
    firstConnection = stub.connections.length;
    await lc?.stop();
    lc = undefined;
  });

  /** Universal mode: an admin page session (set up on the first start, signed in on each). */
  async function admin(controller: TestController): Promise<AdminClient> {
    const client = new AdminClient(controller.controller.adminPort ?? 0, pki.caCert);
    const codeFile = join(controller.dir, 'admin-first-run-code');
    if (existsSync(codeFile)) {
      const code = readFileSync(codeFile, 'utf8').trim();
      expect((await client.send('POST', '/setup', { code, password: ADMIN_PASSWORD })).status).toBe(
        303,
      );
    }
    const signIn = await client.send('POST', '/sign-in', {
      user: 'admin',
      password: ADMIN_PASSWORD,
    });
    expect(signIn.status).toBe(303);
    return client;
  }

  /**
   * Requests the controller's own update: EVtivity mode with the CSMS UpdateFirmware on the own
   * connection, Universal mode on the admin page. Resolves the status as the admin page shows it.
   */
  async function requestUpdate(
    client: AdminClient | null,
    requestId: number,
    location: string,
    force = false,
  ): Promise<string> {
    if (client === null) {
      const reply = await csmsCall('UpdateFirmware', {
        requestId,
        firmware: { location, retrieveDateTime: new Date().toISOString() },
        // The controller's own forced install (installWhileCharging, plan 5.5).
        ...(force
          ? { customData: { vendorId: 'com.evtivity.lc', installWhileCharging: true } }
          : {}),
      });
      const reason = (reply['statusInfo'] as { reasonCode?: string } | undefined)?.reasonCode;
      return `${String(reply['status'])}${reason === undefined ? '' : ` (${reason})`}`;
    }
    const csrf = await client.csrf('/updates');
    const reply = await client.send('POST', '/updates', {
      csrf,
      location,
      password: ADMIN_PASSWORD,
      ...(force ? { force: '1' } : {}),
    });
    return /Update request: ([^<]*)\./.exec(reply.body)?.[1] ?? reply.body;
  }

  /** The controller firmware statuses Universal mode logged (no CSMS hears them). */
  function loggedStatuses(controller: TestController | undefined): unknown[] {
    return (controller?.logLines() ?? [])
      .filter((l) => l['msg'] === 'controller firmware status')
      .map((l) => l['status']);
  }

  function ownFrames(from = firstConnection): unknown[][] {
    return stub.connections
      .slice(from)
      .filter((c) => c.identity === OWN_ID)
      .flatMap((c) => c.frames)
      .map((f) => JSON.parse(f) as unknown[]);
  }

  /** Calls the controller sent on its own connection with `action`, their payloads. */
  function ownCalls(action: string, from = firstConnection): Record<string, unknown>[] {
    return ownFrames(from)
      .filter((m) => m[0] === 2 && m[2] === action)
      .map((m) => m[3] as Record<string, unknown>);
  }

  async function csmsCall(action: string, payload: unknown): Promise<Record<string, unknown>> {
    const own = stub.connections.slice(firstConnection).findLast((c) => c.identity === OWN_ID);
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

  async function member(id: string): Promise<{ socket: WebSocket; frames: string[] }> {
    if (lc === undefined) throw new Error('no controller');
    const station = await connectStation({
      port: lc.controller.stationPort,
      id,
      ca: pki.caCert,
      password: PASSWORD,
    });
    if (!station.ok) throw new Error(`member ${id} refused: ${String(station.status)}`);
    return { socket: station.socket, frames: station.frames };
  }

  function send(socket: WebSocket, action: string, payload: Record<string, unknown>): void {
    socket.send(JSON.stringify([2, `s-${String(Math.random()).slice(2, 10)}`, action, payload]));
  }

  function tx(eventType: 'Started' | 'Ended', id: string): Record<string, unknown> {
    return {
      eventType,
      timestamp: new Date().toISOString(),
      triggerReason: eventType === 'Started' ? 'CablePluggedIn' : 'EVDeparted',
      seqNo: eventType === 'Started' ? 0 : 1,
      transactionInfo: { transactionId: id },
      evse: { id: 1, connectorId: 1 },
    };
  }

  function download(location: string): Promise<{ status: number; body: Buffer }> {
    const url = new URL(location);
    return new Promise((resolve, reject) => {
      httpsGet({ host: 'localhost', port: url.port, path: url.pathname, ca: pki.caCert }, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
        });
      }).on('error', reject);
    });
  }

  describe('firmware through a controller (plan 13, safety spec 10.7)', () => {
    it('U4 relays a member UpdateFirmware and its statuses unchanged', async () => {
      lc = await mode.start(stub, { pki, members: ['CS01'] });
      const cs01 = await member('CS01');
      const memberSide = await stub.waitForConnection('CS01');
      // Byte for byte, spaces included (LC03.FR.020).
      const frame = `[2,"u-1","UpdateFirmware",{"requestId":5, "retries": 2,"firmware":{"location":"http://127.0.0.1:${String(originPort)}/fw/station-2.0.bin","retrieveDateTime":"2026-12-15T10:00:00Z"}}]`;
      memberSide.socket.send(frame);
      await waitFor(() => cs01.frames.includes(frame), 'the relayed UpdateFirmware', 10_000);
      const status =
        '[2,"s-9","FirmwareStatusNotification",{"status":"Downloading","requestId":5}]';
      cs01.socket.send(status);
      await waitFor(() => memberSide.frames.includes(status), 'the relayed status', 10_000);
      cs01.socket.close();
    });

    // EVtivity mode only: PublishFirmware is a CSMS call to the controller itself, which only the
    // own connection carries; Universal mode publishes nothing.
    it.runIf(own)(
      'U5 publishes a file a member downloads over the controller TLS port, and U4 relays the member UpdateFirmware unchanged',
      async () => {
        lc = await mode.start(stub, { pki, members: ['CS01'] });
        expect(
          await csmsCall('PublishFirmware', {
            location: `http://127.0.0.1:${String(originPort)}/fw/station-2.0.bin`,
            checksum: MD5,
            requestId: 21,
          }),
        ).toEqual({ status: 'Accepted' });
        await waitFor(
          () =>
            ownCalls('PublishFirmwareStatusNotification').some((p) => p['status'] === 'Published'),
          'Published',
          10_000,
        );
        const statuses = ownCalls('PublishFirmwareStatusNotification');
        expect(statuses.map((p) => p['status'])).toEqual([
          'Downloading',
          'Downloaded',
          'ChecksumVerified',
          'Published',
        ]);
        const location = (statuses.at(-1)?.['location'] as string[])[0] ?? '';
        expect(location).toMatch(
          new RegExp(
            `^https://[^/]+:${String(lc.controller.stationPort)}/firmware/${MD5}/station-2\\.0\\.bin$`,
          ),
        );
        const got = await download(location);
        expect(got.status).toBe(200);
        expect(got.body.equals(FILE)).toBe(true);

        // U4: the CSMS's UpdateFirmware for the member, pointing at the published file, unchanged.
        const cs01 = await member('CS01');
        const memberSide = await stub.waitForConnection('CS01');
        const frame = `[2,"u-1","UpdateFirmware",{"requestId":5,"firmware":{"location":"${location}","retrieveDateTime":"2026-12-15T10:00:00Z"}}]`;
        memberSide.socket.send(frame);
        await waitFor(() => cs01.frames.includes(frame), 'the relayed UpdateFirmware', 10_000);
        const status =
          '[2,"s-9","FirmwareStatusNotification",{"status":"Downloading","requestId":5}]';
        cs01.socket.send(status);
        await waitFor(() => memberSide.frames.includes(status), 'the relayed status', 10_000);
        cs01.socket.close();

        expect(await csmsCall('UnpublishFirmware', { checksum: MD5 })).toEqual({
          status: 'Unpublished',
        });
        expect((await download(location)).status).toBe(404);
      },
    );

    it('U2 and U3 waits to install while a member charges, then reports Installed from the new image and a rollback', async () => {
      const before = stub.connections.length;
      const updates = join(pki.dir, `updates-${mode.name}-${String(Date.now())}`);
      mkdirSync(updates);
      lc = await mode.start(stub, { pki, members: ['CS01'], updatesDir: updates, admin: !own });
      let client = own ? null : await admin(lc);
      /** Statuses of earlier processes (Universal mode logs them per process). */
      let earlier: unknown[] = [];
      const firmwareStatuses = (): unknown[] =>
        own
          ? ownCalls('FirmwareStatusNotification', before).map((p) => p['status'])
          : [...earlier, ...loggedStatuses(lc)];
      const requested = (): number =>
        (JSON.parse(readFileSync(join(updates, 'request.json'), 'utf8')) as { requestId: number })
          .requestId;
      const cs01 = await member('CS01');
      send(cs01.socket, 'TransactionEvent', tx('Started', 'tx-1'));
      send(cs01.socket, 'StatusNotification', {
        timestamp: new Date().toISOString(),
        connectorStatus: 'Occupied',
        evseId: 1,
        connectorId: 1,
      });
      // U1: a location outside the pinned repository is refused before the spool.
      expect(
        await requestUpdate(client, 30, IMAGE.replace('ghcr.io/evtivity/', 'ghcr.io/evil/')),
      ).toBe('Rejected (Location)');
      expect(existsSync(join(updates, 'request.json'))).toBe(false);

      expect(await requestUpdate(client, 31, IMAGE)).toBe('Accepted');
      await waitFor(() => existsSync(join(updates, 'request.json')), 'the update request', 10_000);
      const first = requested();
      const line = (requestId: number, status: string, reasonCode?: string): void => {
        appendFileSync(
          join(updates, 'status.jsonl'),
          `${JSON.stringify({ requestId, status, ...(reasonCode === undefined ? {} : { reasonCode }) })}\n`,
        );
      };
      // One status per step: Downloading alone never allows an install (U1, the digest check).
      line(first, 'Downloading');
      await waitFor(() => firmwareStatuses().includes('Downloading'), 'Downloading', 15_000);
      line(first, 'Downloaded');
      await waitFor(
        () => firmwareStatuses().includes('InstallScheduled'),
        'InstallScheduled',
        15_000,
      );
      expect(existsSync(join(updates, 'install.json'))).toBe(false);

      // The session ends and the connector is free: the install is allowed.
      send(cs01.socket, 'TransactionEvent', tx('Ended', 'tx-1'));
      send(cs01.socket, 'StatusNotification', {
        timestamp: new Date().toISOString(),
        connectorStatus: 'Available',
        evseId: 1,
        connectorId: 1,
      });
      await waitFor(
        () => existsSync(join(updates, 'install.json')),
        'the install permission',
        15_000,
      );
      line(first, 'Installing');
      line(first, 'InstallRebooting');
      cs01.socket.close();

      // The updater swaps the image: a new process on the same store and spool.
      if (!own) earlier = firmwareStatuses();
      await lc.stopKeepingStore();
      line(first, 'Installed');
      const reused = { dir: lc.dir, storeKey: lc.storeKey };
      lc = await mode.start(stub, {
        pki,
        members: ['CS01'],
        updatesDir: updates,
        reuse: reused,
        admin: !own,
      });
      client = own ? null : await admin(lc);
      await waitFor(() => firmwareStatuses().includes('Installed'), 'Installed', 15_000);
      expect(firmwareStatuses()).toEqual([
        'Downloading',
        'Downloaded',
        'InstallScheduled',
        'Installing',
        'InstallRebooting',
        'Installed',
      ]);
      // EVtivity mode reports FirmwareUpdated to the CSMS; Universal mode has no CSMS to tell.
      if (own) {
        await waitFor(
          () =>
            ownCalls('SecurityEventNotification', before).some(
              (p) => p['type'] === 'FirmwareUpdated',
            ),
          'FirmwareUpdated',
          10_000,
        );
      }

      // A second update rolls back: the old image reports InstallVerificationFailed.
      expect(await requestUpdate(client, 32, IMAGE)).toBe('Accepted');
      await waitFor(() => requested() !== first, 'the second request', 10_000);
      line(requested(), 'InstallVerificationFailed', 'RolledBack');
      await waitFor(
        () => firmwareStatuses().at(-1) === 'InstallVerificationFailed',
        'the rollback status',
        15_000,
      );
    });

    /** A controller with the update spool, its admin session (Universal mode) and CS01. */
    async function updating(seed: Record<string, string> = {}) {
      const updates = join(pki.dir, `updates-${mode.name}-${String(Date.now())}`);
      mkdirSync(updates);
      const before = stub.connections.length;
      lc = await mode.start(stub, {
        pki,
        members: ['CS01'],
        updatesDir: updates,
        admin: !own,
        seed,
      });
      const client = own ? null : await admin(lc);
      const statuses = (): unknown[] =>
        own
          ? ownCalls('FirmwareStatusNotification', before).map((p) => p['status'])
          : loggedStatuses(lc);
      const requested = (): number =>
        (JSON.parse(readFileSync(join(updates, 'request.json'), 'utf8')) as { requestId: number })
          .requestId;
      const line = (status: string): void => {
        appendFileSync(
          join(updates, 'status.jsonl'),
          `${JSON.stringify({ requestId: requested(), status })}\n`,
        );
      };
      const installAllowed = (): boolean => existsSync(join(updates, 'install.json'));
      return { updates, client, statuses, line, installAllowed };
    }

    /** Requests an update and lets the updater report it downloaded and verified. */
    async function downloaded(
      u: Awaited<ReturnType<typeof updating>>,
      force = false,
    ): Promise<void> {
      expect(await requestUpdate(u.client, 41, IMAGE, force)).toBe('Accepted');
      await waitFor(() => existsSync(join(u.updates, 'request.json')), 'the request', 10_000);
      u.line('Downloading');
      u.line('Downloaded');
    }

    it('refuses an update while the update folder cannot be used, and says why', async () => {
      lc = await mode.start(stub, {
        pki,
        updatesDir: join(pki.dir, 'no-such-folder'),
        admin: !own,
      });
      const client = own ? null : await admin(lc);
      expect(await requestUpdate(client, 41, IMAGE)).toBe('Rejected (UpdateFolder)');
      expect(
        lc
          .logLines()
          .filter((l) => String(l['msg']).startsWith('firmware update refused: the update folder')),
      ).toHaveLength(1);
      if (client === null) return;
      const page = await client.send('POST', '/updates', {
        csrf: await client.csrf('/updates'),
        location: IMAGE,
        password: ADMIN_PASSWORD,
      });
      expect(page.status).toBe(400);
      expect(page.body).toMatch(
        /the update folder [^<]*no-such-folder cannot be used: it does not exist/,
      );
    });

    it('U2: a forced install goes ahead while a member charges', async () => {
      const u = await updating();
      const cs01 = await member('CS01');
      send(cs01.socket, 'TransactionEvent', tx('Started', 'tx-f'));
      send(cs01.socket, 'StatusNotification', {
        timestamp: new Date().toISOString(),
        connectorStatus: 'Occupied',
        evseId: 1,
        connectorId: 1,
      });
      await waitFor(
        () => stub.connection('CS01')?.frames.some((f) => f.includes('tx-f')) ?? false,
        'the relayed start',
      );
      await downloaded(u, true);
      await waitFor(u.installAllowed, 'the forced install permission', 15_000);
      expect(u.statuses()).not.toContain('InstallScheduled');
      cs01.socket.close();
    });

    it('U2: a session counts as charging even when its connector status reads Available', async () => {
      const u = await updating();
      const cs01 = await member('CS01');
      send(cs01.socket, 'TransactionEvent', tx('Started', 'tx-a'));
      send(cs01.socket, 'StatusNotification', {
        timestamp: new Date().toISOString(),
        connectorStatus: 'Available',
        evseId: 1,
        connectorId: 1,
      });
      await waitFor(
        () => stub.connection('CS01')?.frames.some((f) => f.includes('"Available"')) ?? false,
        'the relayed status',
      );
      await downloaded(u);
      await waitFor(() => u.statuses().includes('InstallScheduled'), 'InstallScheduled', 15_000);
      expect(u.installAllowed()).toBe(false);
      cs01.socket.close();
    });

    it('U2: a member away whose stored status is in use counts as charging', async () => {
      const u = await updating();
      const cs01 = await member('CS01');
      send(cs01.socket, 'StatusNotification', {
        timestamp: new Date().toISOString(),
        connectorStatus: 'Occupied',
        evseId: 1,
        connectorId: 1,
      });
      await waitForValue(
        async () => ((await lc?.controller.store.listStatus('CS01'))?.length === 1 ? true : null),
        'the stored status',
      );
      cs01.socket.close();
      await waitFor(() => lc?.controller.members.session('CS01') === undefined, 'CS01 away');
      await downloaded(u);
      await waitFor(() => u.statuses().includes('InstallScheduled'), 'InstallScheduled', 15_000);
      expect(u.installAllowed()).toBe(false);
    });

    it('U2: a member away whose stored status cannot be read counts as charging (fail closed)', async () => {
      const u = await updating();
      await lc?.controller.store.putStatus({
        stationId: 'CS01',
        evseId: 1,
        connectorId: 1,
        action: 'StatusNotification',
        payload: '{not json',
        sent: true,
      });
      await downloaded(u);
      await waitFor(() => u.statuses().includes('InstallScheduled'), 'InstallScheduled', 15_000);
      expect(u.installAllowed()).toBe(false);
    });

    // Universal mode only: its restart OnIdle comes from the admin page (a mode switch), which
    // needs a mode the bootstrap does not fix; EVtivity mode's comes from the CSMS Reset below.
    it.runIf(!own)(
      'U2: a restart OnIdle from the admin page waits while a member charges',
      async () => {
        lc = await startTestController({
          pki,
          csmsUrl: stub.url,
          mode: null,
          admin: true,
          members: ['CS01'],
          seed: { 'lc:mode': 'universal' },
        });
        const client = await admin(lc);
        const cs01 = await member('CS01');
        send(cs01.socket, 'TransactionEvent', tx('Started', 'tx-r'));
        await waitFor(
          () => stub.connection('CS01')?.frames.some((f) => f.includes('tx-r')) ?? false,
          'the relayed start',
        );
        const csrf = await client.csrf('/mode');
        await client.send('POST', '/mode', { csrf, mode: 'evtivity', password: ADMIN_PASSWORD });
        await waitFor(
          () =>
            lc?.logLines().some((l) => l['msg'] === 'reset OnIdle scheduled; members charge') ===
            true,
          'the scheduled restart',
        );
        expect(lc.stops).toEqual([]);
        send(cs01.socket, 'TransactionEvent', tx('Ended', 'tx-r'));
        send(cs01.socket, 'StatusNotification', {
          timestamp: new Date().toISOString(),
          connectorStatus: 'Available',
          evseId: 1,
          connectorId: 1,
        });
        await waitFor(() => lc?.stops.includes('reset OnIdle') === true, 'the restart', 15_000);
        cs01.socket.close();
      },
    );

    // EVtivity mode only: Reset is a CSMS call to the controller itself. Universal mode restarts
    // OnIdle through the admin page mode switch, tested in mode-switch.test.ts ("restarts only
    // once no member charges, unless forced").
    it.runIf(own)(
      'U2 a Reset OnIdle while a member charges is Scheduled and restarts after the session ends',
      async () => {
        lc = await mode.start(stub, { pki, members: ['CS01'] });
        const cs01 = await member('CS01');
        send(cs01.socket, 'TransactionEvent', tx('Started', 'tx-9'));
        await waitFor(
          () => stub.connection('CS01')?.frames.some((f) => f.includes('tx-9')) ?? false,
          'the relayed transaction',
          10_000,
        );
        expect(await csmsCall('Reset', { type: 'OnIdle' })).toEqual({ status: 'Scheduled' });
        expect(lc.stops).toEqual([]);
        send(cs01.socket, 'TransactionEvent', tx('Ended', 'tx-9'));
        // L10: a connected member counts as idle only once its status says so.
        send(cs01.socket, 'StatusNotification', {
          timestamp: new Date().toISOString(),
          connectorStatus: 'Available',
          evseId: 1,
          connectorId: 1,
        });
        await waitFor(() => lc?.stops.includes('reset OnIdle') === true, 'the reset', 15_000);
        cs01.socket.close();
      },
    );
  });
});
