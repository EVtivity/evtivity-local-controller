// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { lstat, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

/** A path that must be a plain file or folder is something else (a link, a device). */
export class UnsafePathError extends Error {
  constructor(path: string, what: string) {
    super(`${path} is ${what}; refused`);
    this.name = 'UnsafePathError';
  }
}

export function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

async function statOf(path: string): Promise<Stats | null> {
  try {
    return await lstat(path);
  } catch (err) {
    if (errorCode(err) === 'ENOENT') return null;
    throw err;
  }
}

/** Refuses a folder that is a link or missing: files below it would be somewhere else. */
export async function requireFolder(path: string): Promise<void> {
  const stat = await statOf(path);
  if (stat === null) throw new UnsafePathError(path, 'missing');
  if (!stat.isDirectory()) throw new UnsafePathError(path, 'not a folder');
}

/** The text of a plain file, or null when there is none. A link is refused, never followed. */
export async function readPlainFile(path: string): Promise<string | null> {
  const stat = await statOf(path);
  if (stat === null) return null;
  if (!stat.isFile()) throw new UnsafePathError(path, 'not a plain file');
  // O_NOFOLLOW (not on Windows): a link put there since the check fails here.
  return readFile(path, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW });
}

/** The JSON object of a plain file; null when it is missing or unreadable as JSON. */
export async function readJson(path: string): Promise<unknown> {
  const text = await readPlainFile(path);
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/** What Windows answers while another program, mostly a virus scanner, holds a file for a moment. */
const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_TRIES = 50;

/** Renames a file or folder. On Windows a held one is tried again for up to 10 seconds. */
export async function renameSafe(
  from: string,
  to: string,
  o: { platform?: string; rename?: typeof rename; pause?: () => Promise<unknown> } = {},
): Promise<void> {
  const tries = (o.platform ?? process.platform) === 'win32' ? RENAME_TRIES : 1;
  for (let n = 1; ; n++) {
    try {
      await (o.rename ?? rename)(from, to);
      return;
    } catch (err) {
      if (n >= tries || !HELD.has(errorCode(err) ?? '')) throw err;
      await (o.pause ?? (() => sleep(200)))();
    }
  }
}

export async function syncFolder(path: string): Promise<void> {
  // Windows cannot open a folder; NTFS journals the rename itself.
  if (process.platform === 'win32') return;
  const handle = await open(path, 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Replaces a file at once: a new file with a random name beside it (never an existing path),
 * flushed, then renamed over it. After a power loss the path holds the old or the new content,
 * never a part, and a link planted there is replaced, not followed.
 */
export async function writeAtomic(path: string, text: string, mode = 0o640): Promise<void> {
  const temp = join(dirname(path), `.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const handle = await open(temp, 'wx', mode);
    try {
      await handle.writeFile(text);
      // The mode of open() is cut by the process umask.
      if (process.platform !== 'win32') await handle.chmod(mode);
      // Written by root (setup, a package script): the services read it through the folder's owner.
      if (process.getuid?.() === 0) {
        const { uid, gid } = await lstat(dirname(path));
        await handle.chown(uid, gid);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    await renameSafe(temp, path);
  } catch (err) {
    await rm(temp, { force: true });
    throw err;
  }
  await syncFolder(dirname(path));
}

/** Flushes one file to the disk. */
export async function syncFile(file: string): Promise<void> {
  // Windows flushes only a handle that may write.
  const handle = await open(file, process.platform === 'win32' ? 'r+' : 'r');
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/** Flushes every file below `dir` to the disk. */
export async function syncTree(dir: string): Promise<void> {
  for (const entry of await readdir(dir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) await syncFile(join(entry.parentPath, entry.name));
  }
  await syncFolder(dir);
}
