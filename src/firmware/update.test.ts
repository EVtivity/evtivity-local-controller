// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { UpdateFirmwareRequest } from '@evtivity/ocpp-protocol';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import type { SpoolRequest, SpoolStatus, UpdateSpool } from './spool.js';
import { parseStatusLines } from './spool.js';
import {
  DEFAULT_IMAGE_REPOSITORY,
  FirmwareUpdate,
  INSTALL_DEADLINE_MS,
  UPDATE_TICK_MS,
  signerProblem,
} from './update.js';

const SIGNER =
  'https://github.com/EVtivity/evtivity-local-controller/.github/workflows/release.yml@refs/tags/v0.2.0';
const DIGEST = 'a'.repeat(64);
const LOCATION = `${DEFAULT_IMAGE_REPOSITORY}@sha256:${DIGEST}`;

let dir: string;
let signerCert: string;
let foreignCert: string;
let oldWorkflowCert: string;

function makeCert(name: string, uri: string): string {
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
      join(dir, `${name}.key`),
      '-out',
      join(dir, `${name}.pem`),
      '-days',
      '1',
      '-subj',
      '/O=sigstore.dev',
      '-addext',
      `subjectAltName=URI:${uri}`,
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  return readFileSync(join(dir, `${name}.pem`), 'utf8');
}

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-fw-'));
  signerCert = makeCert('signer', SIGNER);
  oldWorkflowCert = makeCert('old', SIGNER.replace('/release.yml@', '/tag.yml@'));
  foreignCert = makeCert(
    'foreign',
    'https://github.com/someone/else/.github/workflows/x.yml@refs/tags/v1',
  );
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

class FakeSpool implements UpdateSpool {
  requests: SpoolRequest[] = [];
  installs: number[] = [];
  lines: SpoolStatus[] = [];
  writeRequest(request: SpoolRequest): Promise<void> {
    this.requests.push(request);
    return Promise.resolve();
  }
  writeInstall(requestId: number): Promise<void> {
    this.installs.push(requestId);
    return Promise.resolve();
  }
  readStatuses(requestId: number): Promise<SpoolStatus[]> {
    return Promise.resolve(this.lines.filter((l) => l.requestId === requestId));
  }
  add(requestId: number, ...statuses: string[]): void {
    for (const status of statuses) this.lines.push({ requestId, status });
  }
}

let scheduler: ManualScheduler;
let spool: FakeSpool;
let internal: Map<string, string>;
let sent: { action: string; payload: Record<string, unknown> }[];
let events: string[];
let charging: string[];
let accepted: boolean;

function create(withSpool = true): FirmwareUpdate {
  return new FirmwareUpdate({
    spool: withSpool ? spool : null,
    imageRepository: DEFAULT_IMAGE_REPOSITORY,
    store: {
      internal: (k) => internal.get(k),
      setInternal: (entries) => {
        for (const [k, v] of Object.entries(entries)) internal.set(k, v);
        return Promise.resolve();
      },
    },
    link: {
      call: (action, payload) => {
        sent.push({ action, payload });
        return Promise.resolve({});
      },
    },
    canSend: () => accepted,
    charging: () => Promise.resolve([...charging]),
    securityEvent: (type) => events.push(type),
    now: () => scheduler.now(),
    scheduler,
    logger: memoryLogger().logger,
  });
}

function request(over: Partial<UpdateFirmwareRequest> = {}, firmware = {}): UpdateFirmwareRequest {
  return {
    requestId: 7,
    firmware: {
      location: LOCATION,
      retrieveDateTime: new Date(scheduler.now()).toISOString(),
      signingCertificate: signerCert,
      signature: 'c2lnbmF0dXJl',
      ...firmware,
    },
    ...over,
  };
}

/** Runs the due ticks and lets their promises finish. */
async function tick(ms = 0): Promise<void> {
  for (let i = 0; i < 6; i++) {
    scheduler.advance(i === 0 ? ms : 0);
    await settle();
  }
}

