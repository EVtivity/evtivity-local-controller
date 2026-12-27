// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// A stand-in for the releases of a native install: small folders and signed archives with the real
// layout. Their `node` runs this test's Node, and their controller keeps a one-line store with a
// schema number, answers the health port and stops on the launcher's message, like the real one.

import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativePaths, type NativePaths } from '../native/paths.js';

export interface FakeRelease {
  version: string;
  /** The newest store format it knows, and the one it changes the store to. */
  schema?: number;
  /** Never runs by itself: its station port does not listen. */
  broken?: boolean;
  /** Runs, but the CSMS has not accepted it. */
  offline?: boolean;
  /** The native module check fails. */
  checkFails?: boolean;
}

const MAIN = `
import { createServer } from 'node:http';
import { existsSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
const release = __RELEASE__;
const boot = JSON.parse(readFileSync(process.env.LC_BOOTSTRAP_FILE, 'utf8'));
const log = (what) => appendFileSync(boot.testLog, what + ' ' + release.version + '\\n');
const found = existsSync(boot.storeFile) ? JSON.parse(readFileSync(boot.storeFile, 'utf8')) : { schema: 0, rows: [] };
if (found.schema > release.schema) { log('refuses'); process.exit(65); }
found.schema = release.schema;
found.rows.push(release.version);
writeFileSync(boot.storeFile, JSON.stringify(found));
log('start');
const server = createServer((req, res) => {
  const charging = JSON.parse(readFileSync(boot.testCharging, 'utf8'));
  if (req.url === '/charging') return charging === null ? res.writeHead(503).end('{}') : res.end(JSON.stringify({ charging }));
  const healthy = !release.broken && !release.offline;
  res.writeHead(healthy ? 200 : 503).end(JSON.stringify({ healthy, running: !release.broken, version: release.version }));
});
server.listen(boot.healthPort, '127.0.0.1');
const stop = () => { log('stop'); server.closeAllConnections(); server.close(); process.exit(0); };
process.on('message', (m) => { if (m.type === 'shutdown') stop(); });
process.on('disconnect', stop);
`;

/** Writes a payload folder (`node/`, `app/`). */
export function writePayload(dir: string, release: FakeRelease): void {
  mkdirSync(join(dir, 'node', 'bin'), { recursive: true });
  mkdirSync(join(dir, 'app', 'dist', 'lib'), { recursive: true });
  const node = join(dir, 'node', 'bin', 'node');
  writeFileSync(node, `#!/bin/sh\nexec '${process.execPath}' "$@"\n`);
  chmodSync(node, 0o755);
  writeFileSync(
    join(dir, 'app', 'package.json'),
    JSON.stringify({ version: release.version, type: 'module' }),
  );
  writeFileSync(
    join(dir, 'app', 'dist', 'main.js'),
    MAIN.replace(
      '__RELEASE__',
      JSON.stringify({
        version: release.version,
        schema: release.schema ?? 1,
        broken: release.broken === true,
        offline: release.offline === true,
      }),
    ),
  );
  writeFileSync(
    join(dir, 'app', 'dist', 'lib', 'native-check.js'),
    `process.exit(${release.checkFails === true ? '1' : '0'});\n`,
  );
}

/** A host with the package of one version installed, its folders below a temporary one. */
export function fakeHost(o: { healthPort: number; releaseBaseUrl: string; release: FakeRelease }): {
  paths: NativePaths;
  prefix: string;
  setCharging: (count: number | null) => void;
  log: () => string[];
} {
  const prefix = mkdtempSync(join(tmpdir(), 'lc-native-'));
  const paths = nativePaths(process.platform, { LC_NATIVE_PREFIX: prefix });
  for (const dir of [paths.packageDir, paths.config, paths.data, paths.updater, paths.spool]) {
    mkdirSync(dir, { recursive: true });
  }
  if (paths.firewallRequests !== null) mkdirSync(paths.firewallRequests, { recursive: true });
  writePayload(paths.packageDir, o.release);
  const testLog = join(prefix, 'log');
  const testCharging = join(prefix, 'charging');
  writeFileSync(testLog, '');
  writeFileSync(testCharging, '0');
  writeFileSync(
    paths.bootstrap,
    JSON.stringify({
      healthPort: o.healthPort,
      storeFile: join(paths.data, 'lc.db'),
      updates: { kind: 'native', releaseBaseUrl: o.releaseBaseUrl },
      testLog,
      testCharging,
    }),
  );
  return {
    paths,
    prefix,
    setCharging: (count) => {
      writeFileSync(testCharging, JSON.stringify(count));
    },
    log: () => readFileSync(testLog, 'utf8').split('\n').filter(Boolean),
  };
}

export interface ReleaseKey {
  publicKey: KeyObject;
  privateKey: KeyObject;
}
export const releaseKey = (): ReleaseKey => generateKeyPairSync('ed25519');

/** The files of one release as the release page serves them, by file name. */
export function releaseFiles(
  release: FakeRelease,
  platform: string,
  key: ReleaseKey,
  /** Changes the packed tree before it is packed. */
  change?: (dir: string) => string[],
): Map<string, Buffer> {
  const work = mkdtempSync(join(tmpdir(), 'lc-release-'));
  writePayload(work, release);
  const extra = change?.(work) ?? [];
  const name = `evtivity-lc-${release.version}-${platform}.tar.gz`;
  const archive = join(work, name);
  execFileSync('tar', [
    '-czf',
    archive,
    '-C',
    work,
    ...(extra.length > 0 ? extra : ['node', 'app']),
  ]);
  const bytes = readFileSync(archive);
  const manifest = Buffer.from(
    JSON.stringify({
      schemaVersion: 1,
      version: release.version,
      files: [
        {
          name,
          platform,
          size: statSync(archive).size,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        },
      ],
    }),
  );
  return new Map([
    [name, bytes],
    ['release-manifest.json', manifest],
    ['release-manifest.json.sig', sign(null, manifest, key.privateKey)],
  ]);
}
