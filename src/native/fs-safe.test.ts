// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  UnsafePathError,
  readJson,
  readPlainFile,
  renameSafe,
  requireFolder,
  writeAtomic,
} from './fs-safe.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-fs-'));
});
afterEach(() => {
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe('files another account may touch (I5, I6)', () => {
  it('reads plain files only: no link, no folder', async () => {
    writeFileSync(join(dir, 'target'), '{"a":1}');
    symlinkSync(join(dir, 'target'), join(dir, 'link'));
    symlinkSync(dir, join(dir, 'folder-link'));
    mkdirSync(join(dir, 'folder'));
    expect(await readJson(join(dir, 'target'))).toEqual({ a: 1 });
    expect(await readPlainFile(join(dir, 'none'))).toBeNull();
    for (const name of ['link', 'folder']) {
      await expect(readPlainFile(join(dir, name))).rejects.toThrow(UnsafePathError);
    }
    await expect(requireFolder(join(dir, 'folder-link'))).rejects.toThrow(UnsafePathError);
    await expect(requireFolder(join(dir, 'none'))).rejects.toThrow('missing');
  });

  it('replaces a link instead of writing through it, with the asked mode', async () => {
    writeFileSync(join(dir, 'outside'), 'keep');
    symlinkSync(join(dir, 'outside'), join(dir, 'file'));
    await writeAtomic(join(dir, 'file'), 'new', 0o644);
    expect(readFileSync(join(dir, 'outside'), 'utf8')).toBe('keep');
    expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('new');
    expect(statSync(join(dir, 'file')).mode & 0o777).toBe(0o644);
  });

  it('L5 a rename waits for a virus scanner on Windows only, and gives up in the end', async () => {
    const held = (times: number) => {
      let n = 0;
      return () =>
        ++n <= times
          ? Promise.reject(Object.assign(new Error('held'), { code: 'EPERM' }))
          : Promise.resolve();
    };
    const pause = (): Promise<void> => Promise.resolve();
    await renameSafe('a', 'b', { platform: 'win32', rename: held(5), pause });
    await expect(
      renameSafe('a', 'b', { platform: 'win32', rename: held(1000), pause }),
    ).rejects.toThrow('held');
    await expect(
      renameSafe('a', 'b', { platform: 'linux', rename: held(1), pause }),
    ).rejects.toThrow('held');
  });

  it('a failed write leaves the old file and no other', async () => {
    writeFileSync(join(dir, 'file'), 'old');
    chmodSync(dir, 0o500);
    await expect(writeAtomic(join(dir, 'file'), 'new')).rejects.toThrow();
    chmodSync(dir, 0o700);
    expect(readdirSync(dir)).toEqual(['file']);
    expect(readFileSync(join(dir, 'file'), 'utf8')).toBe('old');
  });
});
