// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { rmSync } from 'node:fs';
import { createLogger } from './lib/logger.js';
import { createTestPki } from './testing/pki.js';
import { main, packageVersion, run } from './main.js';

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

describe('main', () => {
  it('logs one fatal line with no part of a bootstrap file that fails to parse', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lc-main-'));
    try {
      const path = join(dir, 'bootstrap.json');
      await writeFile(
        path,
        'security:\n  profile: 2\n  password: s3cret-Commissioning-Pw\nidentity: LC01\n',
      );
      const { lines, logger } = capturingLogger();
      const code = await main({ LC_BOOTSTRAP_FILE: path }, logger);
      expect(code).toBe(1);
      const logged = lines();
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({ level: 60, msg: 'local controller failed to start' });
      const text = JSON.stringify(logged);
      expect(text).toContain('is not valid JSON');
      for (const fragment of [
        's3cret',
        'Commissioning',
        'password',
        'security',
        '"profile"',
        'LC01',
      ]) {
        expect(text).not.toContain(fragment);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses to start when the key passphrase does not open the store key, and logs no secret', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lc-main-'));
    try {
      const pki = createTestPki();
      const passphrase = 'right-passphrase-91c2';
      await writeFile(join(dir, 'passphrase'), 'wrong-passphrase-33ab\n');
      const bootstrap = {
        identity: 'LC01',
        csmsUrl: 'wss://csms.example.test/ocpp',
        csmsRootCaFile: pki.files.caCert,
        security: { profile: 2, password: 'commissioning-1' },
        stationListen: { host: '127.0.0.1', port: 18443 },
        stationTls: {
          certificateFile: pki.files.lcServerCert,
          keyFile: pki.encryptedKeyFile(pki.lcServerKey, passphrase, 'srv'),
        },
        storeFile: join(dir, 'lc.db'),
        keys: {
          provider: 'file',
          passphraseFile: join(dir, 'passphrase'),
          storeKeyFile: pki.encryptedKeyFile(pki.lcClientKey, passphrase, 'store'),
        },
      };
      await writeFile(join(dir, 'bootstrap.json'), JSON.stringify(bootstrap));
      const { lines, logger } = capturingLogger();
      expect(
        await main({ LC_BOOTSTRAP_FILE: join(dir, 'bootstrap.json') }, logger, () => undefined),
      ).toBe(1);
      const text = JSON.stringify(lines());
      expect(text).toContain('does not open with the key passphrase');
      for (const secret of [
        'wrong-passphrase',
        'right-passphrase',
        'commissioning-1',
        'PRIVATE KEY',
      ]) {
        expect(text).not.toContain(secret);
      }
      rmSync(pki.dir, { recursive: true, force: true });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses to start when no station certificate matches its key (review L1)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'lc-main-'));
    const pki = createTestPki();
    try {
      const passphrase = 'right-passphrase-91c2';
      await writeFile(join(dir, 'passphrase'), `${passphrase}\n`);
      const bootstrap = {
        identity: 'LC01',
        csmsUrl: 'wss://csms.example.test/ocpp',
        csmsRootCaFile: pki.files.caCert,
        security: { profile: 2, password: 'commissioning-1' },
        stationListen: { host: '127.0.0.1', port: 18447 },
        healthPort: 18448,
        stationTls: {
          certificateFile: pki.files.lcServerCert,
          // Another certificate's key: the pair is not usable.
          keyFile: pki.encryptedKeyFile(pki.csmsKey, passphrase, 'srv'),
        },
        storeFile: join(dir, 'lc.db'),
        keys: {
          provider: 'file',
          passphraseFile: join(dir, 'passphrase'),
          storeKeyFile: pki.encryptedKeyFile(pki.lcClientKey, passphrase, 'store'),
        },
      };
      await writeFile(join(dir, 'bootstrap.json'), JSON.stringify(bootstrap));
      const { lines, logger } = capturingLogger();
      expect(
        await main({ LC_BOOTSTRAP_FILE: join(dir, 'bootstrap.json') }, logger, () => undefined),
      ).toBe(1);
      expect(JSON.stringify(lines())).toContain('no usable station TLS certificate');
    } finally {
      rmSync(pki.dir, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    }
  });
});
