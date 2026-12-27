// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import type { Database as Db } from 'better-sqlite3-multiple-ciphers';
import { StoreCopyError } from './errors.js';

/**
 * The copy of the store a container makes before it changes the store format, so that the image of
 * before can come back (safety spec 9, container). The new image makes it: it is the first one that
 * knows a change comes, no other program has the store open then, and it works whatever starts the
 * container. The folder is named by the format it holds, which is what the image of before asks for.
 * A package install does not use it: there the launcher copies the store.
 */
const PREFIX = 'store-snapshot-schema-';

export const migrationCopy = (dataDir: string, schema: number): string =>
  join(dataDir, `${PREFIX}${String(schema)}`);

/** Copies the closed-off store; throws, and nothing is migrated, when there is no room. */
export function copyBeforeMigration(db: Db, storeFile: string, schema: number): void {
  const dir = migrationCopy(dirname(storeFile), schema);
  const work = `${dir}.tmp`;
  try {
    // Everything into the main file: this process holds the store lock, so nobody else writes.
    db.pragma('wal_checkpoint(TRUNCATE)');
    rmSync(work, { recursive: true, force: true });
    mkdirSync(work, { mode: 0o700 });
    const copy = join(work, basename(storeFile));
    copyFileSync(storeFile, copy, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    sync(copy);
    // One copy at a time: a cut in between only makes it again, from a store not yet changed.
    dropMigrationCopies(dirname(storeFile), work);
    renameSync(work, dir);
    sync(dirname(storeFile));
  } catch (err) {
    try {
      rmSync(work, { recursive: true, force: true });
    } catch {
      // Removed at the next try.
    }
    throw new StoreCopyError(err instanceof Error ? err.message : String(err));
  }
}

function sync(path: string): void {
  const fd = openSync(path, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Once the version stays: an old copy must never come back, and it needs room. */
export function dropMigrationCopies(dataDir: string, except?: string): void {
  if (!existsSync(dataDir)) return;
  for (const name of readdirSync(dataDir)) {
    const dir = join(dataDir, name);
    if (name.startsWith(PREFIX) && dir !== except) rmSync(dir, { recursive: true, force: true });
  }
}
