// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The example unit mounts every folder the example bootstrap file names and publishes its ports.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

const DOCKER = path.resolve(import.meta.dirname, '../../docker');

it('the example unit fits the example bootstrap file', () => {
  const unit = readFileSync(path.join(DOCKER, 'updater/evtivity-lc.service'), 'utf8');
  const text = readFileSync(path.join(DOCKER, 'bootstrap.universal.example.json'), 'utf8');
  const example = JSON.parse(text) as {
    stationListen: { port: number };
    admin: { port: number };
    stationTls: Record<string, string>;
    storeFile: string;
    updates: { spoolDir: string };
    keys: { passphraseFile: string; storeKeyFile: string };
  };
  const mounts = [...unit.matchAll(/-v [^:\s]+:([^:\s]+)/g)].map((m) => m[1] ?? '');
  const files = [
    /LC_BOOTSTRAP_FILE=(\S+)/.exec(unit)?.[1] ?? '',
    ...Object.values(example.stationTls),
    example.storeFile,
    `${example.updates.spoolDir}/request.json`,
    example.keys.passphraseFile,
    example.keys.storeKeyFile,
  ];
  expect(files.filter((f) => !mounts.includes(path.posix.dirname(f)))).toEqual([]);
  for (const port of [example.stationListen.port, example.admin.port]) {
    expect(unit).toContain(`-p ${String(port)}:${String(port)} `);
  }
});
