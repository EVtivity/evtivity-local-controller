// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** Beside the store. Whoever can put a file there can already change the store. */
export const RESET_REQUEST_FILE = 'admin-reset';
/**
 * Beside the store after a reset. A first-run code alone means a controller nobody has used, whose
 * store a new setup may replace; this file says that this one was in use.
 */
export const IN_USE_FILE = 'admin-was-set-up';

export async function markInUse(storeFolder: string): Promise<void> {
  await writeFile(join(storeFolder, IN_USE_FILE), '', { mode: 0o600 });
}

/**
 * True once for each request to reset the password of the admin page: a file `admin-reset` in the
 * folder of the store, put there by `evtivity-lc reset-password` or, in a container, by hand. The
 * file goes first, so a request that cannot be removed throws and never resets again and again.
 */
export async function takeResetRequest(storeFolder: string): Promise<boolean> {
  try {
    await rm(join(storeFolder, RESET_REQUEST_FILE));
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return false;
    throw err;
  }
}