/** Walks time forward in tick steps, so each async step reschedules before the next one. */
async function elapse(ms: number): Promise<void> {
  for (let t = 0; t < ms; t += UPDATE_TICK_MS) await tick(UPDATE_TICK_MS);
}

const statuses = (): string[] =>
  sent
    .filter((s) => s.action === 'FirmwareStatusNotification')
    .map((s) => String(s.payload['status']));

beforeEach(() => {
  scheduler = new ManualScheduler(Date.parse('2026-12-15T10:00:00.000Z'));
  spool = new FakeSpool();
  internal = new Map();
  sent = [];
  events = [];
  charging = [];
  accepted = true;
});

describe('U1 signed images only (L01.FR.21, .22)', () => {
  it('accepts the pinned signer and refuses a foreign or unreadable certificate', () => {
    expect(signerProblem(signerCert)).toBeNull();
    expect(signerProblem(foreignCert)).toBe('foreign signer');
    expect(signerProblem(oldWorkflowCert)).toBe('foreign signer');
    expect(signerProblem('-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----')).toBe(
      'unreadable',
    );
  });

  it('a foreign signing certificate answers InvalidCertificate with the security event; nothing reaches the spool', async () => {
    const fw = create();
    expect(await fw.onUpdateFirmware(request({}, { signingCertificate: foreignCert }))).toEqual({
      status: 'InvalidCertificate',
    });
    expect(events).toEqual(['InvalidFirmwareSigningCertificate']);
    await tick(10_000);
    expect(spool.requests).toEqual([]);
  });

  it('no signing certificate is InvalidCertificate, no signature Rejected, no updater Rejected', async () => {
    const fw = create();
    expect((await fw.onUpdateFirmware(request({}, { signingCertificate: '' }))).status).toBe(
      'InvalidCertificate',
    );
    expect(await fw.onUpdateFirmware(request({}, { signature: '' }))).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'Unsigned' },
    });
    expect((await create(false).onUpdateFirmware(request())).status).toBe('Rejected');
    await tick(10_000);
    expect(spool.requests).toEqual([]);
  });

  it('refuses a location that is not a digest of the pinned repository', async () => {
    const fw = create();
    for (const location of [
      `${DEFAULT_IMAGE_REPOSITORY}:latest`,
      `ghcr.io/evil/evtivity-local-controller@sha256:${DIGEST}`,
      `${DEFAULT_IMAGE_REPOSITORY}@sha256:${'A'.repeat(64)}`,
      `${DEFAULT_IMAGE_REPOSITORY}@sha256:${DIGEST}; rm -rf /`,
    ]) {
      expect(await fw.onUpdateFirmware(request({}, { location }))).toEqual({
        status: 'Rejected',
        statusInfo: { reasonCode: 'Location' },
      });
    }
    expect(internal.size).toBe(0);
  });
});

