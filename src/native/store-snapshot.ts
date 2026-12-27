// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { constants, existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, rm, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { z } from 'zod';
import { STORE_SET_ASIDE as SET_ASIDE } from '../lib/launcher-protocol.js';
import { migrationCopy } from '../store/migration-copy.js';
import { errorCode, readJson, renameSafe, syncFolder, syncTree, writeAtomic } from './fs-safe.js';

/**
 * The store copy of an update (I3). The launcher makes it: it runs as the controller's account and
 * starts before the controller, so the store is closed. A version that changes the store format
 * cannot be undone without it, since the previous version refuses the newer store.
 *
 * `launcher.json` beside the store is this module's file: the version that ran last, and the copy
 * made before that version first ran.
 */
const RECORD = 'launcher.json';
const SNAPSHOTS = 'store-snapshot-';

const recordSchema = z.strictObject({
  version: z.string(),
  /** The folder of the copy, and the version whose store it holds. */
  snapshot: z.strictObject({ dir: z.string(), from: z.string() }).nullable(),
  /**
   * Set while the copy is being put back: the folder the newer store goes to. A start in between
   * finishes that first.
   */
  restoring: z.string().startsWith(SET_ASIDE).optional(),
});

const SUFFIXES = ['', '-wal', '-shm'] as const;

export class StoreSnapshot {
  readonly #data: string;
  readonly #storeFile: string;
  readonly #now: () => number;

  constructor(data: string, storeFile: string, now = Date.now) {
    this.#data = data;
    this.#storeFile = storeFile;
    this.#now = now;
  }

  async #record(): Promise<z.infer<typeof recordSchema> | null> {
    const parsed = recordSchema.safeParse(await readJson(join(this.#data, RECORD)));
    return parsed.success ? parsed.data : null;
  }

  async #save(record: z.infer<typeof recordSchema>): Promise<void> {
    await writeAtomic(join(this.#data, RECORD), `${JSON.stringify(record)}\n`);
  }

  async #copy(from: string, to: string): Promise<void> {
    for (const suffix of SUFFIXES) {
      try {
        await copyFile(
          `${from}${suffix}`,
          `${to}${suffix}`,
          constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE,
        );
      } catch (err) {
        // The write-ahead files exist only after an unclean stop.
        if (suffix === '' || errorCode(err) !== 'ENOENT') throw err;
      }
    }
  }

  /**
   * Called before `version` starts. The first time this version runs, the store is copied and only
   * then the version is recorded: a power loss in between repeats the copy, and one after it never
   * copies a store the new version already changed over the good copy.
   */
  async beforeStart(version: string): Promise<void> {
    const record = await this.#record();
    if (record?.version === version) return;
    const exists = await stat(this.#storeFile).then(
      () => true,
      (err: unknown) => {
        if (errorCode(err) === 'ENOENT') return false;
        throw err;
      },
    );
    let snapshot: z.infer<typeof recordSchema>['snapshot'] = null;
    if (record !== null && exists) {
      const dir = join(this.#data, `${SNAPSHOTS}${record.version}`);
      const work = `${dir}.tmp`;
      await rm(work, { recursive: true, force: true });
      try {
        await mkdir(work, { mode: 0o700 });
        await this.#copy(this.#storeFile, join(work, basename(this.#storeFile)));
        await syncTree(work);
      } catch (err) {
        await rm(work, { recursive: true, force: true });
        throw err;
      }
      await rm(dir, { recursive: true, force: true });
      await renameSafe(work, dir);
      snapshot = { dir, from: record.version };
    }
    await this.#save({ version, snapshot });
    for (const name of await readdir(this.#data)) {
      const dir = join(this.#data, name);
      if (name.startsWith(SNAPSHOTS) && dir !== snapshot?.dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  }

  /**
   * A container whose image is older than the store: puts the copy back that the newer image made
   * before it changed the store. False when there is none, which is every downgrade but the one
   * right after the change: the copy goes once the newer image has run for a while.
   */
  async restoreMigrationCopy(schema: number): Promise<boolean> {
    const dir = migrationCopy(this.#data, schema);
    if (!existsSync(join(dir, basename(this.#storeFile)))) return false;
    const from = `schema ${String(schema)}`;
    await this.#save({ version: from, snapshot: { dir, from } });
    return this.restore(from);
  }

  /** The previous version runs again after a rollback: its copy stays until it is known to work. */
  async afterRollback(version: string): Promise<void> {
    const record = await this.#record();
    if (record !== null && record.version !== version) await this.#save({ ...record, version });
  }

  /**
   * Puts the copy back for `version`, whose start refused the store. False when there is no copy
   * from this version. The store of the newer version goes to a folder of its own, which nothing
   * here ever deletes or writes over: it may hold messages the CSMS has not got (I8).
   */
  async restore(version: string): Promise<boolean> {
    const record = await this.#record();
    if (record?.snapshot?.from !== version) return false;
    let aside = record.restoring;
    if (aside === undefined) {
      const stamp = new Date(this.#now()).toISOString().replace(/[:.]/g, '-');
      aside = `${SET_ASIDE}${stamp}`;
      // The clock may show a time it showed before.
      for (let n = 2; existsSync(join(this.#data, aside)); n++) {
        aside = `${SET_ASIDE}${stamp}-${String(n)}`;
      }
      await mkdir(join(this.#data, aside), { mode: 0o700 });
      try {
        await this.#save({ ...record, version, restoring: aside });
      } catch (err) {
        // A completely full disk: the service tries again, without one more empty folder each time.
        await rm(join(this.#data, aside), { recursive: true, force: true });
        throw err;
      }
    }
    await this.#finish(record.snapshot, aside, version);
    return true;
  }

  /**
   * Finishes a restore a power loss ended. Called before every start: the store may be missing
   * then, and the controller would begin a new one.
   */
  async resume(): Promise<void> {
    const record = await this.#record();
    if (record?.restoring !== undefined && record.snapshot !== null) {
      await this.#finish(record.snapshot, record.restoring, record.version);
    }
  }

  /**
   * Renames only: a full disk does not stop it (I3). The newer store moves out with its main file
   * last, so once that is in the other folder, everything at the store's place came from the copy.
   */
  async #finish(snapshot: { dir: string }, aside: string, version: string): Promise<void> {
    const name = basename(this.#storeFile);
    const moved = join(this.#data, aside, name);
    if (!existsSync(moved)) {
      for (const suffix of ['-wal', '-shm', '']) {
        await renameIfThere(`${this.#storeFile}${suffix}`, `${moved}${suffix}`);
      }
      await syncFolder(join(this.#data, aside));
    }
    for (const suffix of SUFFIXES) {
      await renameIfThere(`${join(snapshot.dir, name)}${suffix}`, `${this.#storeFile}${suffix}`);
    }
    // Never a start without a store: the controller would begin an empty one.
    if (!existsSync(this.#storeFile)) throw new Error('the store copy is gone');
    await syncFolder(this.#data);
    await this.#save({ version, snapshot: null });
    await rm(snapshot.dir, { recursive: true, force: true });
  }
}

async function renameIfThere(from: string, to: string): Promise<void> {
  await renameSafe(from, to).catch((err: unknown) => {
    if (errorCode(err) !== 'ENOENT') throw err;
  });
}
