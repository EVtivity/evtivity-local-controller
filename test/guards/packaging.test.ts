// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// What the installer scripts do on macOS and what the signing step refuses, run with stand-ins:
// nothing is installed. The Linux scripts run in packaging/linux/smoke.sh.

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../..');
const script = (name: string): string =>
  readFileSync(join(ROOT, 'packaging/macos/scripts', name), 'utf8');
/** The part of a script from one text up to another. */
function part(text: string, from: string, to: string): string {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  if (start < 0 || end < 0) throw new Error(`the script does not hold ${from}`);
  return text.slice(start, end);
}

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'lc-packaging-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});
function command(name: string, text: string): void {
  writeFileSync(join(dir, name), `#!/bin/sh\n${text}\n`);
  chmodSync(join(dir, name), 0o755);
}
const sh = (text: string): { status: number | null; out: string } => {
  const run = spawnSync('/bin/sh', ['-ec', text], {
    encoding: 'utf8',
    env: { PATH: `${dir}:/usr/bin:/bin` },
  });
  return { status: run.status, out: `${run.stdout}${run.stderr}` };
};

describe('the macOS installation', () => {
  const load = part(script('postinstall'), 'load() {', 'if [ -f "$state/config');
  const launchctl = (ends: number): void => {
    // `print` finds the old job until it was asked `ends` times.
    command(
      'launchctl',
      `echo "$1" >> ${dir}/calls
       [ "$1" != print ] || [ "$(grep -c print ${dir}/calls)" -lt ${String(ends)} ]`,
    );
    command('sleep', ':');
  };
  const calls = (): string[] => readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n');

  it('M5 loads a job only after the old one has ended', () => {
    launchctl(4);
    expect(sh(`${load}\nload x`).status).toBe(0);
    expect(calls()).toEqual(['enable', 'print', 'print', 'print', 'print', 'bootstrap']);
  });

  it('M5 gives up on an old job that never ends', () => {
    launchctl(1_000);
    expect(sh(`${load}\nload x`)).toMatchObject({ status: 1 });
    expect(calls()).not.toContain('bootstrap');
    expect(calls().length).toBeLessThan(50);
  });

  const at = (text: string): string => text.replaceAll('/usr/local/evtivity-lc', dir);
  const version = (folder: string, text: string): void => {
    mkdirSync(join(dir, folder), { recursive: true });
    writeFileSync(join(dir, folder, 'version'), text);
  };
  const before = (): string =>
    at(part(`${script('preinstall')}#end`, '# What an installation left', '#end'));
  const after = (): string => at(part(script('postinstall'), 'package=', '"$lc" updater'));

  it('L4 keeps the old files until all new ones are there', () => {
    version('package', 'old');
    version('package.new', 'half of an earlier try');
    expect(sh(before()).status).toBe(0);
    expect(existsSync(join(dir, 'package.new'))).toBe(false);
    expect(readFileSync(join(dir, 'package', 'version'), 'utf8')).toBe('old');
    version('package.new', 'new');
    expect(sh(after()).status).toBe(0);
    expect(readFileSync(join(dir, 'package', 'version'), 'utf8')).toBe('new');
    expect(existsSync(join(dir, 'package.old'))).toBe(false);
    // Stopped between the two renames: the next one starts from the old files.
    version('package.old', 'old');
    rmSync(join(dir, 'package'), { recursive: true });
    expect(sh(before()).status).toBe(0);
    expect(readFileSync(join(dir, 'package', 'version'), 'utf8')).toBe('old');
  });
});

describe('the signing step', () => {
  const sign = (keys: string[], key: string): { status: number | null; out: string } => {
    const file = join(dir, 'keys.json');
    writeFileSync(file, JSON.stringify({ keys }));
    mkdirSync(join(dir, 'release'), { recursive: true });
    writeFileSync(join(dir, 'release', 'evtivity-lc-1.0.0-linux-x64.tar.gz'), 'x');
    const run = spawnSync(
      process.execPath,
      [join(ROOT, 'packaging/sign-release.mjs'), 'manifest', join(dir, 'release')],
      { encoding: 'utf8', env: { LC_KEYS: file, RELEASE_MANIFEST_KEY: key } },
    );
    return { status: run.status, out: `${run.stdout}${run.stderr}` };
  };
  const pair = (): { pub: string; key: string } => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    return {
      pub: publicKey.export({ type: 'spki', format: 'pem' }),
      key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    };
  };

  it('M3 signs only when controllers get the spare key too', () => {
    const [current, spare] = [pair(), pair()];
    expect(sign([current.pub, spare.pub], current.key).status).toBe(0);
    expect(sign([current.pub], current.key).out).toContain('must hold two keys');
    expect(sign([current.pub, current.pub], current.key).out).toContain('must hold two keys');
    // The spare signs once the current one is out of use.
    expect(sign([current.pub, spare.pub], spare.key).status).toBe(0);
  });
});
