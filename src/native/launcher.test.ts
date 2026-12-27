// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { memoryLogger } from '../testing/fakes.js';
import { fakeHost, writePayload } from '../testing/native-release.js';
import { launch } from './launcher.js';
import { LOCK_STALE_MS, takeLock } from './lock.js';
import { stagePackage } from './stage-package.js';
import { readRefused } from './state-files.js';
import { StoreSnapshot } from './store-snapshot.js';

const never = new Promise<void>(() => undefined);

describe('the launcher (I1, I3, I5)', () => {
  let host: ReturnType<typeof fakeHost>;
  const release = { version: '1.0.0' };
  beforeEach(() => {
    host = fakeHost({ healthPort: 1, releaseBaseUrl: 'https://x.example', release });
  });
  afterEach(() => {
    rmSync(host.prefix, { recursive: true, force: true });
  });

  /** A release whose controller only says that it ran and ends with `code`. */
  function addRelease(root: string, version: string, code: number, complete = true): string {
    const dir = join(root, version);
    writePayload(dir, { version });
    writeFileSync(
      join(dir, 'app', 'dist', 'main.js'),
      `import { appendFileSync } from 'node:fs';
       appendFileSync(${JSON.stringify(join(host.prefix, 'log'))}, 'ran ${version}\\n');
       process.exit(${String(code)});`,
    );
    if (complete) writeFileSync(join(dir, '.complete'), 'x\n');
    return dir;
  }
  const point = (value: unknown): void => {
    writeFileSync(join(host.paths.updater, 'active.json'), JSON.stringify(value));
  };
  const run = (): Promise<number> =>
    launch({
      paths: host.paths,
      storeFile: join(host.paths.data, 'lc.db'),
      logger: memoryLogger().logger,
      stopped: never,
    });

  it('ends with the exit code of the controller', async () => {
    for (const [version, code] of [
      ['1.1.0', 0],
      ['1.2.0', 3],
    ] as const) {
      point({ version, dir: addRelease(host.paths.releases, version, code) });
      expect(await run()).toBe(code);
      expect(host.log()).toContain(`ran ${version}`);
    }
  });

  it.each([
    [
      'a folder outside the two release roots',
      () => addRelease(join(host.prefix, 'evil'), '6.6.6', 0),
    ],
    ['a folder without the marker', () => addRelease(host.paths.releases, '6.6.6', 0, false)],
    [
      'a folder below a release folder',
      () => join(addRelease(host.paths.releases, '6.6.6', 0), '..', '6.6.6', 'app'),
    ],
  ])('refuses %s and runs the package release', async (_what, make) => {
    addRelease(host.paths.packageReleases, '1.0.0', 0);
    point({ version: '6.6.6', dir: make() });
    expect(await run()).toBe(0);
    expect(host.log()).toEqual(['ran 1.0.0']);
  });

  it('starts the previous version when the store cannot be copied (full disk)', async () => {
    const previous = { version: '1.0.0', dir: addRelease(host.paths.packageReleases, '1.0.0', 0) };
    writeFileSync(join(host.paths.data, 'lc.db'), 'store');
    point(previous);
    await run();
    point({ version: '1.1.0', dir: addRelease(host.paths.releases, '1.1.0', 0), previous });
    // A folder that takes no new file stands for a full disk.
    chmodSync(host.paths.data, 0o500);
    try {
      expect(await run()).toBe(0);
    } finally {
      chmodSync(host.paths.data, 0o700);
    }
    expect(host.log()).toEqual(['ran 1.0.0', 'ran 1.0.0']);
    // The updater hears why, so it does not wait for its window.
    expect(await readRefused(host.paths)).toEqual({
      dir: join(host.paths.releases, '1.1.0'),
      why: 'copy',
    });
  });

  it('L2 goes on without a restart when the pointer comes back to what runs', async () => {
    const live = (version: string, root: string): { version: string; dir: string } => {
      const dir = addRelease(root, version, 0);
      writeFileSync(
        join(dir, 'app', 'dist', 'main.js'),
        `import { appendFileSync } from 'node:fs';
         appendFileSync(${JSON.stringify(join(host.prefix, 'log'))}, 'ran ${version}\\n');
         process.on('message', () => process.exit(0));
         setInterval(() => undefined, 1000);`,
      );
      return { version, dir };
    };
    const previous = live('1.0.0', host.paths.packageReleases);
    const next = live('1.1.0', host.paths.releases);
    writeFileSync(join(host.paths.data, 'lc.db'), 'store');
    writeFileSync(
      join(host.paths.data, 'launcher.json'),
      JSON.stringify({ version: '1.0.0', snapshot: null }),
    );
    point({ ...next, previous });
    chmodSync(host.paths.data, 0o500);
    let ended = false;
    try {
      const end = launch({
        paths: host.paths,
        storeFile: join(host.paths.data, 'lc.db'),
        logger: memoryLogger().logger,
        stopped: never,
        pollMs: 5,
      }).then(() => (ended = true));
      while (host.log().length === 0) await new Promise((r) => setTimeout(r, 10));
      point({ ...previous, rollback: true });
      await new Promise((r) => setTimeout(r, 100));
      expect([ended, host.log()]).toEqual([false, ['ran 1.0.0']]);
      // A later switch still stops it.
      point({ ...next, previous });
      await end;
      expect(host.log()).toEqual(['ran 1.0.0']);
    } finally {
      chmodSync(host.paths.data, 0o700);
    }
  });

  it('H1 on Windows copies the running program instead of linking it, without the old ones', async () => {
    const node = join(host.paths.packageDir, 'node');
    writeFileSync(join(node, 'old-123.exe'), 'moved aside');
    await stagePackage(host.paths, 'win32');
    const copy = join(host.paths.packageReleases, '1.0.0', 'node');
    expect(readdirSync(copy)).toEqual(['bin']);
    expect(statSync(join(copy, 'bin', 'node')).ino).not.toBe(
      statSync(join(node, 'bin', 'node')).ino,
    );
  });

  it('kills a controller that does not stop in time', async () => {
    const dir = addRelease(host.paths.releases, '1.1.0', 0);
    writeFileSync(
      join(dir, 'app', 'dist', 'main.js'),
      `import { writeFileSync } from 'node:fs';
       process.on('message', () => undefined);
       setInterval(() => undefined, 1000);
       writeFileSync(${JSON.stringify(join(host.prefix, 'up'))}, '');`,
    );
    point({ version: '1.1.0', dir });
    let stop = (): void => undefined;
    const stopped = new Promise<void>((resolve) => (stop = resolve));
    const end = launch({
      paths: host.paths,
      storeFile: join(host.paths.data, 'lc.db'),
      logger: memoryLogger().logger,
      stopped,
      stopMs: 50,
    });
    while (!existsSync(join(host.prefix, 'up'))) await new Promise((r) => setTimeout(r, 10));
    stop();
    expect(await end).toBe(0);
  });

  it('a first install is active at once and lives outside the package folder', async () => {
    expect(await stagePackage(host.paths)).toEqual({ version: '1.0.0', result: 'active' });
    rmSync(host.paths.packageDir, { recursive: true });
    expect(readdirSync(join(host.paths.packageReleases, '1.0.0')).sort()).toEqual([
      '.complete',
      'app',
      'node',
    ]);
  });
});

