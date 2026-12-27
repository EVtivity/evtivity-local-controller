// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { argon2Sync, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3-multiple-ciphers';

export interface NativeCheckResult {
  platform: string;
  node: string;
  sqlite: string;
  cipher: string;
  argon2id: boolean;
}

/**
 * The native module check of plan 7.10 and Task 2.1: the encrypted SQLite build loads, writes
 * and reads an encrypted file and refuses a wrong key, and argon2id runs. Throws on any failure.
 * Run in the image on each platform (`node dist/lib/native-check.js`, scripts/smoke.sh).
 */
export function runNativeCheck(dir = tmpdir()): NativeCheckResult {
  const work = mkdtempSync(join(dir, 'lc-native-'));
  try {
    const file = join(work, 'check.db');
    const key = randomBytes(32).toString('hex');
    const keyed = (k: string): Database.Database => {
      const db = new Database(file);
      db.pragma(`cipher='sqlcipher'`);
      db.pragma('legacy=4');
      db.pragma(`key="x'${k}'"`);
      return db;
    };
    const db = keyed(key);
    db.pragma('journal_mode = WAL');
    db.exec('CREATE TABLE t (v TEXT)');
    db.prepare('INSERT INTO t (v) VALUES (?)').run('ok');
    const sqlite = (db.prepare('SELECT sqlite_version() AS v').get() as { v: string }).v;
    const cipher = db.pragma('cipher', { simple: true }) as string;
    db.close();
    const again = keyed(key);
    const value = (again.prepare('SELECT v FROM t').get() as { v: string }).v;
    again.close();
    if (value !== 'ok') throw new Error('the encrypted store did not read back');
    const wrong = keyed(randomBytes(32).toString('hex'));
    let refused = false;
    try {
      wrong.prepare('SELECT count(*) FROM sqlite_master').get();
    } catch {
      refused = true;
    }
    wrong.close();
    if (!refused) throw new Error('a wrong key opened the encrypted store');
    const tag = argon2Sync('argon2id', {
      message: 'check',
      nonce: randomBytes(16),
      parallelism: 1,
      tagLength: 32,
      memory: 19456,
      passes: 2,
    });
    return {
      platform: `${process.platform}-${process.arch}`,
      node: process.version,
      sqlite,
      cipher,
      argon2id: tag.length === 32,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  console.log(JSON.stringify({ nativeCheck: 'PASS', ...runNativeCheck() }));
}
