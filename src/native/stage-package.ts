// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { constants } from 'node:fs';
import { copyFile, link, mkdir, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { compareVersions } from '../firmware/native-location.js';
import { renameSafe, syncTree } from './fs-safe.js';
import { payloadVersion } from './launcher.js';
import type { NativePaths } from './paths.js';
import {
  isCompleteRelease,
  markComplete,
  pruneReleases,
  readActive,
  readState,
  writeActive,
  writeStage,
  type Release,
} from './state-files.js';

export type StageResult = 'active' | 'waiting' | 'unchanged' | 'older';

/**
 * Copies a folder tree, as hard links where the file system allows (no second copy on the disk).
 * Not on Windows: this very program runs from the tree, and Windows opens no link of a running
 * program for the flush that follows. The programs the installer moved aside there stay behind.
 */
async function copyTree(from: string, to: string, windows: boolean): Promise<void> {
  await mkdir(to, { mode: 0o755 });
  for (const entry of await readdir(from, { withFileTypes: true })) {
    const [source, target] = [join(from, entry.name), join(to, entry.name)];
    const copy = (): Promise<void> =>
      copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    if (entry.isDirectory()) await copyTree(source, target, windows);
    else if (!entry.isFile()) continue;
    else if (!windows) await link(source, target).catch(copy);
    else if (!/^old-.*\.exe$/.test(entry.name)) await copy();
  }
}

/**
 * Called by the package scripts after an install or upgrade. Copies the package's payload to a
 * release folder no package owns, since the next upgrade deletes the files of this one while it
 * may still run. A first install becomes active at once; an upgrade waits for the updater, which
 * switches it when no member charges (I2).
 */
export async function stagePackage(
  paths: NativePaths,
  platform: string = process.platform,
): Promise<{ version: string; result: StageResult }> {
  const version = await payloadVersion(paths.packageDir);
  const release: Release = { version, dir: join(paths.packageReleases, version) };
  await mkdir(paths.packageReleases, { recursive: true, mode: 0o755 });
  if (!(await isCompleteRelease(paths, release))) {
    const work = join(paths.packageReleases, `.${version}`);
    await rm(work, { recursive: true, force: true });
    await copyTree(paths.packageDir, work, platform === 'win32');
    await syncTree(work);
    await markComplete(work, 'package');
    await rm(release.dir, { recursive: true, force: true });
    await renameSafe(work, release.dir);
  }

  const active = await readActive(paths);
  const { switch: running } = await readState(paths);
  let result: StageResult;
  if (active === null) {
    await writeActive(paths, release);
    result = 'active';
  } else {
    const order = compareVersions(version, active.version);
    result = order > 0 ? 'waiting' : order === 0 ? 'unchanged' : 'older';
    if (result === 'waiting') await writeStage(paths, release);
  }
  // Root owns this folder, so the updater cannot tidy it.
  await pruneReleases(paths.packageReleases, [
    release,
    active ?? undefined,
    active?.previous,
    running?.target,
    running?.previous,
  ]);
  return { version, result };
}
