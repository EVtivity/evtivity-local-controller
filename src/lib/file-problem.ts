// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { accessSync, constants, statSync } from 'node:fs';

/** Why a file or folder of the operator cannot be used, to follow its name and path. */
export function fileProblem(err: unknown, need: 'read' | 'write to'): string {
  const { code, message } = err as { code?: unknown; message?: unknown };
  switch (code) {
    case 'ENOENT':
      return 'it does not exist';
    case 'EISDIR':
      return 'it is a folder, not a file';
    case 'EROFS':
      return 'it is mounted read-only';
    case 'EACCES':
    case 'EPERM':
      return `permission denied. The container runs as uid 1000, and that user must be able to ${need} it`;
    default:
      return typeof code === 'string' ? code : String(message);
  }
}

/** Why an existing file cannot be written, or null when it can or does not exist yet. */
export function writeProblem(file: string): string | null {
  try {
    accessSync(file, constants.R_OK | constants.W_OK);
    return null;
  } catch (err) {
    return (err as { code?: unknown }).code === 'ENOENT' ? null : fileProblem(err, 'write to');
  }
}

/** Why the controller cannot keep files in this folder, or null when it can. */
export function folderProblem(dir: string): string | null {
  try {
    if (!statSync(dir).isDirectory()) return 'it is not a folder';
    accessSync(dir, constants.R_OK | constants.W_OK | constants.X_OK);
    return null;
  } catch (err) {
    return fileProblem(err, 'write to');
  }
}
