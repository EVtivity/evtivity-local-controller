// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Runs an unpacked installer payload without installing it: everything below a temporary folder, on
// free ports, as the current user. The payload's own Node.js runs its own launcher, updater and
// controller with the real encrypted store; this process plays the service manager. Checks setup,
// a restart, an upgrade with the configuration unchanged, and a broken version going back.
//
// Usage: node --import tsx test/smoke/native-payload.ts <package tree>
//   e.g. packaging/out/darwin-arm64's installed form: a folder with package/ and keys/

import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativePaths, nodeBinary } from '../../src/native/paths.js';
import { setup } from '../../src/native/setup.js';
import { stagePackage } from '../../src/native/stage-package.js';
import { AdminClient } from '../../src/testing/admin-client.js';
import { freePort } from '../../src/testing/station.js';

const tree = process.argv[2];
if (tree === undefined) throw new Error('usage: native-payload.ts <package tree>');
const prefix = mkdtempSync(join(tmpdir(), 'lc-payload-'));
const env = { ...process.env, LC_NATIVE_PREFIX: prefix };
const paths = nativePaths(process.platform, env);
cpSync(tree, paths.root, { recursive: true });
for (const dir of [paths.config, paths.data, paths.updater, paths.spool, paths.firewallRequests]) {
  if (dir !== null) mkdirSync(dir, { recursive: true });
}

const children = new Map<string, ChildProcess>();
let output = '';
let running = true;
/** A service: started again whenever it ends, as launchd and systemd do. */
function service(...args: string[]): void {
  const name = args.join(' ');
  const cli = join(paths.packageDir, 'app', 'dist', 'native', 'cli.js');
  const child = spawn(nodeBinary(paths.packageDir), ['--use-system-ca', cli, ...args], {
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (chunk: Buffer) => (output += chunk.toString('utf8')));
  }
  children.set(name, child);
  child.once('exit', () => {
    if (running)
      setTimeout(() => {
        service(...args);
      }, 200);
  });
}

const settings = () =>
  JSON.parse(readFileSync(paths.bootstrap, 'utf8')) as {
    healthPort: number;
    admin: { port: number };
  };
async function runs(version: string, healthy = true, ms = 60_000): Promise<void> {
  const url = `http://127.0.0.1:${String(settings().healthPort)}/healthz`;
  for (const end = Date.now() + ms; ;) {
    const state = (await fetch(url).then(
      (r) => r.json(),
      () => null,
    )) as { healthy: boolean; version: string } | null;
    if (state?.version === version && (!healthy || state.healthy)) return;
    if (Date.now() > end)
      throw new Error(`version ${version} does not run\n${output.slice(-4000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
const configuration = (): string =>
  readdirSync(paths.config, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name))
    .sort()
    .map((f) => `${f} ${createHash('sha256').update(readFileSync(f)).digest('hex')}`)
    .join('\n');
function check(ok: boolean, what: string): void {
  if (!ok) throw new Error(`FAIL ${what}\n${output.slice(-4000)}`);
  console.log(`  ${what}`);
}
/** What a package upgrade leaves: other files in the package folder. */
async function upgrade(version: string, broken = false): Promise<string> {
  const app = join(paths.packageDir, 'app');
  const manifest = JSON.parse(readFileSync(join(app, 'package.json'), 'utf8')) as object;
  // New files, not changed ones: the release copies are hard links to the old ones.
  const replace = (file: string, text: string): void => {
    rmSync(file);
    writeFileSync(file, text);
  };
  replace(join(app, 'package.json'), JSON.stringify({ ...manifest, version }));
  if (broken) {
    const file = join(app, 'dist', 'lib', 'health.js');
    const text = readFileSync(file, 'utf8');
    const works = 'return state.stationServer && state.adminPage';
    if (!text.includes(works)) throw new Error('health.js changed');
    replace(file, text.replace(works, 'return false'));
  }
  return (await stagePackage(paths)).result;
}

try {
  const { version } = await stagePackage(paths);
  await setup(
    { dnsName: 'localhost', identity: 'LC-PAYLOAD' },
    {
      paths,
      platform: process.platform,
      print: () => undefined,
      service: {
        stop: () => Promise.resolve(),
        state: () => Promise.resolve('running'),
        start: async () => {
          // Free ports instead of 8443, 9443 and 8081: other controllers may run on this host.
          const text = readFileSync(paths.bootstrap, 'utf8');
          const file = JSON.parse(text) as {
            stationListen: { port: number };
            admin: { port: number };
            healthPort?: number;
          };
          file.stationListen.port = await freePort();
          file.admin.port = await freePort();
          file.healthPort = await freePort();
          writeFileSync(paths.bootstrap, JSON.stringify(file));
          service('run');
          service('updater', 'loop');
        },
      },
      running: () => Promise.resolve(false),
      portTaken: () => Promise.resolve(false),
      waitHealthy: () => runs(version).then(() => true),
    },
  );
  check(
    true,
    `version ${version} runs on ${process.platform}-${process.arch} with its own Node.js`,
  );

  const admin = new AdminClient(
    settings().admin.port,
    readFileSync(join(paths.config, 'station.crt'), 'utf8'),
    'localhost',
  );
  const code = readFileSync(join(paths.data, 'admin-first-run-code'), 'utf8').trim();
  const password = 'correct horse battery staple 1';
  await admin.send('POST', '/setup', { code, password });
  const signIn = { user: 'admin', password };
  check(
    (await admin.send('POST', '/sign-in', signIn)).status === 303,
    'the admin page takes the first-run code and a password',
  );

  const before = configuration();
  const first = children.get('run')?.pid;
  check((await upgrade('99.0.0')) === 'waiting', 'an upgrade waits for the updater');
  await runs('99.0.0');
  check(children.get('run')?.pid !== first, 'the updater switched the controller');
  check(configuration() === before, 'the configuration files are unchanged');
  check(
    (await admin.send('POST', '/sign-in', signIn)).status === 303,
    'the admin account is still there',
  );

  await upgrade('99.0.1', true);
  await runs('99.0.1', false);
  // Its ten minutes are counted as watched while the updater is stopped.
  const state = join(paths.updater, 'state.json');
  const updater = children.get('updater loop');
  running = false;
  updater?.kill('SIGTERM');
  await new Promise((resolve) => updater?.once('exit', resolve));
  running = true;
  const value = JSON.parse(readFileSync(state, 'utf8')) as { switch: { watchedMs: number } };
  value.switch.watchedMs = 600_000;
  writeFileSync(state, JSON.stringify(value));
  service('updater', 'loop');
  await runs('99.0.0');
  check(configuration() === before, 'a broken version went back, the configuration unchanged');
  check(existsSync(join(paths.data, 'lc.db')), 'the store is in place');
  console.log('PASS');
} finally {
  running = false;
  await Promise.all(
    [...children.values()].map(async (child) => {
      if (child.exitCode !== null) return;
      const gone = new Promise((resolve) => child.once('exit', resolve));
      child.kill('SIGTERM');
      await gone;
    }),
  );
  rmSync(prefix, { recursive: true, force: true });
}
