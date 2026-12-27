// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { folderProblem } from '../lib/file-problem.js';

/**
 * The update spool (plan 7.1, F2, safety spec 10.7): a folder shared with the host updater
 * service. The LC writes `request.json` (the update to fetch and verify) and `install.json` (the
 * permission to install, once U2 allows it); the updater appends one JSON line per step to
 * `status.jsonl`. Files survive the LC restart the install causes, so the new image (or the old
 * one after a rollback) forwards the statuses the updater wrote meanwhile (LCD-62).
 */
export interface SpoolRequest {
  requestId: number;
  /** `<repository>@sha256:<digest>` (F5). */
  location: string;
  retries?: number;
  retryInterval?: number;
}

export interface SpoolStatus {
  requestId: number;
  status: string;
  reasonCode?: string;
}

export interface UpdateSpool {
  /** Why the folder cannot be used now, or null: an update needs it. */
  problem(): string | null;
  writeRequest(request: SpoolRequest): Promise<void>;
  writeInstall(requestId: number): Promise<void>;
  /** The statuses the updater wrote for one request, in order. */
  readStatuses(requestId: number): Promise<SpoolStatus[]>;
}

/** FirmwareStatusEnumType of OCPP 2.1 (FirmwareStatusNotificationRequest). */
export const FIRMWARE_STATUSES = new Set([
  'Downloaded',
  'DownloadFailed',
  'Downloading',
  'DownloadScheduled',
  'DownloadPaused',
  'Idle',
  'InstallationFailed',
  'Installing',
  'Installed',
  'InstallRebooting',
  'InstallScheduled',
  'InstallVerificationFailed',
  'InvalidSignature',
  'SignatureVerified',
]);

/** Parses the updater's lines; an unreadable line, an unknown status or a torn last line is skipped. */
export function parseStatusLines(text: string, requestId: number): SpoolStatus[] {
  const lines = text.split('\n');
  // A line is complete only with its newline; the updater appends whole lines.
  lines.pop();
  const out: SpoolStatus[] = [];
  for (const line of lines) {
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    const e = entry as { requestId?: unknown; status?: unknown; reasonCode?: unknown };
    if (e.requestId !== requestId || typeof e.status !== 'string') continue;
    if (!FIRMWARE_STATUSES.has(e.status)) continue;
    out.push({
      requestId,
      status: e.status,
      ...(typeof e.reasonCode === 'string' ? { reasonCode: e.reasonCode.slice(0, 20) } : {}),
    });
  }
  return out;
}

async function writeAtomic(path: string, text: string): Promise<void> {
  const temp = `${path}.tmp`;
  await writeFile(temp, text, { mode: 0o640 });
  await rename(temp, path);
}

/** The spool on the shared folder (bootstrap `updates.spoolDir`). */
export function fileSpool(dir: string): UpdateSpool {
  return {
    problem() {
      const problem = folderProblem(dir);
      return problem === null ? null : `the update folder ${dir} cannot be used: ${problem}`;
    },
    writeRequest: (request) =>
      writeAtomic(join(dir, 'request.json'), `${JSON.stringify(request)}\n`),
    writeInstall: (requestId) =>
      writeAtomic(join(dir, 'install.json'), `${JSON.stringify({ requestId })}\n`),
    async readStatuses(requestId) {
      let text: string;
      try {
        text = await readFile(join(dir, 'status.jsonl'), 'utf8');
      } catch (err) {
        if ((err as { code?: unknown }).code === 'ENOENT') return [];
        throw err;
      }
      return parseStatusLines(text, requestId);
    },
  };
}
