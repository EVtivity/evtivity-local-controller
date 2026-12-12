// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFileSync } from 'node:fs';
import { BOOTSTRAP_ENV, loadBootstrap, type Bootstrap } from './lib/bootstrap.js';
import { createLogger, type Logger } from './lib/logger.js';
import { satisfiesNodeRange } from './lib/node-version.js';

export interface RunOptions {
  bootstrapPath: string | undefined;
  logger: Logger;
  nodeVersion?: string;
  version?: string;
}

/** The LC version from package.json, read at runtime so `src/` and `dist/` agree. */
export function packageVersion(): string {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    version?: unknown;
  };
  return typeof pkg.version === 'string' ? pkg.version : '0.0.0';
}

/**
 * Starts the LC: checks the Node version, loads the bootstrap file and logs the startup line.
 * The modules of plan 7.3 are stubs until their tasks land, so nothing is wired yet.
 */
export async function run(options: RunOptions): Promise<Bootstrap> {
  const nodeVersion = options.nodeVersion ?? process.version;
  if (!satisfiesNodeRange(nodeVersion)) {
    throw new Error(`Node ${nodeVersion} does not satisfy ^26.15.0`);
  }
  if (options.bootstrapPath === undefined || options.bootstrapPath === '') {
    throw new Error(`set ${BOOTSTRAP_ENV} to the path of the bootstrap file`);
  }
  const bootstrap = await loadBootstrap(options.bootstrapPath);
  options.logger.info(
    {
      version: options.version ?? packageVersion(),
      node: nodeVersion,
      identity: bootstrap.identity,
      csmsHost: new URL(bootstrap.csmsUrl).host,
      securityProfile: bootstrap.security.profile,
      stationListen: `${bootstrap.stationListen.host}:${String(bootstrap.stationListen.port)}`,
    },
    'local controller starting',
  );
  return bootstrap;
}

if (import.meta.main) {
  const logger = createLogger();
  run({ bootstrapPath: process.env[BOOTSTRAP_ENV], logger }).catch((err: unknown) => {
    logger.fatal({ err }, 'local controller failed to start');
    process.exitCode = 1;
  });
}
