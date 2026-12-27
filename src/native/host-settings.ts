// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { DEFAULT_RELEASE_BASE_URL, releaseBaseUrlProblem } from '../firmware/native-location.js';
import { DEFAULT_HEALTH_PORT } from '../lib/health.js';
import type { NativePaths } from './paths.js';

/**
 * The few bootstrap values the launcher and the updater need. Read loosely: these tools change only
 * with a package upgrade, and the file may hold fields only a newer controller knows.
 */
const hostSettings = z.object({
  storeFile: z.string().min(1).optional(),
  healthPort: z.int().min(1).max(65535).default(DEFAULT_HEALTH_PORT),
  updates: z
    .object({
      releaseBaseUrl: z
        .string()
        .refine((v) => releaseBaseUrlProblem(v) === null)
        .default(DEFAULT_RELEASE_BASE_URL),
    })
    .default({ releaseBaseUrl: DEFAULT_RELEASE_BASE_URL }),
});

export async function readHostSettings(
  paths: NativePaths,
): Promise<{ storeFile: string; healthPort: number; releaseBaseUrl: string }> {
  const { storeFile, healthPort, updates } = hostSettings.parse(
    JSON.parse(await readFile(paths.bootstrap, 'utf8')),
  );
  return {
    storeFile: storeFile ?? join(paths.data, 'lc.db'),
    healthPort,
    releaseBaseUrl: updates.releaseBaseUrl,
  };
}
