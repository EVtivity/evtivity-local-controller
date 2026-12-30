// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { closeSync, mkdirSync, openSync, rmSync, writeSync } from 'node:fs';
import { join } from 'node:path';

export interface SetupLog {
  line(text: string): void;
  close(): void;
}

/**
 * A new log of this setup in the folder of the package, for the Windows installer: a silent one
 * shows nothing. Only administrators write to that folder, unlike to ProgramData before the first
 * installation, so nobody can put a link there. The old log goes first, and the file stays open.
 * Whoever calls it writes no setup code, password or key.
 */
export function openSetupLog(root: string, now: Date = new Date()): SetupLog {
  mkdirSync(root, { recursive: true });
  const file = join(root, 'setup.log');
  rmSync(file, { force: true });
  const fd = openSync(file, 'wx', 0o600);
  const line = (text: string): void => {
    writeSync(fd, `${text}\n`);
  };
  line(now.toISOString());
  return {
    line,
    close: () => {
      closeSync(fd);
    },
  };
}
