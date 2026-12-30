// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

export type Run = (command: string, args: string[], timeoutMs?: number) => Promise<string>;

const execFileAsync = promisify(execFile);
export const runCommand: Run = async (command, args, timeoutMs = 90_000) =>
  (await execFileAsync(command, args, { timeout: timeoutMs })).stdout;

/** The two services of a native install. */
export interface ServiceControl {
  /** Stops both; nothing happens when they do not run. */
  stop(): Promise<void>;
  /** Starts both now and at every boot. */
  start(): Promise<void>;
  /** Whether the controller service runs, in the words of the service manager. */
  state(): Promise<string>;
}

const quiet = async (work: Promise<unknown>): Promise<void> => {
  await work.catch(() => undefined);
};

function systemd(run: Run): ServiceControl {
  const units = ['evtivity-lc.service', 'evtivity-lc-updater.service'];
  return {
    stop: () => quiet(run('systemctl', ['stop', ...units])),
    async start() {
      await run('systemctl', ['enable', '--quiet', ...units]);
      await run('systemctl', ['restart', ...units]);
    },
    async state() {
      // is-active exits non-zero for every state but active.
      return run('systemctl', ['show', '--property=ActiveState', '--value', 'evtivity-lc.service'])
        .then((text) => text.trim())
        .catch(() => 'unknown');
    },
  };
}

/** Of one second each: the controller has 25 seconds to stop, launchd gives it a little more. */
const JOB_END_TRIES = 40;

function launchd(run: Run, pause: () => Promise<unknown>): ServiceControl {
  const labels = ['com.evtivity.lc', 'com.evtivity.lc.updater', 'com.evtivity.lc.firewall'];
  /** bootout returns before the old job has ended, and bootstrap fails until then. */
  const gone = async (label: string): Promise<void> => {
    for (let n = 0; n < JOB_END_TRIES; n++) {
      const there = await run('/bin/launchctl', ['print', `system/${label}`]).then(
        () => true,
        () => false,
      );
      if (!there) return;
      await pause();
    }
    throw new Error(`the old job ${label} did not end`);
  };
  return {
    async stop() {
      for (const label of labels)
        await quiet(run('/bin/launchctl', ['bootout', `system/${label}`]));
    },
    async start() {
      for (const label of labels) {
        await run('/bin/launchctl', ['enable', `system/${label}`]);
        await quiet(run('/bin/launchctl', ['bootout', `system/${label}`]));
        await gone(label);
        const plist = `/Library/LaunchDaemons/${label}.plist`;
        await run('/bin/launchctl', ['bootstrap', 'system', plist]);
      }
    },
    async state() {
      return run('/bin/launchctl', ['print', 'system/com.evtivity.lc'])
        .then((text) => /^\s*state = (.+)$/m.exec(text)?.[1] ?? 'unknown')
        .catch(() => 'not loaded');
    },
  };
}

/** The state line of `sc query`: its label is translated, its number is not. TYPE has two digits. */
const WINDOWS_STATE = /^[^:\r\n]*:\s+([1-7])\s+[A-Z_]+\s*$/m;
const WINDOWS_STATES = [
  'unknown',
  'stopped',
  'starting',
  'stopping',
  'running',
  'resuming',
  'pausing',
  'paused',
];

function windows(run: Run): ServiceControl {
  const system32 = join(process.env['SystemRoot'] ?? 'C:\\Windows', 'System32');
  const names = ['EvtivityLc', 'EvtivityLcUpdater'];
  return {
    async stop() {
      // net stop waits until the service has stopped.
      for (const name of names) await quiet(run(join(system32, 'net.exe'), ['stop', name]));
    },
    async start() {
      for (const name of names) {
        await run(join(system32, 'sc.exe'), ['config', name, 'start=', 'auto']);
        await run(join(system32, 'net.exe'), ['start', name]);
      }
    },
    async state() {
      return run(join(system32, 'sc.exe'), ['query', 'EvtivityLc'])
        .then((text) => WINDOWS_STATES[Number(WINDOWS_STATE.exec(text)?.[1])] ?? 'unknown')
        .catch(() => 'not installed');
    },
  };
}

export function serviceControl(
  platform: string = process.platform,
  run: Run = runCommand,
  pause: () => Promise<unknown> = () => sleep(1_000),
): ServiceControl {
  if (platform === 'win32') return windows(run);
  return platform === 'darwin' ? launchd(run, pause) : systemd(run);
}
