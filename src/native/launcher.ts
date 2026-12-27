// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { spawn, type ChildProcess } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { BOOTSTRAP_ENV } from '../lib/bootstrap.js';
import {
  EXIT_STORE_SCHEMA,
  PACKAGE_VERSION_ENV,
  SHUTDOWN_MESSAGE,
} from '../lib/launcher-protocol.js';
import type { Logger } from '../lib/logger.js';
import { nodeBinary, type NativePaths } from './paths.js';
import { isCompleteRelease, readActive, writeRefused, type Release } from './state-files.js';
import { StoreSnapshot } from './store-snapshot.js';

/** How often the launcher looks at the pointer. */
export const POINTER_POLL_MS = 2_000;
/** The controller closes its store and connections within this time, else it is killed. */
export const STOP_MS = 25_000;

export interface LauncherOptions {
  paths: NativePaths;
  storeFile: string;
  logger: Logger;
  /** Resolves when the service manager stops the service. */
  stopped: Promise<void>;
  pollMs?: number;
  stopMs?: number;
}

/** The version of a payload folder. */
export async function payloadVersion(dir: string): Promise<string> {
  const { version } = JSON.parse(await readFile(join(dir, 'app', 'package.json'), 'utf8')) as {
    version: string;
  };
  return version;
}

/**
 * The release the package brought, for a missing or refused pointer. Its copy below `releases/`
 * when there is one: the package's own folder changes under a running controller at an upgrade.
 */
async function packageRelease(paths: NativePaths): Promise<Release> {
  const version = await payloadVersion(paths.packageDir);
  const copy = { version, dir: join(paths.packageReleases, version) };
  return (await isCompleteRelease(paths, copy)) ? copy : { version, dir: paths.packageDir };
}

async function startRelease(paths: NativePaths, release: Release): Promise<ChildProcess> {
  const version = await payloadVersion(paths.packageDir).catch(() => '');
  return spawn(nodeBinary(release.dir), [join(release.dir, 'app', 'dist', 'main.js')], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      [BOOTSTRAP_ENV]: paths.bootstrap,
      [PACKAGE_VERSION_ENV]: version,
    },
  });
}

/**
 * Runs the active release once and resolves with the exit code of the service: the service
 * manager starts the launcher again after every end, so a crash, a Reset, a reboot and a new
 * pointer all come through here (section 8). It is the only thing that starts the controller.
 */
export async function launch(o: LauncherOptions): Promise<number> {
  const { paths, logger } = o;
  const snapshot = new StoreSnapshot(paths.data, o.storeFile);
  const active = await readActive(paths);
  if (active === null) logger.warn('no usable active release; the package release runs');
  let release: Release = active ?? (await packageRelease(paths));
  await snapshot.resume();
  if (active?.rollback === true) await snapshot.afterRollback(release.version);
  else {
    try {
      await snapshot.beforeStart(release.version);
    } catch (err) {
      const { previous } = active ?? {};
      if (previous === undefined || !(await isCompleteRelease(paths, previous))) throw err;
      // Without the copy the new version could not be undone (I3): the previous one goes on, and
      // the updater points back to it, which needs no restart.
      logger.error(
        { err, version: release.version },
        'store not copied; the previous version runs',
      );
      await tellUpdater(o, release, 'copy');
      release = previous;
    }
  }

  for (;;) {
    logger.info({ version: release.version, dir: release.dir }, 'starting the controller');
    const end = await runUntilEnd(o, release, active?.dir ?? null);
    // Only after a rollback is there a copy made by this very version; an older version the
    // operator chose finds none, and the store keeps everything since.
    if (end.code === EXIT_STORE_SCHEMA && (await snapshot.restore(release.version))) {
      logger.warn({ version: release.version }, 'the store of before the update is back');
      continue;
    }
    if (end.code === EXIT_STORE_SCHEMA) {
      logger.error({ version: release.version }, 'this version cannot read the store');
      await tellUpdater(o, release, 'schema');
    }
    return end.code;
  }
}

/** Says that waiting does not help. When this fails, the updater goes back at the end of its window. */
async function tellUpdater(
  o: LauncherOptions,
  release: Release,
  why: 'schema' | 'copy',
): Promise<void> {
  await writeRefused(o.paths, release, why).catch((err: unknown) => {
    o.logger.error({ err }, 'the updater was not told');
  });
}

/** Starts the controller and waits until it ends, the service stops or the pointer moves. */
async function runUntilEnd(
  o: LauncherOptions,
  release: Release,
  pointedAt: string | null,
): Promise<{ code: number }> {
  const { logger } = o;
  const child = await startRelease(o.paths, release);
  const exited = new Promise<{ code: number }>((resolve) => {
    child.once('error', (err) => {
      logger.fatal({ err }, 'the controller could not be started');
      resolve({ code: 1 });
    });
    // Ended by a signal: not a clean end.
    child.once('exit', (code) => {
      resolve({ code: code ?? 1 });
    });
  });
  let timer: NodeJS.Timeout | undefined;
  let known = pointedAt ?? release.dir;
  const moved = new Promise<string>((resolve) => {
    const look = async (): Promise<void> => {
      const next = await readActive(o.paths);
      // An unreadable pointer never stops a running controller, nor one that names what runs.
      if (next?.dir === release.dir) known = next.dir;
      if (next !== null && next.dir !== known) resolve(next.version);
      else timer = setTimeout(() => void look(), o.pollMs ?? POINTER_POLL_MS);
    };
    timer = setTimeout(() => void look(), o.pollMs ?? POINTER_POLL_MS);
  });
  try {
    const first = await Promise.race([
      exited,
      o.stopped.then(() => 'the service stops'),
      moved.then((version) => `version ${version} is active now`),
    ]);
    if (typeof first !== 'string') return first;
    logger.info({ reason: first }, 'stopping the controller');
    if (child.connected) child.send(SHUTDOWN_MESSAGE);
    const kill = setTimeout(() => {
      logger.error('the controller did not stop in time; killed');
      child.kill('SIGKILL');
    }, o.stopMs ?? STOP_MS);
    await exited;
    clearTimeout(kill);
    return { code: 0 };
  } finally {
    clearTimeout(timer);
  }
}
