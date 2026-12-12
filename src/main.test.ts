// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { Writable } from 'node:stream';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createLogger } from './lib/logger.js';
import { packageVersion, run } from './main.js';

const fixture = join(import.meta.dirname, '../test/fixtures/bootstrap/valid-profile2.json');

function capturingLogger(): {
  lines: () => Record<string, unknown>[];
  logger: ReturnType<typeof createLogger>;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk.toString('utf8'));
      callback();
    },
  });
  return {
    lines: () => chunks.map((chunk) => JSON.parse(chunk) as Record<string, unknown>),
    logger: createLogger({ destination: stream }),
  };
}

describe('run', () => {
  it('loads the bootstrap file and logs one startup line without credentials', async () => {
    const { lines, logger } = capturingLogger();
    await run({ bootstrapPath: fixture, logger, nodeVersion: 'v26.15.0', version: '0.0.0' });
    const startup = lines();
    expect(startup).toHaveLength(1);
    expect(startup[0]).toMatchObject({
      msg: 'local controller starting',
      identity: 'LC01',
      csmsHost: 'csms.example.test',
      securityProfile: 2,
      stationListen: '0.0.0.0:8443',
      node: 'v26.15.0',
      version: '0.0.0',
    });
    expect(JSON.stringify(startup)).not.toContain('fixture-commissioning-password');
  });

  it('refuses to start on a Node outside ^26.15.0', async () => {
    const { logger } = capturingLogger();
    await expect(run({ bootstrapPath: fixture, logger, nodeVersion: 'v24.21.0' })).rejects.toThrow(
      'Node v24.21.0 does not satisfy ^26.15.0',
    );
  });

  it('refuses to start without a bootstrap file', async () => {
    const { logger } = capturingLogger();
    await expect(
      run({ bootstrapPath: undefined, logger, nodeVersion: 'v26.15.0' }),
    ).rejects.toThrow('LC_BOOTSTRAP_FILE');
  });

  it('reads the version from package.json', () => {
    expect(packageVersion()).toMatch(/^\d+\.\d+\.\d+/);
  });
});
