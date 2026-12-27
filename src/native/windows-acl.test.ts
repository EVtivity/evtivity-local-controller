// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { describe, expect, it } from 'vitest';
import { nativePaths } from './paths.js';
import { secureWindowsFolders } from './windows-acl.js';

describe('the rights of the Windows state folders', () => {
  const env = { ProgramFiles: 'C:\\Program Files', ProgramData: 'C:\\ProgramData' };
  const base = 'C:\\ProgramData\\EVtivity\\Local Controller';

  it('cuts inheritance and names only the accounts that need a folder', async () => {
    const calls: string[][] = [];
    await secureWindowsFolders(nativePaths('win32', env), (command, args) => {
      calls.push([command, ...args]);
      return Promise.resolve('');
    });
    const icacls = expect.stringMatching(/^[A-Z]:\\Windows\\System32\\icacls\.exe$/) as string;
    const call = (folder: string, ...accounts: string[]) => [
      icacls,
      `${base}${folder}`,
      '/inheritance:r',
      '/grant:r',
      '*S-1-5-18:(OI)(CI)F',
      '*S-1-5-32-544:(OI)(CI)F',
      ...accounts,
      '/Q',
    ];
    expect(calls).toEqual([
      [icacls, base, '/setowner', '*S-1-5-32-544', '/T', '/Q'],
      [icacls, base, '/reset', '/T', '/Q'],
      call(''),
      call(
        '\\config',
        'NT SERVICE\\EvtivityLc:(OI)(CI)RX',
        'NT SERVICE\\EvtivityLcUpdater:(OI)(CI)RX',
      ),
      call('\\data', 'NT SERVICE\\EvtivityLc:(OI)(CI)M'),
      call(
        '\\updater',
        'NT SERVICE\\EvtivityLcUpdater:(OI)(CI)M',
        'NT SERVICE\\EvtivityLc:(OI)(CI)RX',
      ),
      call(
        '\\updates',
        'NT SERVICE\\EvtivityLc:(OI)(CI)M',
        'NT SERVICE\\EvtivityLcUpdater:(OI)(CI)M',
      ),
      call('\\logs', 'NT SERVICE\\EvtivityLc:(OI)(CI)M', 'NT SERVICE\\EvtivityLcUpdater:(OI)(CI)M'),
    ]);
  });

  it('fails when one folder keeps its rights', async () => {
    let count = 0;
    await expect(
      secureWindowsFolders(nativePaths('win32', env), () =>
        ++count === 3 ? Promise.reject(new Error('access denied')) : Promise.resolve(''),
      ),
    ).rejects.toThrow('access denied');
  });
});
