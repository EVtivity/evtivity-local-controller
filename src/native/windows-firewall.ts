// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { join } from 'node:path';
import { z } from 'zod';
import { readJson } from './fs-safe.js';
import type { NativePaths } from './paths.js';
import type { Run } from './service-control.js';

const portsSchema = z.object({
  stationListen: z.object({ port: z.int().min(1).max(65535) }),
  admin: z.object({ host: z.string(), port: z.int().min(1).max(65535) }),
});

/**
 * Windows: opens the ports the bootstrap file names, by port and not by program, since every
 * version brings its own program file. Setup and every installation call it. The admin page only
 * when it answers other computers. The uninstaller removes both rules by these names.
 */
export async function openWindowsFirewall(paths: NativePaths, run: Run): Promise<void> {
  const parsed = portsSchema.safeParse(await readJson(paths.bootstrap));
  if (!parsed.success) return;
  const { stationListen, admin } = parsed.data;
  const netsh = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32', 'netsh.exe');
  const rule = async (what: string, port: number | null): Promise<void> => {
    const name = `name=EVtivity Local Controller (${what})`;
    const command = ['advfirewall', 'firewall'];
    // Fails when there is none.
    await run(netsh, [...command, 'delete', 'rule', name]).catch(() => undefined);
    if (port === null) return;
    const allow = ['dir=in', 'action=allow', 'protocol=TCP', `localport=${String(port)}`];
    await run(netsh, [...command, 'add', 'rule', name, ...allow]);
  };
  await rule('stations', stationListen.port);
  await rule('admin page', admin.host === '127.0.0.1' ? null : admin.port);
}