describe('self update through the spool (plan Task 6.2)', () => {
  it('writes the request, forwards the updater steps once each with the requestId, and allows the install when idle', async () => {
    const fw = create();
    expect(await fw.onUpdateFirmware(request())).toEqual({ status: 'Accepted' });
    await tick();
    expect(spool.requests).toEqual([{ requestId: 7, location: LOCATION }]);
    spool.add(7, 'Downloading', 'Downloaded', 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(statuses()).toEqual(['Downloading', 'Downloaded', 'SignatureVerified']);
    expect(sent.every((s) => s.payload['requestId'] === 7)).toBe(true);
    expect(spool.installs).toEqual([7]);
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
    expect(statuses()).toHaveLength(3);
  });

  it('U1 allows no install before the updater reports SignatureVerified', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading', 'Downloaded');
    await elapse(UPDATE_TICK_MS * 3);
    expect(spool.installs).toEqual([]);
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
  });

  it('U2 waits with InstallScheduled while a member charges and installs once idle', async () => {
    const fw = create();
    charging = ['CS01'];
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading', 'Downloaded', 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    await elapse(UPDATE_TICK_MS * 10);
    expect(spool.installs).toEqual([]);
    expect(statuses().filter((s) => s === 'InstallScheduled')).toHaveLength(1);
    charging = [];
    fw.poke();
    await tick();
    expect(spool.installs).toEqual([7]);
  });

  it('U2 installWhileCharging is the operator force: it installs while a member charges', async () => {
    const fw = create();
    charging = ['CS01'];
    await fw.onUpdateFirmware(
      request({ customData: { vendorId: 'com.evtivity.lc', installWhileCharging: true } } as never),
    );
    await tick();
    spool.add(7, 'Downloading', 'Downloaded', 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
  });

  it('customData of another vendor is no force', async () => {
    const fw = create();
    charging = ['CS01'];
    await fw.onUpdateFirmware(
      request({ customData: { vendorId: 'other', installWhileCharging: true } } as never),
    );
    await tick();
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([]);
  });

  it('waits for installDateTime (InstallScheduled) and retrieveDateTime (DownloadScheduled)', async () => {
    const fw = create();
    const at = scheduler.now();
    await fw.onUpdateFirmware(
      request(
        {},
        {
          retrieveDateTime: new Date(at + 60_000).toISOString(),
          installDateTime: new Date(at + 120_000).toISOString(),
        },
      ),
    );
    await tick();
    expect(statuses()).toEqual(['DownloadScheduled']);
    expect(spool.requests).toEqual([]);
    await elapse(60_000);
    expect(spool.requests).toHaveLength(1);
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([]);
    expect(statuses()).toContain('InstallScheduled');
    await elapse(60_000);
    expect(spool.installs).toEqual([7]);
  });

  it('resumes after a restart: the new image forwards Installed and the FirmwareUpdated event once', async () => {
    const first = create();
    await first.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading', 'Downloaded', 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    spool.add(7, 'Installing', 'InstallRebooting');
    first.close();
    // The updater swapped the image: a new process with the same store and spool.
    spool.add(7, 'Installed');
    const second = create();
    second.start();
    await tick();
    expect(statuses()).toEqual([
      'Downloading',
      'Downloaded',
      'SignatureVerified',
      'Installing',
      'InstallRebooting',
      'Installed',
    ]);
    expect(events).toEqual(['FirmwareUpdated']);
    expect(spool.installs).toEqual([7]);
    await tick(UPDATE_TICK_MS * 5);
    expect(statuses()).toHaveLength(6);
  });

  it('a rollback reaches the CSMS as InstallVerificationFailed from the old image', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    spool.lines.push({
      requestId: 7,
      status: 'InstallVerificationFailed',
      reasonCode: 'RolledBack',
    });
    await tick(UPDATE_TICK_MS);
    const last = sent.at(-1);
    expect(last?.payload).toEqual({
      status: 'InstallVerificationFailed',
      requestId: 7,
      statusInfo: { reasonCode: 'RolledBack' },
    });
  });

  it('InvalidSignature raises InvalidFirmwareSignature (L01.FR.03) and never allows the install', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading', 'Downloaded', 'InvalidSignature');
    await tick(UPDATE_TICK_MS);
    expect(events).toEqual(['InvalidFirmwareSignature']);
    expect(spool.installs).toEqual([]);
  });

  it('holds statuses while the own boot is not Accepted and sends them in order after', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    accepted = false;
    spool.add(7, 'Downloading', 'Downloaded');
    await tick(UPDATE_TICK_MS);
    expect(statuses()).toEqual([]);
    accepted = true;
    await tick(UPDATE_TICK_MS);
    expect(statuses()).toEqual(['Downloading', 'Downloaded']);
  });

  it('L01.FR.24 a second update before installing cancels the first (AcceptedCanceled); L01.FR.27 refuses one while installing', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    expect((await fw.onUpdateFirmware(request({ requestId: 8 }))).status).toBe('AcceptedCanceled');
    await tick();
    expect(spool.requests.map((r) => r.requestId)).toEqual([7, 8]);
    spool.add(8, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([8]);
    expect(await fw.onUpdateFirmware(request({ requestId: 9 }))).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'Installing' },
    });
  });

  it('accepts a new update once the updater wrote the final status of an install, before it was forwarded', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect((await fw.onUpdateFirmware(request({ requestId: 8 }))).status).toBe('Rejected');
    spool.add(7, 'Installed');
    expect(await fw.onUpdateFirmware(request({ requestId: 8 }))).toEqual({ status: 'Accepted' });
  });

  it('TriggerMessage FirmwareStatusNotification: the last status, Idle after Installed (L01.FR.25, .26)', async () => {
    const fw = create();
    await fw.sendLastStatus();
    expect(sent.at(-1)?.payload).toEqual({ status: 'Idle' });
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading');
    await tick(UPDATE_TICK_MS);
    await fw.sendLastStatus();
    expect(sent.at(-1)?.payload).toEqual({ status: 'Downloading', requestId: 7 });
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    spool.add(7, 'Installed');
    await tick(UPDATE_TICK_MS);
    await fw.sendLastStatus();
    expect(sent.at(-1)?.payload).toEqual({ status: 'Idle' });
  });
});

