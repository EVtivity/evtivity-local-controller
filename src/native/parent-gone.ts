// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { errorCode } from './fs-safe.js';

/**
 * Resolves once the process `pid` has ended. Windows does not end a service's processes with its
 * service program, as systemd and launchd do. Without this, a controller whose service program was
 * killed goes on alone and holds the store, and the service that comes back never gets it.
 */
export function parentGone(pid: number = process.ppid, everyMs = 2_000): Promise<void> {
  return new Promise((resolve) => {
    const timer = setInterval(() => {
      try {
        // Signal 0 ends nothing: it only asks whether the process is there.
        process.kill(pid, 0);
      } catch (err) {
        if (errorCode(err) !== 'ESRCH') return;
        clearInterval(timer);
        resolve();
      }
    }, everyMs);
    timer.unref();
  });
}
