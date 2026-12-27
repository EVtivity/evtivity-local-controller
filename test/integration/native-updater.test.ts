// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The native updater and the launcher together (safety spec 9): an https release page, signed
// archives, real child processes and a real tar. The test plays the service manager: it starts the
// launcher again whenever it ends. Time runs through `clock`, never by waiting.

import {
  chmodSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import type { RequestListener } from 'node:http';
import { createServer, type Server } from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { platformId } from '../../src/firmware/native-location.js';
import { readHostSettings } from '../../src/native/host-settings.js';
import { launch } from '../../src/native/launcher.js';
import { stagePackage } from '../../src/native/stage-package.js';
import { readActive, readState, writeState } from '../../src/native/state-files.js';
import { INSTALL_WINDOW_MS, ROLLBACK_WINDOW_MS } from '../../src/native/updater-decide.js';
import { NativeUpdater, WATCH_MAX_MS } from '../../src/native/updater.js';
import { memoryLogger } from '../../src/testing/fakes.js';
import {
  fakeHost,
  releaseFiles,
  releaseKey,
  writePayload,
  type FakeRelease,
} from '../../src/testing/native-release.js';
import { createTestPki, type TestPki } from '../../src/testing/pki.js';
import { freePort } from '../../src/testing/station.js';

const PLATFORM = platformId();
const key = releaseKey();
let pki: TestPki;
let server: Server;
let base: string;
/** What the release page serves, by `/v<version>/<file>`. */
const page = new Map<string, Buffer>();
/** Answers a request itself instead of the page. */
let intercept: RequestListener | undefined;

let host: ReturnType<typeof fakeHost>;
let healthPort: number;
let clock = 0;
let stopService: (() => void) | undefined;
let service: Promise<void> | undefined;

beforeAll(async () => {
  pki = createTestPki();
  server = createServer({ cert: pki.csmsCert, key: pki.csmsKey }, (req, res) => {
    if (intercept !== undefined) {
      intercept(req, res);
      return;
    }
    const body = page.get(req.url ?? '');
    res.writeHead(body === undefined ? 404 : 200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `https://localhost:${String((server.address() as AddressInfo).port)}/lc`;
});

afterAll(() => {
  server.close();
  rmSync(pki.dir, { recursive: true, force: true });
});

beforeEach(async () => {
  healthPort = await freePort();
  host = fakeHost({ healthPort, releaseBaseUrl: base, release: { version: '1.0.0' } });
  page.clear();
  intercept = undefined;
  clock = 0;
});

afterEach(async () => {
  stopService?.();
  await service;
  service = undefined;
  rmSync(host.prefix, { recursive: true, force: true });
});

const now = (): number => Date.now() + clock;

/** One updater process that watches for this long: a pass every WATCH_MAX_MS, no waiting. */
async function watch(ms: number): Promise<void> {
  let up = 0;
  const process = updater({ uptime: () => up });
  await process.pass();
  while (up < ms) {
    up += WATCH_MAX_MS;
    await process.pass();
  }
}

function updater(o: Partial<ConstructorParameters<typeof NativeUpdater>[0]> = {}): NativeUpdater {
  return new NativeUpdater({
    paths: host.paths,
    keys: () => [key.publicKey],
    platform: PLATFORM,
    settings: () => readHostSettings(host.paths),
    logger: memoryLogger().logger,
    now,
    ca: pki.caCert,
    ...o,
  });
}

/** Plays the service manager until the test ends. */
function startService(): void {
  let running = true;
  const stopped = new Promise<void>((resolve) => {
    stopService = () => {
      running = false;
      resolve();
    };
  });
  service = (async () => {
    // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by stopService
    while (running) {
      await launch({
        paths: host.paths,
        storeFile: join(host.paths.data, 'lc.db'),
        logger: memoryLogger().logger,
        stopped,
        pollMs: 10,
      });
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  })();
}

function publish(
  release: FakeRelease,
  change?: Parameters<typeof releaseFiles>[3],
  signer = key,
): string {
  for (const [name, bytes] of releaseFiles(release, PLATFORM, signer, change)) {
    page.set(`/lc/v${release.version}/${name}`, bytes);
  }
  return `${base}/v${release.version}/evtivity-lc-${release.version}-${PLATFORM}.tar.gz`;
}

const spool = (file: string, value: unknown): void => {
  writeFileSync(join(host.paths.spool, file), JSON.stringify(value));
};
const request = (requestId: number, location: string, more: object = {}): void => {
  spool('request.json', { requestId, location, ...more });
};
const statuses = (): string[] =>
  readFileSync(join(host.paths.spool, 'status.jsonl'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const { status, reasonCode } = JSON.parse(line) as { status: string; reasonCode?: string };
      return reasonCode === undefined ? status : `${status} ${reasonCode}`;
    });

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (!(await check())) {
    if (Date.now() > end)
      throw new Error(`timed out waiting for ${what}: ${host.log().join(', ')}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function answers(version: string): Promise<void> {
  await until(async () => {
    const reply = await fetch(`http://127.0.0.1:${String(healthPort)}/healthz`).catch(() => null);
    return ((await reply?.json()) as { version?: string } | undefined)?.version === version;
  }, `version ${version}`);
}

/** Installs 1.0.0 as the package does and starts it. */
async function running(): Promise<void> {
  expect(await stagePackage(host.paths)).toEqual({ version: '1.0.0', result: 'active' });
  startService();
  await answers('1.0.0');
}

const activeVersion = async (): Promise<string | undefined> =>
  (await readActive(host.paths))?.version;
const rows = (): string[] =>
  (JSON.parse(readFileSync(join(host.paths.data, 'lc.db'), 'utf8')) as { rows: string[] }).rows;
const setAside = (): string[] =>
  readdirSync(host.paths.data).filter((name) => name.startsWith('store-set-aside-'));
const releaseFolders = (): string[] => readdirSync(host.paths.releases);

describe('an update from the CSMS', () => {
  it('is fetched, waits for the permission and replaces the running version (I2, I3)', async () => {
    await running();
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    expect(statuses()).toEqual(['Downloading', 'Downloaded']);
    expect(await activeVersion()).toBe('1.0.0');
    expect(host.log()).toEqual(['start 1.0.0']);

    spool('install.json', { requestId: 7 });
    await updater().pass();
    expect(await activeVersion()).toBe('1.1.0');
    await answers('1.1.0');
    await updater().pass();
    expect(statuses()).toEqual([
      'Downloading',
      'Downloaded',
      'Installing',
      'InstallRebooting',
      'Installed',
    ]);
    expect(host.log()).toEqual(['start 1.0.0', 'stop 1.0.0', 'start 1.1.0']);
    // The store went on, and the copy from before the update is there.
    expect(rows()).toEqual(['1.0.0', '1.1.0']);
    expect(readdirSync(host.paths.data)).toContain('store-snapshot-1.0.0');
    // The same request is not run twice.
    await updater().pass();
    expect(statuses()).toHaveLength(5);
  });

  it('that never gets healthy is taken back within the window, store included (I3)', async () => {
    await running();
    request(7, publish({ version: '1.1.0', broken: true, schema: 2 }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    await answers('1.1.0');
    await watch(INSTALL_WINDOW_MS - WATCH_MAX_MS);
    expect(await activeVersion()).toBe('1.1.0');
    await watch(WATCH_MAX_MS);
    expect(await activeVersion()).toBe('1.0.0');
    await answers('1.0.0');
    await updater().pass();
    expect(statuses().at(-1)).toBe('InstallVerificationFailed RolledBack');
    // 1.0.0 refused the changed store, got its own back, and the changed one is kept aside.
    expect(host.log()).toContain('refuses 1.0.0');
    expect(rows()).toEqual(['1.0.0', '1.0.0']);
    const [aside = ''] = setAside();
    expect(JSON.parse(readFileSync(join(host.paths.data, aside, 'lc.db'), 'utf8'))).toMatchObject({
      schema: 2,
      rows: ['1.0.0', '1.1.0'],
    });
  });

  it('H2 is confirmed while the CSMS is away, however long that takes', async () => {
    await running();
    request(7, publish({ version: '1.1.0', offline: true, schema: 2 }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    await answers('1.1.0');
    await updater().pass();
    // The controller sends it on when the CSMS is back.
    expect(statuses().at(-1)).toBe('Installed');
    await watch(INSTALL_WINDOW_MS + WATCH_MAX_MS);
    expect(await activeVersion()).toBe('1.1.0');
    expect(setAside()).toEqual([]);
  });

  it('M1 is not taken back after a host that was off, or a clock that jumped', async () => {
    await running();
    request(7, publish({ version: '1.1.0', broken: true }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    await answers('1.1.0');
    clock = 90 * 86_400_000;
    await updater().pass();
    // A computer that slept in the middle of a process: one pass counts as one pass.
    let up = 0;
    const process = updater({ uptime: () => up });
    await process.pass();
    up = 90 * 86_400_000;
    await process.pass();
    expect(await activeVersion()).toBe('1.1.0');
    expect((await readState(host.paths)).switch?.watchedMs).toBeLessThan(2 * WATCH_MAX_MS);
  });

  it('L2 a store that cannot be copied ends the update at once and restarts nothing again', async () => {
    await running();
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    // A folder nobody may write to stands for a full disk; the store itself is open already.
    chmodSync(host.paths.data, 0o500);
    try {
      spool('install.json', { requestId: 7 });
      await updater().pass();
      await until(() => host.log().filter((l) => l === 'start 1.0.0').length === 2, 'the old one');
      await answers('1.0.0');
      await until(async () => {
        await updater().pass();
        return statuses().at(-1) === 'InstallVerificationFailed StoreCopy';
      }, 'the reason');
    } finally {
      chmodSync(host.paths.data, 0o700);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(host.log().filter((l) => l === 'start 1.0.0')).toHaveLength(2);
    expect(host.log()).not.toContain('start 1.1.0');
  });

  it('says when the previous version does not come back either', async () => {
    await running();
    request(7, publish({ version: '1.1.0', broken: true }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    stopService?.();
    await service;
    await watch(INSTALL_WINDOW_MS);
    expect(await activeVersion()).toBe('1.0.0');
    await watch(ROLLBACK_WINDOW_MS);
    expect(statuses().at(-1)).toBe('InstallVerificationFailed RollbackUnhealthy');
    expect(await activeVersion()).toBe('1.0.0');
  });

  it('to the version that runs answers Installed and downloads nothing', async () => {
    await running();
    request(7, `${base}/v1.0.0/evtivity-lc-1.0.0-${PLATFORM}.tar.gz`);
    await updater().pass();
    expect(statuses()).toEqual(['Installed']);
  });

  // As the updater of the container image: the operator chose the version, so an older one is
  // installed when it can open the store, and taken back when it cannot.
  it('to an older version installs it when it knows the store', async () => {
    await running();
    request(7, publish({ version: '0.9.0' }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    await answers('0.9.0');
    await updater().pass();
    expect(statuses().at(-1)).toBe('Installed');
  });

  it('to an older version that refuses the newer store is taken back at once, the store untouched', async () => {
    writePayload(host.paths.packageDir, { version: '1.0.0', schema: 2 });
    await running();
    const store = readFileSync(join(host.paths.data, 'lc.db'));
    // What an earlier try of the same version left does not count for this one.
    spool('store-refused.json', { dir: join(host.paths.releases, '0.9.0'), why: 'schema' });
    request(7, publish({ version: '0.9.0', schema: 1 }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    expect(await activeVersion()).toBe('0.9.0');
    await until(() => host.log().includes('refuses 0.9.0'), 'the refused store');
    // Same clock: no window has passed.
    await until(async () => {
      await updater().pass();
      return (await activeVersion()) === '1.0.0';
    }, 'the way back');
    expect(readFileSync(join(host.paths.data, 'lc.db'))).toEqual(store);
    await answers('1.0.0');
    await updater().pass();
    expect(statuses().at(-1)).toBe('InstallVerificationFailed RolledBack');
    // Nothing was put back: the store holds everything since.
    expect(rows()).toEqual(['1.0.0', '1.0.0']);
    expect(setAside()).toEqual([]);
  });

  it('a newer request replaces one that waits', async () => {
    await running();
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    request(8, publish({ version: '1.2.0' }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    expect(await activeVersion()).toBe('1.0.0');
    spool('install.json', { requestId: 8 });
    await updater().pass();
    expect(await activeVersion()).toBe('1.2.0');
  });

  it('is refused when the release that runs is not known, or the fetched one is gone', async () => {
    await running();
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    rmSync(join(host.paths.releases, '1.1.0'), { recursive: true });
    spool('install.json', { requestId: 7 });
    await updater().pass();
    expect(statuses().at(-1)).toBe('InstallationFailed ReleaseMissing');

    request(8, publish({ version: '1.2.0' }));
    await updater().pass();
    writeFileSync(join(host.paths.updater, 'active.json'), '{');
    spool('install.json', { requestId: 8 });
    await updater().pass();
    expect(statuses().at(-1)).toBe('InstallationFailed PreviousRelease');
  });
});

describe('a wrong or damaged download (I1, I5)', () => {
  /** Fetches with every permission given; nothing may change. */
  async function refused(o?: Parameters<typeof updater>[0]): Promise<string[]> {
    spool('install.json', { requestId: 7 });
    await updater(o).pass();
    expect(await activeVersion()).toBe('1.0.0');
    expect(releaseFolders()).toEqual([]);
    return statuses();
  }

  beforeEach(async () => {
    await stagePackage(host.paths);
    mkdirSync(host.paths.releases, { recursive: true });
  });

  it('signed by another key', async () => {
    request(7, publish({ version: '1.1.0' }, undefined, releaseKey()));
    expect(await refused()).toEqual(['Downloading', 'InvalidSignature Manifest']);
  });

  it('when the package trusts no key yet', async () => {
    request(7, publish({ version: '1.1.0' }));
    expect(await refused({ keys: () => [] })).toEqual(['Downloading', 'InvalidSignature Manifest']);
  });

  it('a signed manifest of another version', async () => {
    const location = publish({ version: '1.1.0' });
    publish({ version: '1.0.5' });
    for (const name of ['release-manifest.json', 'release-manifest.json.sig']) {
      page.set(`/lc/v1.1.0/${name}`, page.get(`/lc/v1.0.5/${name}`) ?? Buffer.alloc(0));
    }
    request(7, location);
    expect(await refused()).toEqual(['Downloading', 'InvalidSignature Version']);
  });

  it('one changed byte in the archive', async () => {
    const location = publish({ version: '1.1.0' });
    const bytes = page.get(new URL(location).pathname) ?? Buffer.alloc(0);
    bytes[bytes.length - 20] = (bytes[bytes.length - 20] ?? 0) ^ 1;
    request(7, location, { retries: 3 });
    // Not tried again: the next download would be the same.
    expect(await refused()).toEqual(['Downloading', 'InvalidSignature Checksum']);
  });

  it('more bytes than the manifest names', async () => {
    const location = publish({ version: '1.1.0' });
    const path = new URL(location).pathname;
    page.set(path, Buffer.concat([page.get(path) ?? Buffer.alloc(0), Buffer.alloc(100_000)]));
    request(7, location);
    expect(await refused()).toEqual(['Downloading', 'InvalidSignature Checksum']);
  });

  it('a link in the archive', async () => {
    request(
      7,
      publish({ version: '1.1.0' }, (dir) => {
        symlinkSync('/etc', join(dir, 'app', 'etc'));
        return [];
      }),
    );
    expect(await refused()).toEqual(['Downloading', 'InstallationFailed Archive']);
  });

  it('a path outside the folder in the archive', async () => {
    request(
      7,
      publish({ version: '1.1.0' }, (dir) => {
        mkdirSync(join(dir, 'sub'));
        writeFileSync(join(dir, 'escape.txt'), 'x');
        return ['-P', '-C', join(dir, 'sub'), '../escape.txt'];
      }),
    );
    expect(await refused()).toEqual(['Downloading', 'InstallationFailed Archive']);
  });

  it('a release that does not run on this host', async () => {
    request(7, publish({ version: '1.1.0', checkFails: true }));
    expect(await refused()).toEqual(['Downloading', 'InstallationFailed NativeCheck']);
  });

  it('a redirect to an address without TLS', async () => {
    request(7, publish({ version: '1.1.0' }));
    intercept = (_req, res) => {
      res.writeHead(302, { location: 'http://127.0.0.1:1/x' }).end();
    };
    expect(await refused()).toEqual(['Downloading', 'DownloadFailed Download']);
  });

  it('a location the controller would not have taken', async () => {
    request(7, 'https://evil.example/v1.1.0/evtivity-lc-1.1.0-linux-x64.tar.gz');
    expect(await refused()).toEqual(['DownloadFailed Location']);
  });

  it('a full disk', async () => {
    request(7, publish({ version: '1.1.0' }));
    expect(await refused({ freeBytes: () => Promise.resolve(1024) })).toEqual([
      'Downloading',
      'DownloadFailed DiskFull',
    ]);
  });

  it('an interrupted download is repeated after the interval, then given up', async () => {
    const location = publish({ version: '1.1.0' });
    request(7, location, { retries: 1, retryInterval: 30 });
    intercept = (req, res) => {
      const body = page.get(req.url ?? '') ?? Buffer.alloc(0);
      if (!(req.url ?? '').endsWith('.tar.gz')) {
        res.writeHead(200).end(body);
        return;
      }
      res.writeHead(200, { 'content-length': body.length });
      res.write(body.subarray(0, 100), () => res.destroy());
    };
    expect(await refused()).toEqual(['Downloading']);
    await updater().pass();
    expect(statuses()).toEqual(['Downloading']);
    clock = 30_000;
    expect(await refused()).toEqual(['Downloading', 'Downloading', 'DownloadFailed Download']);
  });

  it('works at the second attempt when the first was interrupted', async () => {
    const location = publish({ version: '1.1.0' });
    request(7, location, { retries: 1, retryInterval: 30 });
    intercept = (_req, res) => res.destroy();
    await updater().pass();
    intercept = undefined;
    clock = 30_000;
    await updater().pass();
    expect(statuses()).toEqual(['Downloading', 'Downloading', 'Downloaded']);
  });
});

describe('a power loss (I3, I5)', () => {
  it('in a download leaves leftovers that the next attempt removes', async () => {
    await running();
    mkdirSync(join(host.paths.releases, '.half', 'app'), { recursive: true });
    writeFileSync(join(host.paths.releases, '.half.tar.gz'), 'x');
    mkdirSync(join(host.paths.releases, '1.1.0'), { recursive: true });
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    expect(statuses()).toEqual(['Downloading', 'Downloaded']);
    expect(releaseFolders()).toEqual(['1.1.0']);
    expect(readdirSync(join(host.paths.releases, '1.1.0')).sort()).toEqual([
      '.complete',
      'app',
      'node',
    ]);
  });

  it('between the state and the pointer: the install goes on', async () => {
    await running();
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    const state = await readState(host.paths);
    const previous = await readActive(host.paths);
    if (previous === null || state.request?.release === undefined) throw new Error('no release');
    await writeState(host.paths, {
      ...state,
      switch: {
        requestId: 7,
        phase: 'installing',
        target: state.request.release,
        previous,
        watchedMs: 0,
      },
    });
    await updater().pass();
    await answers('1.1.0');
    await updater().pass();
    expect(statuses().at(-1)).toBe('Installed');
  });

  it('in a store copy: the copy is made again before the new version starts', async () => {
    await running();
    request(7, publish({ version: '1.1.0' }));
    await updater().pass();
    stopService?.();
    await service;
    // A part of a copy, no record of it.
    const half = join(host.paths.data, 'store-snapshot-1.0.0.tmp');
    mkdirSync(half);
    writeFileSync(join(half, 'lc.db'), '{');
    spool('install.json', { requestId: 7 });
    await updater().pass();
    startService();
    await answers('1.1.0');
    expect(
      JSON.parse(readFileSync(join(host.paths.data, 'store-snapshot-1.0.0', 'lc.db'), 'utf8')),
    ).toEqual({ schema: 1, rows: ['1.0.0'] });
    expect(readdirSync(host.paths.data)).not.toContain('store-snapshot-1.0.0.tmp');
  });

  it('after the new version changed the store: the good copy is not replaced', async () => {
    await running();
    request(7, publish({ version: '1.1.0', schema: 2, broken: true }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    await answers('1.1.0');
    stopService?.();
    await service;
    startService();
    await answers('1.1.0');
    expect(
      JSON.parse(readFileSync(join(host.paths.data, 'store-snapshot-1.0.0', 'lc.db'), 'utf8')),
    ).toEqual({ schema: 1, rows: ['1.0.0'] });
  });
});

describe('the spool is not trusted (I6)', () => {
  it('a link in the spool stops requests, not a running rollback', async () => {
    await running();
    request(7, publish({ version: '1.1.0', broken: true }));
    spool('install.json', { requestId: 7 });
    await updater().pass();
    const target = join(host.prefix, 'elsewhere.json');
    writeFileSync(target, JSON.stringify({ requestId: 9, location: 'x' }));
    rmSync(join(host.paths.spool, 'request.json'));
    symlinkSync(target, join(host.paths.spool, 'request.json'));
    rmSync(join(host.paths.spool, 'status.jsonl'));
    const outside = join(host.prefix, 'outside');
    writeFileSync(outside, 'keep');
    symlinkSync(outside, join(host.paths.spool, 'status.jsonl'));
    await watch(INSTALL_WINDOW_MS);
    expect(await activeVersion()).toBe('1.0.0');
    expect(readFileSync(outside, 'utf8')).toBe('keep');
    expect((await readState(host.paths)).request?.requestId).toBe(7);
  });

  it('unreadable files count as none', async () => {
    await running();
    writeFileSync(join(host.paths.spool, 'request.json'), '{"requestId":');
    writeFileSync(join(host.paths.spool, 'install.json'), '[]');
    await updater().pass();
    expect(await readState(host.paths)).toEqual({ request: null, switch: null, last: null });
  });
});

describe('a package upgrade', () => {
  /** What the package manager does: other files in the package folder, then its script. */
  async function upgrade(release: FakeRelease): Promise<string> {
    rmSync(host.paths.packageDir, { recursive: true });
    writePayload(host.paths.packageDir, release);
    return (await stagePackage(host.paths)).result;
  }

  it('waits while members charge or the count is unknown, then switches (I2)', async () => {
    await running();
    host.setCharging(1);
    expect(await upgrade({ version: '1.1.0' })).toBe('waiting');
    await updater().pass();
    host.setCharging(null);
    await updater().pass();
    expect(await activeVersion()).toBe('1.0.0');
    expect(host.log()).toEqual(['start 1.0.0']);
    host.setCharging(0);
    await updater().pass();
    await answers('1.1.0');
    await updater().pass();
    expect((await readState(host.paths)).last).toMatchObject({
      version: '1.1.0',
      result: 'installed',
    });
  });

  it('keeps the old version able to start after its package files are gone', async () => {
    await running();
    host.setCharging(1);
    await upgrade({ version: '1.1.0' });
    stopService?.();
    await service;
    startService();
    await answers('1.0.0');
  });

  it('that is broken goes back and is not tried again by itself', async () => {
    await running();
    await upgrade({ version: '1.1.0', broken: true });
    await updater().pass();
    await watch(INSTALL_WINDOW_MS);
    await answers('1.0.0');
    await updater().pass();
    await updater().pass();
    expect(await activeVersion()).toBe('1.0.0');
    expect((await readState(host.paths)).last?.result).toBe('rolled back');
  });

  it('to an older or the same version changes nothing', async () => {
    await running();
    expect(await upgrade({ version: '0.9.0' })).toBe('older');
    expect(await upgrade({ version: '1.0.0' })).toBe('unchanged');
    await updater().pass();
    expect(await activeVersion()).toBe('1.0.0');
  });

  it('replaces a controller that is down at once', async () => {
    await stagePackage(host.paths);
    await upgrade({ version: '1.1.0' });
    await updater().pass();
    expect(await activeVersion()).toBe('1.1.0');
  });
});
