// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { existsSync } from 'node:fs';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';
import { ADMIN_ACCOUNT_KEY } from '../admin/auth.js';
import { loadBootstrap } from '../lib/bootstrap.js';
import { loadKeys } from '../lib/keys.js';
import type { NativePaths } from './paths.js';

/**
 * Whether the admin page of this controller ever had an account: its row stays in the store after a
 * password reset. Without a store the controller never got that far. A store that cannot be read
 * counts as used, since a setup would put it aside.
 */
export async function hadAdminAccount(paths: NativePaths): Promise<boolean> {
  let work: string | undefined;
  try {
    const bootstrap = await loadBootstrap(paths.bootstrap);
    if (!existsSync(bootstrap.storeFile)) return false;
    if (bootstrap.keys.provider === 'file') bootstrap.keys.passphraseFile = paths.passphraseFile;
    const { storeKey } = await loadKeys(bootstrap);
    // A copy: the controller may run. The log first, so what leaves it meanwhile is in the store.
    work = await mkdtemp(join(tmpdir(), 'lc-store-'));
    const copy = join(work, 'lc.db');
    if (existsSync(`${bootstrap.storeFile}-wal`)) {
      await copyFile(`${bootstrap.storeFile}-wal`, `${copy}-wal`);
    }
    await copyFile(bootstrap.storeFile, copy);
    const db = new Database(copy);
    try {
      db.pragma(`cipher='sqlcipher'`);
      db.pragma('legacy=4');
      db.pragma(`key="x'${storeKey.toString('hex')}'"`);
      return db.prepare('SELECT 1 FROM config WHERE key = ?').get(ADMIN_ACCOUNT_KEY) !== undefined;
    } finally {
      db.close();
    }
  } catch {
    return true;
  } finally {
    if (work !== undefined) await rm(work, { recursive: true, force: true });
  }
}
