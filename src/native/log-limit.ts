// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { copyFile, stat, truncate } from 'node:fs/promises';

const MAX_BYTES = 20 * 1024 * 1024;
const CHECK_MS = 60_000;

/** Keeps one earlier part beside the log and empties the log once it is too large. */
export async function limitLog(file: string, maxBytes = MAX_BYTES): Promise<void> {
  if ((await stat(file)).size <= maxBytes) return;
  try {
    await copyFile(file, `${file}.1`);
  } finally {
    // Also without the copy: a log that is never cut fills the disk.
    await truncate(file);
  }
}

/**
 * macOS only: launchd opens a service's log once and appends to it for the life of the service, so
 * newsyslog, which renames files, would send the lines to a file that is gone. Linux has the
 * journal with its own limit, and on Windows the service wrapper keeps 7 files of 10 MB.
 */
export function watchLog(name: string): void {
  if (process.platform !== 'darwin' || process.env['LC_NATIVE_PREFIX']) return;
  const file = `/Library/Logs/EVtivity/${name}.log`;
  setInterval(() => {
    limitLog(file).catch((err: unknown) => {
      console.error(`${file} not limited: ${String(err)}`);
    });
  }, CHECK_MS).unref();
}
