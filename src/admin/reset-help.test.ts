// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resetCommands } from './reset-help.js';
import { takeResetRequest } from './reset-request.js';

describe('resetCommands', () => {
  const at = { storeFolder: '/data', codeFile: '/data/admin-first-run-code' };

  it('names the command of a package', () => {
    expect(resetCommands({ ...at, native: true, platform: 'linux' })).toEqual([
      'sudo evtivity-lc reset-password',
    ]);
    expect(resetCommands({ ...at, native: true, platform: 'win32' })[0]).toMatch(
      /^cmd \/c "%ProgramFiles%.*evtivity-lc\.cmd" reset-password$/,
    );
  });

  it('names the commands of a container, with its own folders', () => {
    expect(resetCommands({ ...at, native: false, platform: 'linux' })).toEqual([
      'docker exec local-controller touch /data/admin-reset',
      'docker restart local-controller',
      'docker exec local-controller cat /data/admin-first-run-code',
    ]);
  });
});

describe('takeResetRequest', () => {
  it('takes a request once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lc-request-'));
    try {
      expect(await takeResetRequest(dir)).toBe(false);
      writeFileSync(join(dir, 'admin-reset'), '');
      expect(await takeResetRequest(dir)).toBe(true);
      expect(await takeResetRequest(dir)).toBe(false);
      // What cannot be removed never resets at every start.
      mkdirSync(join(dir, 'admin-reset'));
      await expect(takeResetRequest(dir)).rejects.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
