// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openSetupLog } from './setup-log.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-log-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
const file = (): string => join(dir, 'setup.log');
const at = new Date(0);

describe('the log of the setup', () => {
  it('starts anew each time', () => {
    for (const text of ['first', 'second']) {
      const log = openSetupLog(dir, at);
      log.line(text);
      log.close();
    }
    expect(readFileSync(file(), 'utf8')).toBe('1970-01-01T00:00:00.000Z\nsecond\n');
  });

  it('never writes through a link, neither at the start nor later', () => {
    const other = join(dir, 'other');
    writeFileSync(other, 'untouched');
    symlinkSync(other, file());
    const log = openSetupLog(dir, at);
    log.line('one');
    expect(lstatSync(file()).isFile()).toBe(true);
    // Another file at the same path does not get the next line.
    renameSync(file(), join(dir, 'moved'));
    symlinkSync(other, file());
    log.line('two');
    log.close();
    expect(readFileSync(other, 'utf8')).toBe('untouched');
    expect(readFileSync(join(dir, 'moved'), 'utf8')).toContain('two');
  });
});
