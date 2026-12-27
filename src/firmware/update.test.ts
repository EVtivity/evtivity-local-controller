// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { UpdateFirmwareRequest } from '@evtivity/ocpp-protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import { ManualScheduler } from '../lib/scheduler.js';
import { memoryLogger, settle } from '../testing/fakes.js';
import { DEFAULT_RELEASE_BASE_URL, nativeLocationPattern } from './native-location.js';
import type { SpoolRequest, SpoolStatus, UpdateSpool } from './spool.js';
import { fileSpool, parseStatusLines } from './spool.js';
import {
  DEFAULT_IMAGE_REPOSITORY,
  FirmwareUpdate,
  INSTALL_DEADLINE_MS,
  STEP_RETRY_MAX_MS,
  UPDATE_TICK_MS,
  imageLocationPattern,
} from './update.js';

const DIGEST = 'a'.repeat(64);
const LOCATION = `${DEFAULT_IMAGE_REPOSITORY}@sha256:${DIGEST}`;

class FakeSpool implements UpdateSpool {
  requests: SpoolRequest[] = [];
  installs: number[] = [];
  lines: SpoolStatus[] = [];
  /** Set while the folder cannot be used: every write fails. */
  broken: string | null = null;
  attempts = 0;
  problem(): string | null {
    return this.broken;
  }
  writeRequest(request: SpoolRequest): Promise<void> {
    this.attempts++;
    if (this.broken !== null) return Promise.reject(new Error(this.broken));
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
/** Set while the CSMS leaves a status unanswered. */
let hold: Promise<void> | undefined;
let storing = Promise.resolve();
/** This many of the next writes fail. */
let failStore = 0;

function create(
  withSpool = true,
  locationPattern = imageLocationPattern(DEFAULT_IMAGE_REPOSITORY),
): FirmwareUpdate {
  return new FirmwareUpdate({
    spool: withSpool ? spool : null,
    locationPattern,
    store: {
      internal: (k) => internal.get(k),
      // As the device model: written in order, readable once the store has it.
      setInternal: (entries) => {
        if (failStore > 0) {
          failStore--;
          return Promise.reject(new Error('disk full'));
        }
        const written = storing.then(() => {
          for (const [k, v] of Object.entries(entries)) internal.set(k, v);
        });
        storing = written;
        return written;
      },
    },
    link: {
      call: (action, payload) => {
        sent.push({ action, payload });
        return (hold ?? Promise.resolve()).then(() => ({}));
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

describe('an update folder that cannot be used', () => {
  it('refuses the request and stores nothing, also when the folder is real', async () => {
    spool.broken = 'the update folder /updates cannot be used: it does not exist';
    const fw = create();
    expect(await fw.onUpdateFirmware(request())).toEqual({
      status: 'Rejected',
      statusInfo: {
        reasonCode: 'UpdateFolder',
        additionalInfo: 'the update folder /updates cannot be used: it does not exist',
      },
    });
    expect(internal.size).toBe(0);
    expect(fileSpool('/nonexistent/updates').problem()).toBe(
      'the update folder /nonexistent/updates cannot be used: it does not exist',
    );
  });

  it('waits longer after each failed step when the folder goes away, and goes on once it is back', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    spool.broken = 'gone';
    await elapse(10 * 60_000);
    // Doubling from 2 s: nine attempts in ten minutes instead of three hundred.
    expect(spool.attempts).toBeLessThan(12);
    expect(spool.attempts).toBeGreaterThan(5);
    spool.broken = null;
    await elapse(STEP_RETRY_MAX_MS);
    expect(spool.requests.map((r) => r.requestId)).toEqual([7]);
  });
});

describe('U1 images only from the pinned repository by digest', () => {
  it('accepts a request without a signing certificate or signature, and ignores them when present', async () => {
    const fw = create();
    expect(await fw.onUpdateFirmware(request())).toEqual({ status: 'Accepted' });
    expect(
      await fw.onUpdateFirmware(
        request({ requestId: 8 }, { signingCertificate: 'not a certificate', signature: '' }),
      ),
    ).toEqual({ status: 'AcceptedCanceled' });
    expect(events).toEqual([]);
  });

  it('without an updater every request is Rejected and nothing reaches the spool', async () => {
    expect(await create(false).onUpdateFirmware(request())).toEqual({
      status: 'Rejected',
      statusInfo: { reasonCode: 'NoUpdater' },
    });
    await tick(10_000);
    expect(spool.requests).toEqual([]);
  });

  it('a native install takes the archive of its platform and no image, and ends on InvalidSignature', async () => {
    const fw = create(true, nativeLocationPattern(DEFAULT_RELEASE_BASE_URL, 'linux-arm64'));
    const location = `${DEFAULT_RELEASE_BASE_URL}/v0.1.57/evtivity-lc-0.1.57-linux-arm64.tar.gz`;
    for (const other of [LOCATION, location.replace('arm64', 'x64'), `${location}?x`]) {
      expect(await fw.onUpdateFirmware(request({}, { location: other }))).toEqual({
        status: 'Rejected',
        statusInfo: { reasonCode: 'Location' },
      });
    }
    const req = request({}, { location });
    expect(await fw.onUpdateFirmware(req)).toEqual({ status: 'Accepted' });
    await tick(UPDATE_TICK_MS);
    spool.add(req.requestId, 'Downloading', 'InvalidSignature');
    await tick(UPDATE_TICK_MS * 2);
    // A signature that does not verify ends the update: the next one is not a cancellation.
    expect(await fw.onUpdateFirmware(request({}, { location }))).toEqual({ status: 'Accepted' });
    expect(spool.installs).toEqual([]);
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
  it('LC.017 writes the request, forwards the updater steps once each with the requestId, and allows the install when idle', async () => {
    const fw = create();
    expect(await fw.onUpdateFirmware(request())).toEqual({ status: 'Accepted' });
    await tick();
    expect(spool.requests).toEqual([{ requestId: 7, location: LOCATION }]);
    spool.add(7, 'Downloading', 'Downloaded');
    await tick(UPDATE_TICK_MS);
    expect(statuses()).toEqual(['Downloading', 'Downloaded']);
    expect(sent.every((s) => s.payload['requestId'] === 7)).toBe(true);
    expect(spool.installs).toEqual([7]);
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
    expect(statuses()).toHaveLength(2);
  });

  it('U1 allows no install before the updater reports Downloaded (the digest checked)', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading');
    await elapse(UPDATE_TICK_MS * 3);
    expect(spool.installs).toEqual([]);
    spool.add(7, 'Downloaded');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
  });

  it('U2 waits with InstallScheduled while a member charges and installs once idle', async () => {
    const fw = create();
    charging = ['CS01'];
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading', 'Downloaded');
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
    spool.add(7, 'Downloading', 'Downloaded');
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
    spool.add(7, 'Downloaded');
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
    spool.add(7, 'Downloaded');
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
    spool.add(7, 'Downloading', 'Downloaded');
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
      'Installing',
      'InstallRebooting',
      'Installed',
    ]);
    expect(events).toEqual(['FirmwareUpdated']);
    expect(spool.installs).toEqual([7]);
    await tick(UPDATE_TICK_MS * 5);
    expect(statuses()).toHaveLength(5);
  });

  it('a rollback reaches the CSMS as InstallVerificationFailed from the old image', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloaded');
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

  it('U1 a digest mismatch ends the update and never allows the install', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading');
    spool.lines.push({ requestId: 7, status: 'DownloadFailed', reasonCode: 'DigestMismatch' });
    await tick(UPDATE_TICK_MS);
    await elapse(UPDATE_TICK_MS * 3);
    expect(statuses()).toEqual(['Downloading', 'DownloadFailed']);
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

  // The CSMS sends the next update as soon as it got the end of this one: at any moment while the
  // controller stores that end.
  it.each([0, 1, 2, 3, 4, 5, 6, 8, 12])(
    'a request that comes %i steps after the end of the last one was reported is kept',
    async (steps) => {
      const fw = create();
      await fw.onUpdateFirmware(request());
      await tick();
      spool.add(7, 'DownloadFailed');
      let answer = (): void => undefined;
      hold = new Promise((resolve) => (answer = resolve));
      await tick(UPDATE_TICK_MS);
      hold = undefined;
      answer();
      for (let i = 0; i < steps; i++) await Promise.resolve();
      expect((await fw.onUpdateFirmware(request({ requestId: 8 }))).status).toMatch(/^Accepted/);
      await tick(UPDATE_TICK_MS);
      await tick(UPDATE_TICK_MS);
      expect(spool.requests.map((r) => r.requestId)).toEqual([7, 8]);
    },
  );

  it('L01.FR.24 a second update before installing cancels the first (AcceptedCanceled); L01.FR.27 refuses one while installing', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    expect((await fw.onUpdateFirmware(request({ requestId: 8 }))).status).toBe('AcceptedCanceled');
    await tick();
    expect(spool.requests.map((r) => r.requestId)).toEqual([7, 8]);
    spool.add(8, 'Downloaded');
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
    spool.add(7, 'Downloaded');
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
    spool.add(7, 'Downloaded');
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
    spool.add(7, 'Downloaded');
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
    spool.add(7, 'Downloading', 'Downloaded');
    await tick(UPDATE_TICK_MS);
    expect(spool.installs).toEqual([7]);
    // The host rebooted: the updater wrote a new, shorter file.
    spool.lines = [];
    spool.add(7, 'Installed');
    await tick(UPDATE_TICK_MS);
    expect(statuses().at(-1)).toBe('Installed');
    expect(await fw.onUpdateFirmware(request({ requestId: 8 }))).toEqual({ status: 'Accepted' });
  });

  it('L7 a new request that could not be stored leaves the old one going on', async () => {
    const fw = create();
    await fw.onUpdateFirmware(request());
    await tick();
    spool.add(7, 'Downloading');
    failStore = 1;
    await expect(fw.onUpdateFirmware(request({ requestId: 8 }))).rejects.toThrow();
    await tick(UPDATE_TICK_MS);
    await tick(UPDATE_TICK_MS);
    expect(statuses().filter((s) => s === 'Downloading')).toHaveLength(1);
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
      JSON.stringify({ requestId: 7, status: 'Installing' }),
    ].join('\n');
    expect(parseStatusLines(text, 7)).toEqual([
      { requestId: 7, status: 'Downloading' },
      { requestId: 7, status: 'Downloaded', reasonCode: 'x'.repeat(20) },
    ]);
  });
});
