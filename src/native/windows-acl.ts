// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createHash } from 'node:crypto';
import { win32 } from 'node:path';
import type { NativePaths } from './paths.js';
import type { Run } from './service-control.js';
import { SetupError } from './setup.js';

/**
 * The SID of the virtual account `NT SERVICE\<name>`: Windows makes it from the name alone, so it is
 * known before the service exists.
 */
export function serviceSid(name: string): string {
  const hash = createHash('sha1').update(Buffer.from(name.toUpperCase(), 'utf16le')).digest();
  return `S-1-5-80-${[0, 4, 8, 12, 16].map((at) => String(hash.readUInt32LE(at))).join('-')}`;
}

/** A store of a site holds thousands of files at most, but a disk may be slow. */
const SCRIPT_LIMIT_MS = 10 * 60_000;

/** For a computer that had a controller before: what is in the way may be its store or its key. */
function keepText(path: string, why: string): string {
  const keep =
    'A controller was installed here before, so delete nothing: it may be its settings or its data.';
  if (/link|leads|same file/.test(why)) {
    return `${keep} An administrator must put the real file or folder in its place`;
  }
  // The command is made to be pasted, and a name may hold what a command line runs. Every file of
  // the controller itself fits.
  const how = /^[A-Za-z0-9 \\:._-]+$/.test(path)
    ? `with: icacls "${path}" /setowner *S-1-5-32-544`
    : 'by hand: make the group Administrators its owner';
  return `${keep} An administrator must look at it and, when it is part of the controller, hand it over ${how}`;
}

/**
 * Makes the state folders with their final access rights, or takes the ones of a controller that is
 * set up. Windows takes no file modes, and every local user may read, and make, folders below
 * ProgramData. `packaging/windows/state-folders.ps1` holds the rule and does all of it; this starts
 * it and stops the installation or the setup unless it ends with DONE. Every install, upgrade and
 * setup calls it before it reads or writes anything there. The content of no file is changed.
 */
export async function secureWindowsFolders(paths: NativePaths, run: Run): Promise<void> {
  const quoted = (text: string): string => `'${text.replaceAll("'", "''")}'`;
  const script = win32.join(paths.root, 'bin', 'state-folders.ps1');
  // As text, not as a file: a policy for script files does not apply.
  const command = [
    '&',
    `([ScriptBlock]::Create([IO.File]::ReadAllText(${quoted(script)})))`,
    `-State ${quoted(win32.dirname(paths.config))}`,
    `-Controller ${quoted(serviceSid('EvtivityLc'))}`,
    `-Updater ${quoted(serviceSid('EvtivityLcUpdater'))}`,
  ].join(' ');
  const powershell = win32.join(
    process.env['SystemRoot'] ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const state = win32.dirname(paths.config);
  const failed = (why: string): SetupError =>
    new SetupError(
      `The access rights of ${state} could not be checked${why}. Run the installer as administrator.`,
    );
  const args = ['-NoProfile', '-NonInteractive', '-Command', command];
  const output = await run(powershell, args, SCRIPT_LIMIT_MS).catch((err: unknown) => {
    // Its message is the whole command.
    const { code, killed } = err as { code?: unknown; killed?: boolean };
    throw failed(
      killed === true
        ? ': it took more than 10 minutes'
        : `: PowerShell ended with ${String(code)}`,
    );
  });
  const lines = output.split(/\r?\n/);
  const refused = lines.find((line) => line.startsWith('REFUSED '));
  if (refused !== undefined) {
    const [path = '', why = ''] = refused.slice('REFUSED '.length).split('|');
    throw new SetupError(
      `${path} ${why}. Somebody without administrator rights may have made it, so the installation stopped. ${lines.includes('KEEP') ? keepText(path, why) : 'An administrator must look at it and remove it'}, then run the installer again.`,
    );
  }
  if (!lines.includes('DONE')) {
    const error = lines.find((line) => line.startsWith('FAILED '));
    throw failed(error === undefined ? '' : ` (${error.slice('FAILED '.length)})`);
  }
}
