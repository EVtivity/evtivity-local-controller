// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { win32 } from 'node:path';
import type { NativePaths } from './paths.js';
import type { Run } from './service-control.js';

const SYSTEM = '*S-1-5-18';
const ADMINISTRATORS = '*S-1-5-32-544';
/** The virtual accounts of the two services; they exist once the installer made the services. */
const CONTROLLER = 'NT SERVICE\\EvtivityLc';
const UPDATER = 'NT SERVICE\\EvtivityLcUpdater';

const FULL = '(OI)(CI)F';
const MODIFY = '(OI)(CI)M';
const READ = '(OI)(CI)RX';

/**
 * Windows takes no file modes, and every local user may read a new folder below ProgramData. Each
 * state folder therefore loses its inherited rights and gets only the accounts that need it. Any
 * local user may also have made the folder before: the parent goes to the administrators and every
 * right below it is reset first. `setup` calls this before it writes a secret and stops when it
 * fails, and every install and upgrade calls it again. No file is changed.
 */
export async function secureWindowsFolders(paths: NativePaths, run: Run): Promise<void> {
  const icacls = win32.join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'icacls.exe');
  const parent = win32.dirname(paths.config);
  await run(icacls, [parent, '/setowner', ADMINISTRATORS, '/T', '/Q']);
  await run(icacls, [parent, '/reset', '/T', '/Q']);
  const folders: [string, [string, string][]][] = [
    [parent, []],
    [
      paths.config,
      [
        [CONTROLLER, READ],
        [UPDATER, READ],
      ],
    ],
    [paths.data, [[CONTROLLER, MODIFY]]],
    [
      paths.updater,
      [
        [UPDATER, MODIFY],
        [CONTROLLER, READ],
      ],
    ],
    [
      paths.spool,
      [
        [CONTROLLER, MODIFY],
        [UPDATER, MODIFY],
      ],
    ],
    [
      win32.join(parent, 'logs'),
      [
        [CONTROLLER, MODIFY],
        [UPDATER, MODIFY],
      ],
    ],
  ];
  for (const [folder, accounts] of folders) {
    const grants = [[SYSTEM, FULL], [ADMINISTRATORS, FULL], ...accounts];
    await run(icacls, [
      folder,
      '/inheritance:r',
      '/grant:r',
      ...grants.map(([account, rights]) => `${String(account)}:${String(rights)}`),
      '/Q',
    ]);
  }
}
