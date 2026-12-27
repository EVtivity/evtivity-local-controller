// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { errorCode } from './fs-safe.js';

export const LOCK_REFRESH_MS = 10_000;
export const LOCK_STALE_MS = 60_000;

/**
 * One updater per host (I4). The lock is a file its holder touches every 10 seconds; one that was
 * not touched for a minute belongs to a process that ended (a power loss, a kill). Process ids are
 * not used: after a reboot the old id may belong to something else.
 */
export async function takeLock(folder: string, now = Date.now): Promise<(() => void) | null> {
  const file = join(folder, 'updater.lock');
  const token = randomUUID();
  const create = (): Promise<boolean> =>
    writeFile(file, token, { flag: 'wx' }).then(
      () => true,
      (err: unknown) => {
        if (errorCode(err) === 'EEXIST') return false;
        throw err;
      },
    );
  if (!(await create())) {
    const age = await stat(file).then(
      (s) => Math.abs(now() - s.mtimeMs),
      () => Infinity,
    );
    if (age < LOCK_STALE_MS) return null;
    // Renamed first: of two processes that both see an old lock, one takes it away.
    const old = `${file}.${token}`;
    await rename(file, old).catch(() => undefined);
    await rm(old, { force: true });
    if (!(await create())) return null;
  }
  const timer = setInterval(() => {
    const at = new Date(now());
    utimes(file, at, at).catch(() => undefined);
  }, LOCK_REFRESH_MS);
  timer.unref();
  if ((await readFile(file, 'utf8')) !== token) {
    clearInterval(timer);
    return null;
  }
  return () => {
    clearInterval(timer);
    rmSync(file, { force: true });
  };
}
