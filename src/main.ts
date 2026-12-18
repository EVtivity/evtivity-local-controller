// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { readFileSync } from 'node:fs';
import { BOOTSTRAP_ENV, loadBootstrap, type Bootstrap } from './lib/bootstrap.js';
import { createLogger, type Logger } from './lib/logger.js';
import { satisfiesNodeRange } from './lib/node-version.js';
import { loadKeys } from './lib/keys.js';
import { startController, type Controller } from './controller.js';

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
 * Checks the Node version, loads the bootstrap file and logs the startup line (no secret).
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
      mode: bootstrap.mode ?? 'stored',
      csmsHost: bootstrap.csmsUrl === undefined ? null : new URL(bootstrap.csmsUrl).host,
      securityProfile: bootstrap.security?.profile ?? null,
      stationListen: `${bootstrap.stationListen.host}:${String(bootstrap.stationListen.port)}`,
    },
    'local controller starting',
  );
  return bootstrap;
}

/** Why the LC stopped, and the exit code that reports it to the container runtime. */
export interface StopReason {
  reason: string;
  code: number;
}

/**
 * Process entry: starts the LC, then waits until it must stop (a CSMS Reset, a store failure, or
 * SIGTERM/SIGINT from the container runtime), stops it and resolves with the exit code. A Reset
 * exits 0 and the runtime's restart policy starts the LC again. Startup errors carry no file
 * content and no key material (the bootstrap and key loaders keep secrets out of them).
 */
export async function main(
  env: NodeJS.ProcessEnv,
  logger: Logger,
  onSignal: (stop: (reason: string) => void) => void = (stop) => {
    process.once('SIGTERM', () => {
      stop('SIGTERM');
    });
    process.once('SIGINT', () => {
      stop('SIGINT');
    });
  },
): Promise<number> {
  let controller: Controller;
  let resolveStop: (reason: StopReason) => void = () => undefined;
  const stopped = new Promise<StopReason>((resolve) => {
    resolveStop = resolve;
  });
  try {
    const bootstrap = await run({ bootstrapPath: env[BOOTSTRAP_ENV], logger });
    const keys = await loadKeys(bootstrap);
    controller = await startController({
      bootstrap,
      keys,
      version: packageVersion(),
      logger,
      resetAdmin: env['LC_ADMIN_RESET'] === '1',
      onStop: (reason) => {
        resolveStop({ reason, code: reason === 'store failed' ? 1 : 0 });
      },
    });
  } catch (err) {
    logger.fatal({ err }, 'local controller failed to start');
    return 1;
  }
  onSignal((reason) => {
    resolveStop({ reason, code: 0 });
  });
  const { reason, code } = await stopped;
  logger.info({ reason }, 'local controller stopping');
  await controller.stop().catch((err: unknown) => {
    logger.error({ err }, 'local controller did not stop cleanly');
  });
  return code;
}

if (import.meta.main) {
  process.exitCode = await main(process.env, createLogger());
}