describe('the store copy', () => {
  let dir: string;
  let store: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'lc-snap-'));
    store = join(dir, 'lc.db');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const read = (file: string): string => readFileSync(join(dir, file), 'utf8');

  const ASIDE = 'store-set-aside-1970-01-01T00-00-00-000Z';

  /** Version 2 ran and changed the store; version 1 is active again. */
  async function changed(): Promise<StoreSnapshot> {
    const snapshot = new StoreSnapshot(dir, store, () => 0);
    await snapshot.beforeStart('1');
    writeFileSync(store, 'one');
    writeFileSync(`${store}-wal`, 'one-wal');
    await snapshot.beforeStart('2');
    writeFileSync(store, 'two');
    writeFileSync(`${store}-wal`, 'two-wal');
    writeFileSync(`${store}-shm`, 'two-shm');
    await snapshot.afterRollback('1');
    return snapshot;
  }

  const asides = (): string[] => readdirSync(dir).filter((n) => n.startsWith('store-set-aside-'));

  it('comes back with its write-ahead file, once, and the changed store is kept', async () => {
    const snapshot = await changed();
    expect(await snapshot.restore('3')).toBe(false);
    expect(await snapshot.restore('1')).toBe(true);
    expect([read('lc.db'), read('lc.db-wal')]).toEqual(['one', 'one-wal']);
    expect(existsSync(`${store}-shm`)).toBe(false);
    expect(asides()).toEqual([ASIDE]);
    expect(read(`${ASIDE}/lc.db`)).toBe('two');
    expect(read(`${ASIDE}/lc.db-wal`)).toBe('two-wal');
    writeFileSync(store, 'one, later');
    expect(await snapshot.restore('1')).toBe(false);
    expect(read('lc.db')).toBe('one, later');
  });

  it('I8 a second way back leaves the first store set aside alone, also at the same time of day', async () => {
    await (await changed()).restore('1');
    await (await changed()).restore('1');
    expect(asides()).toEqual([ASIDE, `${ASIDE}-2`]);
    expect(read(`${ASIDE}/lc.db`)).toBe('two');
  });

  it('L3 comes back by a rename: the disk needs no room for a third store', async () => {
    const snapshot = await changed();
    const { ino } = statSync(join(dir, 'store-snapshot-1', 'lc.db'));
    await snapshot.restore('1');
    expect(statSync(store).ino).toBe(ino);
  });

  const aside = (name: string): string => join(dir, ASIDE, name);
  const copied = (name: string): string => join(dir, 'store-snapshot-1', name);
  const moveOut = (): void => {
    for (const s of ['-wal', '-shm', '']) renameSync(`${store}${s}`, aside(`lc.db${s}`));
  };
  /** The disk as a power loss leaves it after each step of putting the copy back. */
  it.each([
    ['before anything moved', () => undefined],
    [
      'with the write-ahead files moved',
      () => {
        renameSync(`${store}-wal`, aside('lc.db-wal'));
      },
    ],
    ['with the store moved and nothing back', moveOut],
    [
      'with a part of the copy back',
      () => {
        moveOut();
        renameSync(copied('lc.db'), store);
      },
    ],
    [
      'with the whole copy back',
      () => {
        moveOut();
        for (const s of ['', '-wal']) renameSync(copied(`lc.db${s}`), `${store}${s}`);
      },
    ],
  ])('a power loss %s: the next start finishes it', async (_when, damage) => {
    await changed();
    mkdirSync(join(dir, ASIDE));
    writeFileSync(
      join(dir, 'launcher.json'),
      JSON.stringify({ ...(JSON.parse(read('launcher.json')) as object), restoring: ASIDE }),
    );
    damage();
    await new StoreSnapshot(dir, store).resume();
    expect([read('lc.db'), read('lc.db-wal')]).toEqual(['one', 'one-wal']);
    expect(read(`${ASIDE}/lc.db`)).toBe('two');
    // Finished: another start leaves the store alone.
    writeFileSync(store, 'one, later');
    await new StoreSnapshot(dir, store).resume();
    expect(read('lc.db')).toBe('one, later');
  });

  it('R1 leaves no folder behind when the disk takes not one more file', async () => {
    await changed();
    // The record cannot be saved: while the way back begins, a folder takes its place.
    const snapshot = new StoreSnapshot(dir, store, () => {
      rmSync(join(dir, 'launcher.json'));
      mkdirSync(join(dir, 'launcher.json', 'x'), { recursive: true });
      return 0;
    });
    await expect(snapshot.restore('1')).rejects.toThrow();
    expect(asides()).toEqual([]);
    expect(read('lc.db')).toBe('two');
  });

  it('never starts without a store when the copy is gone', async () => {
    const snapshot = await changed();
    rmSync(join(dir, 'store-snapshot-1'), { recursive: true });
    await expect(snapshot.restore('1')).rejects.toThrow('the store copy is gone');
    expect(read(`${ASIDE}/lc.db`)).toBe('two');
  });

  it('is replaced by the copy of the next update', async () => {
    const snapshot = new StoreSnapshot(dir, store);
    for (const version of ['1', '2', '3']) {
      await snapshot.beforeStart(version);
      writeFileSync(store, `store of ${version}`);
    }
    expect(readdirSync(dir).filter((n) => n.startsWith('store-snapshot'))).toEqual([
      'store-snapshot-2',
    ]);
    expect(read('store-snapshot-2/lc.db')).toBe('store of 2');
  });
});

describe('one updater per host (I4)', () => {
  it('a second one gets no lock until the first ends or stops touching it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-lock-'));
    try {
      const release = await takeLock(dir);
      expect(release).not.toBeNull();
      expect(await takeLock(dir)).toBeNull();
      release?.();
      const left = await takeLock(dir);
      expect(left).not.toBeNull();
      // The holder is gone without a word (a power loss).
      const later = await takeLock(dir, () => Date.now() + LOCK_STALE_MS + 1_000);
      expect(later).not.toBeNull();
      later?.();
      left?.();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
