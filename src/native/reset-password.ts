// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { existsSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { RESET_REQUEST_FILE } from '../admin/reset-request.js';
import { readPlainFile, writeAtomic } from './fs-safe.js';
import { readHostSettings } from './host-settings.js';
import type { NativePaths } from './paths.js';
import type { ServiceControl } from './service-control.js';
import { SetupError, logHint } from './setup.js';
import { readActive } from './state-files.js';

/** The part of the bootstrap file that says where the page answers. */
const adminSettings = z.object({
  mode: z.string().optional(),
  security: z.unknown().optional(),
  stationListen: z.object({ publicUrl: z.string().optional() }).optional(),
  admin: z
    .object({
      enabled: z.boolean().default(true),
      host: z.string().default('0.0.0.0'),
      port: z.int().default(9443),
      firstRunCodeFile: z.string().optional(),
    })
    .optional(),
});
/** Without that part (upgraded files): as the controller does in each mode. */
const adminDefaults = (evtivity: boolean) => ({
  enabled: true,
  host: evtivity ? '127.0.0.1' : '0.0.0.0',
  port: 9443,
  firstRunCodeFile: undefined,
});

export interface ResetPasswordDeps {
  paths: NativePaths;
  platform: string;
  service: ServiceControl;
  print: (line: string) => void;
  /** Someone reads the output now: only then does it carry the code, never in a log. */
  terminal: boolean;
  /** Asks before every session ends; `--yes` answers it. */
  confirm: () => Promise<boolean>;
  pause: () => Promise<unknown>;
  /** Whether the controller answers again, its admin page included. */
  running: () => Promise<boolean>;
}

/** What the controller writes (AdminAuth.startFirstRun). */
const CODE = /^[\w-]{22}$/;
/** Of one second each: stopping takes the controller up to 25 seconds, a big store some more. */
export const CODE_TRIES = 120;

/**
 * Removes the password of the admin page and shows the new first-run code. It only asks the
 * controller for it (reset-request.ts): stations, settings and the store stay as they are.
 */
export async function resetPassword(d: ResetPasswordDeps): Promise<void> {
  const { paths, print } = d;
  if (!existsSync(paths.bootstrap)) {
    throw new SetupError('This controller is not set up yet. Run: evtivity-lc setup');
  }
  const settings = adminSettings.parse(JSON.parse(await readFile(paths.bootstrap, 'utf8')));
  const admin =
    settings.admin ??
    adminDefaults(settings.mode === 'evtivity' || settings.security !== undefined);
  // Like the controller: a relative path counts from the bootstrap file.
  const from = dirname(paths.bootstrap);
  const storeFolder = dirname(resolve(from, (await readHostSettings(paths)).storeFile));
  if (!admin.enabled) {
    throw new SetupError(`The admin page is turned off ("admin" in ${paths.bootstrap}).`);
  }
  // An upgrade that waits for charging to end, or a version that went back.
  const active = await readActive(paths);
  if (
    active !== null &&
    !existsSync(join(active.dir, 'app', 'dist', 'admin', 'reset-request.js'))
  ) {
    throw new SetupError(
      `Version ${active.version} of the controller runs now, which does not know this command. Wait until the update is done and run it again.`,
    );
  }
  print('This removes the password of the admin page and restarts the controller.');
  print('Stations reconnect after a few seconds. Settings and stations stay.');
  if (!(await d.confirm())) {
    print('Nothing was changed.');
    return;
  }

  const codeFile =
    admin.firstRunCodeFile === undefined
      ? join(storeFolder, 'admin-first-run-code')
      : resolve(from, admin.firstRunCodeFile);
  // Only a code: the service owns the folder, and this runs as root.
  const readCode = async (): Promise<string> => {
    const text = (await readPlainFile(codeFile).catch(() => null))?.trim() ?? '';
    return CODE.test(text) ? text : '';
  };
  const before = await readCode();
  const request = join(storeFolder, RESET_REQUEST_FILE);
  print('Restarting the controller. This can take two minutes...');
  let code = '';
  // Ctrl-C half way would leave the service stopped or the request for a later start.
  const ignore = (): void => undefined;
  process.on('SIGINT', ignore);
  process.on('SIGTERM', ignore);
  try {
    await writeAtomic(request, '');
    await d.service.stop();
    await d.service.start();
    for (let n = 0; n < CODE_TRIES && code === ''; n++) {
      await d.pause();
      // The controller took the request, and the code is not the one of before.
      const now = existsSync(request) ? '' : await readCode();
      if (now !== before) code = now;
    }
    // The code is written before the page listens: whoever opens it at once must find it.
    for (let n = 0; n < CODE_TRIES && code !== '' && !(await d.running()); n++) await d.pause();
  } finally {
    // Never left for a later start, when nobody expects it.
    await rm(request, { force: true });
    process.off('SIGINT', ignore);
    process.off('SIGTERM', ignore);
  }
  if (code === '') {
    throw new SetupError(
      `The controller gave no new code. The password may be unchanged. ${logHint(d.platform)}`,
    );
  }

  const local = ['127.0.0.1', '::1', 'localhost'].includes(admin.host);
  const name = local ? 'localhost' : hostOf(settings.stationListen?.publicUrl);
  const url = `https://${name}:${String(admin.port)}/`;
  print('');
  print('The password is removed. Choose a new one within 24 hours:');
  if (d.terminal) {
    print(`  ${url}#code=${code}`);
    print(`Or open ${url} and enter the first-run code ${code}`);
  } else {
    print(`  ${url}, with the first-run code in the file ${codeFile}`);
  }
  if (local) {
    print('The page answers on this computer only: "host" of "admin" in');
    print(paths.bootstrap);
  }
}

function hostOf(url: string | undefined): string {
  try {
    return new URL(url ?? '').hostname;
  } catch {
    return 'localhost';
  }
}