describe('review fixes of the self update', () => {
  it('L7 reports InstallationFailed when an allowed install has no final status past the deadline, then takes updates again', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
    await tick(INSTALL_DEADLINE_MS - UPDATE_TICK_MS);
    expect(statuses()).not.toContain('InstallationFailed');
    expect((await fw.onUpdateFirmware(request({ requestId: 8 }))).status).toBe('Rejected');
    await elapse(UPDATE_TICK_MS * 3);
    expect(statuses().at(-1)).toBe('InstallationFailed');
    expect(sent.at(-1)?.payload).toEqual({
      status: 'InstallationFailed',
      requestId: 7,
      statusInfo: { reasonCode: 'NoUpdaterStatus' },
    });
    expect(await fw.onUpdateFirmware(request({ requestId: 8 }))).toEqual({ status: 'Accepted' });
  });

  it('L7 forwards a restarted, shorter status sequence from its start, so its final status arrives', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading', 'Downloaded', 'SignatureVerified');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
    // The host rebooted: the updater wrote a new, shorter file.
    spool.lines = [];
    spool.add(7, 'Installed');
    await tick(UPDATE_TICK_MS);
    expect(statuses().at(-1)).toBe('Installed');
    expect(await fw.onUpdateFirmware(request({ requestId: 8 }))).toEqual({ status: 'Accepted' });
  });

  it('I6 answers Idle when the stored last status is unreadable', async () => {
    internal.set('lc:firmwareStatusLast', '{not json');
    await create().sendLastStatus();
    expect(sent.at(-1)?.payload).toEqual({ status: 'Idle' });
    internal.set('lc:firmwareStatusLast', '{"status":7}');
    await create().sendLastStatus();
    expect(sent.at(-1)?.payload).toEqual({ status: 'Idle' });
  });
});

describe('spool lines', () => {
  it('skips torn, foreign, unknown and unreadable lines', () => {
    const text = [
      JSON.stringify({ requestId: 7, status: 'Downloading' }),
      'garbage',
      JSON.stringify({ requestId: 6, status: 'Downloaded' }),
      JSON.stringify({ requestId: 7, status: 'Hacked' }),
      JSON.stringify({ requestId: 7, status: 'Downloaded', reasonCode: 'x'.repeat(40) }),
      JSON.stringify({ requestId: 7, status: 'SignatureVerified' }),
    ].join('\n');
    expect(parseStatusLines(text, 7)).toEqual([
      { requestId: 7, status: 'Downloading' },
      { requestId: 7, status: 'Downloaded', reasonCode: 'x'.repeat(20) },
    ]);
  });
});
