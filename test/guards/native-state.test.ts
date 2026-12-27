// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The state files of a native install have one reader and writer each (native installers, safety
// spec 9.2): other code that names one could decide on a state the updater does not know about.

import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = path.resolve(import.meta.dirname, '../..');
const OWNERS: [RegExp, string[]][] = [
  [/['"`/](?:active|state|stage|store-refused)\.json/, ['src/native/state-files.ts']],
  [/['"`]\.complete/, ['src/native/state-files.ts']],
  // `setup` removes the record with the store it belongs to.
  [/['"`/]launcher\.json/, ['src/native/store-snapshot.ts', 'src/native/setup.ts']],
  [/\bwriteState\(/, ['src/native/state-files.ts', 'src/native/updater.ts']],
  [
    /\bwriteActive\(/,
    ['src/native/state-files.ts', 'src/native/updater.ts', 'src/native/stage-package.ts'],
  ],
  // The launcher is the only thing that starts a release.
  [/\bnodeBinary\(/, ['src/native/paths.ts', 'src/native/launcher.ts', 'src/native/extract.ts']],
];

function findings(files: [string, string][]): string[] {
  return files.flatMap(([file, text]) =>
    OWNERS.filter(([name, owners]) => name.test(text) && !owners.includes(file)).map(
      ([name]) => `${file} ${String(name)}`,
    ),
  );
}

describe('the state files of a native install', () => {
  it('are read and written only by their owners', () => {
    const files = globSync('src/**/*.ts', { cwd: ROOT })
      .filter((f) => !/\.test\.ts$|^src\/testing\//.test(f))
      .map((f): [string, string] => [f, readFileSync(path.join(ROOT, f), 'utf8')]);
    expect(files.length).toBeGreaterThan(100);
    expect(findings(files)).toEqual([]);
  });

  it('finds another user', () => {
    expect(findings([['src/admin/x.ts', "readFile(join(dir, 'state.json'))"]])).toHaveLength(1);
    expect(findings([['src/native/cli.ts', 'await writeActive(paths, release)']])).toHaveLength(1);
  });
});
