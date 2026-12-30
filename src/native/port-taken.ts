// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { createServer } from 'node:net';
import { win32 } from 'node:path';
import type { Run } from './service-control.js';

/** Whether `netstat -an` of Windows lists a listener on this port. Only the state is translated. */
export function listens(netstat: string, port: number): boolean {
  return new RegExp(`^\\s*TCP\\s+\\S+:${String(port)}\\s+(0\\.0\\.0\\.0|\\[::\\]):0\\s`, 'm').test(
    netstat,
  );
}

/**
 * Whether the controller could not listen on this port now: another program does, or keeps it.
 * Windows may ask the person about its firewall when a program listens on every address, so there
 * this listens on the computer itself only, which Windows also allows beside a program that listens
 * on every address: the list of listeners shows that one.
 */
export async function portTaken(
  port: number,
  run: Run,
  platform: string = process.platform,
): Promise<boolean> {
  const windows = platform === 'win32';
  if (windows) {
    const netstat = win32.join(
      process.env['SystemRoot'] ?? 'C:\\Windows',
      'System32',
      'netstat.exe',
    );
    if (listens(await run(netstat, ['-an']).catch(() => ''), port)) return true;
  }
  return new Promise((resolve) => {
    const server = createServer();
    server.once('error', () => {
      resolve(true);
    });
    // Elsewhere the address the station port and the admin page listen on.
    server.listen(port, windows ? '127.0.0.1' : '0.0.0.0', () => {
      server.close(() => {
        resolve(false);
      });
    });
  });
}
