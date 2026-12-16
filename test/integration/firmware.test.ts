// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Firmware, updates and resets (plan Phase 6, safety spec 10.7): a whole controller in-process
// between a TLS CSMS stub and TLS test stations. The controller publishes a file a member then
// downloads over the controller's TLS port (U5); relays a member's UpdateFirmware unchanged (U4);
// waits with its own install and an OnIdle reset while a member charges (U2); and forwards the
// host updater's steps through a restart, Installed and a rollback (U3). The host updater is
// played by the test through the spool files.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { get as httpsGet } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { WebSocket } from 'ws';
import { CsmsStub, acceptingCsms, waitFor } from '../../src/testing/csms-stub.js';
import { startTestController, type TestController } from '../../src/testing/controller.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { connectStation } from '../../src/testing/station.js';

const PASSWORD = 'station-password-1';
const FILE = Buffer.from('member firmware 2.0\n'.repeat(5000));
const MD5 = createHash('md5').update(FILE).digest('hex');
const IMAGE = `ghcr.io/evtivity/evtivity-local-controller@sha256:${'c'.repeat(64)}`;
let pki: TestPki;
let stub: CsmsStub;
let origin: Server;
let originPort: number;
let lc: TestController | undefined;
let firstConnection = 0;
let signingCertificate: string;

beforeAll(async () => {
  pki = createTestPki();
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-nodes',
      '-keyout',
      join(pki.dir, 'signer.key'),
      '-out',
      join(pki.dir, 'signer.pem'),
      '-days',
      '1',
      '-subj',
      '/O=sigstore.dev',
      '-addext',
      'subjectAltName=URI:https://github.com/EVtivity/evtivity-local-controller/.github/workflows/release.yml@refs/tags/v0.2.0',
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  signingCertificate = readFileSync(join(pki.dir, 'signer.pem'), 'utf8');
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
      if (identity === 'LC01') return action === 'DataTransfer' ? { status: 'Accepted' } : {};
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

function ownFrames(from = firstConnection): unknown[][] {
  return stub.connections
    .slice(from)
    .filter((c) => c.identity === 'LC01')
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
  const own = stub.connections.slice(firstConnection).findLast((c) => c.identity === 'LC01');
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
  it('U5 publishes a file a member downloads over the controller TLS port, and U4 relays the member UpdateFirmware unchanged', async () => {
    lc = await startTestController({ pki, csmsUrl: stub.url, members: ['CS01'] });
    await stub.waitForConnection('LC01');
    expect(
      await csmsCall('PublishFirmware', {
        location: `http://127.0.0.1:${String(originPort)}/fw/station-2.0.bin`,
        checksum: MD5,
        requestId: 21,
      }),
    ).toEqual({ status: 'Accepted' });
    await waitFor(
      () => ownCalls('PublishFirmwareStatusNotification').some((p) => p['status'] === 'Published'),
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
    const status = '[2,"s-9","FirmwareStatusNotification",{"status":"Downloading","requestId":5}]';
    cs01.socket.send(status);
    await waitFor(() => memberSide.frames.includes(status), 'the relayed status', 10_000);
    cs01.socket.close();

    expect(await csmsCall('UnpublishFirmware', { checksum: MD5 })).toEqual({
      status: 'Unpublished',
    });
    expect((await download(location)).status).toBe(404);
  });

  it('U2 and U3 waits to install while a member charges, then forwards Installed from the new image and a rollback', async () => {
    const before = stub.connections.length;
    const updates = join(pki.dir, `updates-${String(Date.now())}`);
    mkdirSync(updates);
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      members: ['CS01'],
      updatesDir: updates,
    });
    await stub.waitForConnection('LC01');
    const cs01 = await member('CS01');
    send(cs01.socket, 'TransactionEvent', tx('Started', 'tx-1'));
    send(cs01.socket, 'StatusNotification', {
      timestamp: new Date().toISOString(),
      connectorStatus: 'Occupied',
      evseId: 1,
      connectorId: 1,
    });
    // U1: a foreign request is refused before the spool.
    expect(
      (
        await csmsCall('UpdateFirmware', {
          requestId: 30,
          firmware: {
            location: IMAGE,
            retrieveDateTime: new Date().toISOString(),
            signature: 'c2ln',
          },
        })
      )['status'],
    ).toBe('InvalidCertificate');
    expect(existsSync(join(updates, 'request.json'))).toBe(false);

    expect(
      await csmsCall('UpdateFirmware', {
        requestId: 31,
        firmware: {
          location: IMAGE,
          retrieveDateTime: new Date().toISOString(),
          signingCertificate,
          signature: 'c2ln',
        },
      }),
    ).toEqual({ status: 'Accepted' });
    await waitFor(() => existsSync(join(updates, 'request.json')), 'the update request', 10_000);
    const line = (status: string, reasonCode?: string): void => {
      appendFileSync(
        join(updates, 'status.jsonl'),
        `${JSON.stringify({ requestId: 31, status, ...(reasonCode === undefined ? {} : { reasonCode }) })}\n`,
      );
    };
    line('Downloading');
    line('Downloaded');
    line('SignatureVerified');
    const firmwareStatuses = (): unknown[] =>
      ownCalls('FirmwareStatusNotification', before).map((p) => p['status']);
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
    line('Installing');
    line('InstallRebooting');
    cs01.socket.close();

    // The updater swaps the image: a new process on the same store and spool.
    await lc.stopKeepingStore();
    line('Installed');
    const reused = { dir: lc.dir, storeKey: lc.storeKey };
    lc = await startTestController({
      pki,
      csmsUrl: stub.url,
      members: ['CS01'],
      updatesDir: updates,
      reuse: reused,
    });
    await waitFor(() => firmwareStatuses().includes('Installed'), 'Installed', 15_000);
    expect(firmwareStatuses()).toEqual([
      'Downloading',
      'Downloaded',
      'SignatureVerified',
      'InstallScheduled',
      'Installing',
      'InstallRebooting',
      'Installed',
    ]);
    await waitFor(
      () =>
        ownCalls('SecurityEventNotification', before).some((p) => p['type'] === 'FirmwareUpdated'),
      'FirmwareUpdated',
      10_000,
    );

    // A second update rolls back: the old image reports InstallVerificationFailed.
    expect(
      await csmsCall('UpdateFirmware', {
        requestId: 32,
        firmware: {
          location: IMAGE,
          retrieveDateTime: new Date().toISOString(),
          signingCertificate,
          signature: 'c2ln',
        },
      }),
    ).toEqual({ status: 'Accepted' });
    await waitFor(
      () => readFileSync(join(updates, 'request.json'), 'utf8').includes('"requestId":32'),
      'the second request',
      10_000,
    );
    appendFileSync(
      join(updates, 'status.jsonl'),
      `${JSON.stringify({ requestId: 32, status: 'InstallVerificationFailed', reasonCode: 'RolledBack' })}\n`,
    );
    await waitFor(
      () =>
        ownCalls('FirmwareStatusNotification', before).some(
          (p) => p['requestId'] === 32 && p['status'] === 'InstallVerificationFailed',
        ),
      'the rollback status',
      15_000,
    );
  });

  it('U2 a Reset OnIdle while a member charges is Scheduled and restarts after the session ends', async () => {
    lc = await startTestController({ pki, csmsUrl: stub.url, members: ['CS01'] });
    await stub.waitForConnection('LC01');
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
  });
});
