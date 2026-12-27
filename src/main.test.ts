// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { fork, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import Database from 'better-sqlite3-multiple-ciphers';
import { afterEach, describe, expect, it } from 'vitest';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { createLogger } from './lib/logger.js';
import { loadBootstrap } from './lib/bootstrap.js';
import { loadKeys } from './lib/keys.js';
import { SCHEMA_VERSION } from './store/schema.js';
import { createTestPki, type TestPki } from './testing/pki.js';
import { freePort } from './testing/station.js';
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

  describe('with a real store', () => {
    let dir: string;
    let pki: TestPki;
    let child: ChildProcess | undefined;
    const passphrase = 'launcher-passphrase-1';

    async function universalBootstrap(more: object = {}): Promise<string> {
      dir = await mkdtemp(join(tmpdir(), 'lc-main-'));
      pki = createTestPki();
      await writeFile(join(dir, 'passphrase'), `${passphrase}\n`);
      const path = join(dir, 'bootstrap.json');
      await writeFile(
        path,
        JSON.stringify({
          identity: 'LC01',
          stationListen: { host: '127.0.0.1', port: await freePort() },
          healthPort: await freePort(),
          admin: { enabled: false },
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
          ...more,
        }),
      );
      return path;
    }

    afterEach(async () => {
      child?.kill('SIGKILL');
      child = undefined;
      rmSync(pki.dir, { recursive: true, force: true });
      await rm(dir, { recursive: true, force: true });
    });

    it('exits 65 for a store newer than this version, 1 for any other start error', async () => {
      const path = await universalBootstrap();
      const bootstrap = await loadBootstrap(path);
      const store = new Database(bootstrap.storeFile);
      store.pragma(`cipher='sqlcipher'`);
      store.pragma('legacy=4');
      store.pragma(`key="x'${(await loadKeys(bootstrap)).storeKey.toString('hex')}'"`);
      store.pragma(`user_version = ${String(SCHEMA_VERSION + 1)}`);
      store.close();
      const { lines, logger } = capturingLogger();
      expect(await main({ LC_BOOTSTRAP_FILE: path }, logger, () => undefined)).toBe(65);
      expect(JSON.stringify(lines())).toContain('is newer than');
      await writeFile(join(dir, 'passphrase'), 'another\n');
      expect(await main({ LC_BOOTSTRAP_FILE: path }, logger, () => undefined)).toBe(1);
    });

    describe('in a container (no launcher)', () => {
      const spool = (): string => join(dir, 'updates');
      async function container(): Promise<{
        path: string;
        open: (file?: string) => Database.Database;
      }> {
        const path = await universalBootstrap({ updates: { spoolDir: 'updates' } });
        mkdirSync(spool());
        const { storeKey } = await loadKeys(await loadBootstrap(path));
        return {
          path,
          open: (file = join(dir, 'lc.db')) => {
            const db = new Database(file);
            db.pragma(`cipher='sqlcipher'`);
            db.pragma('legacy=4');
            db.pragma(`key="x'${storeKey.toString('hex')}'"`);
            return db;
          },
        };
      }
      /** One run of this image, stopped as soon as it is up. */
      const runs = async (path: string, keepMs?: number, forMs = 0): Promise<number> =>
        main(
          { LC_BOOTSTRAP_FILE: path },
          capturingLogger().logger,
          (stop) =>
            setTimeout(() => {
              stop('test');
            }, forMs),
          keepMs,
        );
      const schema = (db: Database.Database): unknown =>
        db.pragma('user_version', { simple: true });
      const setAside = (): string[] =>
        readdirSync(dir).filter((n) => n.startsWith('store-set-aside'));

      it('comes back over the store a newer image changed, with the messages that one took', async () => {
        const { path, open } = await container();
        expect(await runs(path)).toBe(0);
        // What the newer image does: the copy first, then the new format, then its messages.
        const copy = join(dir, `store-snapshot-schema-${String(SCHEMA_VERSION)}`);
        mkdirSync(copy);
        const newer = open();
        newer.pragma('wal_checkpoint(TRUNCATE)');
        copyFileSync(join(dir, 'lc.db'), join(copy, 'lc.db'));
        newer.exec(
          "INSERT INTO offline_queue (station_id, seq, action, payload, enqueued_at) VALUES ('CS01', 1, 'TransactionEvent', '{}', 1)",
        );
        newer.pragma(`user_version = ${String(SCHEMA_VERSION + 1)}`);
        newer.close();
        expect(await runs(path)).toBe(0);
        const back = open();
        expect(schema(back)).toBe(SCHEMA_VERSION);
        expect(back.prepare('SELECT station_id FROM offline_queue').pluck().all()).toEqual([
          'CS01',
        ]);
        back.close();
        expect(setAside()).toHaveLength(1);
        expect(existsSync(copy)).toBe(false);
        expect(existsSync(join(spool(), 'store-refused.json'))).toBe(false);
      });

      it('says that it cannot use the store: a downgrade, and a copy that did not fit', async () => {
        const { path, open } = await container();
        expect(await runs(path)).toBe(0);
        const why = (): unknown =>
          JSON.parse(readFileSync(join(spool(), 'store-refused.json'), 'utf8'));
        let db = open();
        db.pragma(`user_version = ${String(SCHEMA_VERSION + 1)}`);
        db.close();
        // No copy of a change that is over: the store stays as it is.
        expect(await runs(path)).toBe(65);
        expect(why()).toMatchObject({ why: 'schema' });
        expect(setAside()).toEqual([]);

        db = open();
        db.pragma(`user_version = ${String(SCHEMA_VERSION - 1)}`);
        db.close();
        // A leftover that cannot be removed stands for a disk without room.
        const work = join(dir, `store-snapshot-schema-${String(SCHEMA_VERSION - 1)}.tmp`);
        mkdirSync(join(work, 'x'), { recursive: true });
        chmodSync(work, 0o500);
        try {
          expect(await runs(path)).toBe(1);
          expect(why()).toMatchObject({ why: 'copy' });
        } finally {
          chmodSync(work, 0o700);
        }
        db = open();
        expect(schema(db)).toBe(SCHEMA_VERSION - 1);
        db.close();
      });

      it('copies the store before a change, and drops the copy once it has run for a while', async () => {
        const { path, open } = await container();
        expect(await runs(path)).toBe(0);
        const db = open();
        db.pragma(`user_version = ${String(SCHEMA_VERSION - 1)}`);
        db.close();
        const copy = join(dir, `store-snapshot-schema-${String(SCHEMA_VERSION - 1)}`);
        expect(await runs(path)).toBe(0);
        const kept = open(join(copy, 'lc.db'));
        expect(schema(kept)).toBe(SCHEMA_VERSION - 1);
        kept.close();
        // The same image again copies nothing over it; after its time the copy goes.
        expect(await runs(path, 20, 300)).toBe(0);
        expect(existsSync(copy)).toBe(false);
      });
    });

    it.each(['a shutdown message', 'a closed channel'])('stops cleanly on %s', async (how) => {
      const path = await universalBootstrap();
      const started = fork(join(import.meta.dirname, 'main.ts'), {
        execArgv: ['--import', 'tsx'],
        env: { ...process.env, LC_BOOTSTRAP_FILE: path },
        stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      });
      child = started;
      let output = '';
      const exited = new Promise<number | null>((resolve) => started.once('exit', resolve));
      await new Promise<void>((resolve, reject) => {
        started.once('exit', () => {
          reject(new Error(output));
        });
        started.stdout?.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          if (output.includes('local controller running')) resolve();
        });
      });
      if (how === 'a closed channel') started.disconnect();
      else started.send({ type: 'shutdown' });
      expect(await exited).toBe(0);
      expect(output).toContain('local controller stopping');
    });
  });
});
