// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import {
  chmodSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { limitLog } from './log-limit.js';

it('a log that is too large starts over while its writer keeps it open', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lc-log-'));
  const file = join(dir, 'x.log');
  const fd = openSync(file, 'a');
  try {
    writeSync(fd, 'first\n');
    await limitLog(file, 100);
    expect(readFileSync(file, 'utf8')).toBe('first\n');
    writeSync(fd, 'x'.repeat(200));
    await limitLog(file, 100);
    writeSync(fd, 'after\n');
    expect(readFileSync(file, 'utf8')).toBe('after\n');
    expect(readFileSync(`${file}.1`, 'utf8')).toHaveLength(206);
  } finally {
    closeSync(fd);
    rmSync(dir, { recursive: true, force: true });
  }
});

it('is cut in a folder that takes no new file, with and without its earlier part', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lc-log-'));
  const file = join(dir, 'x.log');
  try {
    writeFileSync(file, 'x'.repeat(200));
    chmodSync(dir, 0o500);
    await expect(limitLog(file, 100)).rejects.toThrow('EACCES');
    expect(readFileSync(file, 'utf8')).toBe('');
    // As the macOS package leaves it.
    chmodSync(dir, 0o700);
    writeFileSync(`${file}.1`, '');
    chmodSync(dir, 0o500);
    writeFileSync(file, 'y'.repeat(200));
    await limitLog(file, 100);
    expect([readFileSync(file, 'utf8'), readFileSync(`${file}.1`, 'utf8').length]).toEqual([
      '',
      200,
    ]);
  } finally {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
});
