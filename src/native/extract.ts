// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFile } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { nodeBinary } from './paths.js';

const run = promisify(execFile);
const OUTPUT_MAX = 32 * 1024 * 1024;

/** The archive holds something a release never holds. */
export class ArchiveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ArchiveError';
  }
}

/** The tar of the operating system: GNU tar on Linux, bsdtar on macOS and Windows. */
export function tarCommand(platform: string = process.platform): string {
  if (platform === 'win32') {
    return join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'tar.exe');
  }
  return platform === 'darwin' ? '/usr/bin/tar' : '/bin/tar';
}

const env = { ...process.env, LC_ALL: 'C' };

/** Refuses an archive with anything but plain files and folders below it, before a byte is written. */
export async function checkEntries(archive: string): Promise<void> {
  const list = async (flags: string): Promise<string[]> => {
    const { stdout } = await run(tarCommand(), [flags, archive], { maxBuffer: OUTPUT_MAX, env });
    return stdout.split(/\r?\n/).filter((line) => line !== '');
  };
  for (const name of await list('-tzf')) {
    if (/^[/\\]|^[A-Za-z]:|\\/.test(name) || name.split('/').includes('..')) {
      throw new ArchiveError(`the archive names a path outside its folder: ${name.slice(0, 200)}`);
    }
  }
  for (const line of await list('-tvzf')) {
    if (!/^[-d]/.test(line)) throw new ArchiveError('the archive holds a link or a device');
  }
}

/** Checks and unpacks a release archive into a new folder. */
export async function extractArchive(archive: string, dir: string): Promise<void> {
  await checkEntries(archive);
  await mkdir(dir, { mode: 0o750 });
  await run(
    tarCommand(),
    ['-xzf', archive, '-C', dir, '--no-same-owner', '--no-same-permissions'],
    { maxBuffer: OUTPUT_MAX, env },
  );
}

/** Runs the native module check of a release with its own runtime: it starts on this host. */
export async function nativeCheck(dir: string): Promise<void> {
  await run(nodeBinary(dir), [join(dir, 'app', 'dist', 'lib', 'native-check.js')], {
    timeout: 60_000,
    env,
  });
}
