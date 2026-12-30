// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { posix } from 'node:path';
import { RESET_REQUEST_FILE } from './reset-request.js';
import { copyable, hint, p, type Html } from './ui.js';

export interface ResetHelpOptions {
  /** Installed from a package; else a container. */
  native: boolean;
  platform: string;
  storeFolder: string;
  codeFile: string;
}

/** The commands that reset a lost password on this host. */
export function resetCommands(o: ResetHelpOptions): string[] {
  if (o.native) {
    return o.platform === 'win32'
      ? ['cmd /c "%ProgramFiles%\\EVtivity\\Local Controller\\bin\\evtivity-lc.cmd" reset-password']
      : ['sudo evtivity-lc reset-password'];
  }
  return [
    `docker exec local-controller touch ${posix.join(o.storeFolder, RESET_REQUEST_FILE)}`,
    'docker restart local-controller',
    `docker exec local-controller cat ${o.codeFile}`,
  ];
}

/**
 * What the sign-in page says about a lost password. The page itself never resets one: that needs
 * access to the computer the controller runs on.
 */
export function resetHelp(o: ResetHelpOptions): Html[] {
  const commands = resetCommands(o).map(copyable);
  return o.native
    ? [
        p(
          o.platform === 'win32'
            ? 'On the computer of the controller, open a terminal as administrator and run:'
            : 'On the computer of the controller, run:',
        ),
        ...commands,
        p('It shows a new code. Open the page again and enter it.'),
        hint('Stations and settings stay.'),
      ]
    : [
        p('On the computer of the controller, run these commands with the name of your container:'),
        ...commands,
        p(
          'The last one shows a new code. Open the page again and enter it. When there is no file yet or the code is refused, run the last command again after a few seconds.',
        ),
        hint('Stations and settings stay.'),
      ];
}
