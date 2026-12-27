// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fileProblem, folderProblem } from './file-problem.js';

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-file-'));
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('why a file or folder cannot be used', () => {
  it('names the container user for a refused permission, and only then', () => {
    const code = (value: string): Error => Object.assign(new Error('raw'), { code: value });
    expect(fileProblem(code('EACCES'), 'read')).toBe(
      'permission denied. The container runs as uid 1000, and that user must be able to read it',
    );
    expect(fileProblem(code('ENOENT'), 'read')).toBe('it does not exist');
    expect(fileProblem(code('EISDIR'), 'read')).toBe('it is a folder, not a file');
    expect(fileProblem(code('EROFS'), 'write to')).toBe('it is mounted read-only');
    expect(fileProblem(code('EIO'), 'read')).toBe('EIO');
    expect(fileProblem(new Error('raw'), 'read')).toBe('raw');
  });

  it('accepts a writable folder and refuses a missing one, a file and one without write access', () => {
    expect(folderProblem(dir)).toBeNull();
    expect(folderProblem(join(dir, 'none'))).toBe('it does not exist');
    writeFileSync(join(dir, 'file'), '');
    expect(folderProblem(join(dir, 'file'))).toBe('it is not a folder');
    const locked = join(dir, 'locked');
    mkdirSync(locked);
    chmodSync(locked, 0o555);
    expect(folderProblem(locked)).toBe(
      'permission denied. The container runs as uid 1000, and that user must be able to write to it',
    );
  });
});
