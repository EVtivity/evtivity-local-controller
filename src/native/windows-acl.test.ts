// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// What the script does with real folders: packaging/windows/state-folders-test.ps1, on Windows.

import { describe, expect, it } from 'vitest';
import { nativePaths } from './paths.js';
import { SetupError } from './setup.js';
import { secureWindowsFolders, serviceSid } from './windows-acl.js';

const paths = nativePaths('win32', {
  ProgramFiles: 'C:\\Program Files',
  ProgramData: "C:\\Program'Data",
});
const answers = (text: string): Promise<void> =>
  secureWindowsFolders(paths, () => Promise.resolve(text));

describe('the Windows state folders', () => {
  it('knows the accounts of services by their names', () => {
    // Documented by Microsoft for NT SERVICE\TrustedInstaller.
    expect(serviceSid('TrustedInstaller')).toBe(
      'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464',
    );
  });

  it('runs the script of the package with the state folder and both services', async () => {
    const calls: string[][] = [];
    await secureWindowsFolders(paths, (command, args, timeoutMs) => {
      calls.push([command, ...args]);
      expect(timeoutMs).toBe(600_000);
      return Promise.resolve('DONE\r\n');
    });
    expect(calls).toHaveLength(1);
    const [powershell, ...args] = calls[0] ?? [];
    expect(powershell).toMatch(/\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
    expect(args.at(-1)).toBe(
      "& ([ScriptBlock]::Create([IO.File]::ReadAllText('C:\\Program Files\\EVtivity\\Local Controller\\bin\\state-folders.ps1'))) " +
        "-State 'C:\\Program''Data\\EVtivity\\Local Controller' " +
        `-Controller '${serviceSid('EvtivityLc')}' -Updater '${serviceSid('EvtivityLcUpdater')}'`,
    );
  });

  it('stops and names the folder somebody else may have made', async () => {
    const refused = answers('REFUSED C:\\ProgramData\\EVtivity|is a link to another place\r\n');
    await expect(refused).rejects.toThrow(SetupError);
    await expect(refused).rejects.toThrow(
      /^C:\\ProgramData\\EVtivity is a link to another place\. .*must look at it and remove it/,
    );
  });

  it('never says to remove a file where a controller was installed before', async () => {
    const file = 'C:\\ProgramData\\EVtivity\\Local Controller\\data\\lc.db';
    const text = async (why: string): Promise<string> =>
      answers(`KEEP\r\nREFUSED ${file}|${why}\r\n`).then(
        () => '',
        (err: unknown) => (err as Error).message,
      );
    for (const why of ['does not belong to the administrators', 'cannot be checked (denied)']) {
      expect(await text(why)).toContain(
        `icacls "${file}" /setowner *S-1-5-32-544, then run the installer again.`,
      );
      expect(await text(why)).toContain('delete nothing');
      expect(await text(why)).not.toContain('remove');
    }
    for (const why of [
      'is a link to another place',
      'leads to another place',
      'is the same file as another one',
    ]) {
      expect(await text(why)).toContain('put the real file or folder in its place, then run');
      expect(await text(why)).not.toMatch(/remove|icacls/);
    }
  });

  it('prints no command with a name that a command line would run', async () => {
    for (const name of ['$(x)', '`x`', "it's", '\u201cx\u201d', 'a&b', '%x%']) {
      const file = `C:\\ProgramData\\EVtivity\\Local Controller\\data\\${name}`;
      const stopped = answers(`KEEP\r\nREFUSED ${file}|does not belong to the administrators\r\n`);
      await expect(stopped).rejects.toThrow(file);
      await expect(stopped).rejects.toThrow(
        'by hand: make the group Administrators its owner, then',
      );
      await expect(stopped).rejects.not.toThrow('icacls');
    }
  });

  it('stops when the script did not reach its end, and says why in one line', async () => {
    await expect(answers('')).rejects.toThrow('could not be checked');
    await expect(answers('FAILED The disk is broken\r\n')).rejects.toThrow(
      /could not be checked \(The disk is broken\)\. Run the installer as administrator\.$/,
    );
    for (const [fields, wanted] of [
      [{ code: 'ENOENT' }, 'PowerShell ended with ENOENT'],
      [{ code: null, killed: true }, 'it took more than 10 minutes'],
    ] as const) {
      const err = Object.assign(new Error('Command failed: the whole command'), fields);
      const stopped = secureWindowsFolders(paths, () => Promise.reject(err));
      await expect(stopped).rejects.toThrow(SetupError);
      await expect(stopped).rejects.toThrow(wanted);
      await expect(stopped).rejects.not.toThrow('whole command');
    }
  });
});
