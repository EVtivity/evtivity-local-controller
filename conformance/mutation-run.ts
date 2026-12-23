// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// One mutation check run against the image: builds dist/ from the current src/
// (the mutation runner has the mutation in place), mounts it over the image's /app/dist, runs the
// named cases on OCPP 2.1 in each mode, and prints `FAIL <case> <mode>` for every Failed run.
//   npx tsx conformance/mutation-run.ts --cases TC_LC_B_02,TC_LC_C_01 [--modes evtivity,universal]
// MUTATION_MODE (the mutation runner's mode run) narrows the modes. Exit 1 when a case failed.

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { resultsSchema } from './runner/results.js';
import type { Mode } from './runner/types.js';

const { values } = parseArgs({
  options: {
    cases: { type: 'string' },
    modes: { type: 'string', default: 'evtivity,universal' },
    version: { type: 'string', default: '2.1' },
  },
});
const cases = (values.cases ?? '').split(',').filter((c) => c !== '');
if (cases.length === 0) {
  console.error('usage: mutation-run.ts --cases <ids> [--modes evtivity,universal]');
  process.exit(2);
}
const only = process.env['MUTATION_MODE'];
const modes = values.modes
  .split(',')
  .filter((m): m is Mode => m === 'evtivity' || m === 'universal')
  .filter((m) => only === undefined || m === only);
const root = join(import.meta.dirname, '..');
const work = mkdtempSync(join(tmpdir(), 'lc-conf-mut-'));
let failed = 0;
try {
  const dist = join(work, 'dist');
  execFileSync('npx', ['tsc', '-p', 'tsconfig.build.json', '--outDir', dist], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  execFileSync('chmod', ['-R', 'a+rX', work]);
  for (const mode of modes) {
    const out = join(work, mode);
    spawnSync(
      'npx',
      [
        'tsx',
        'conformance/runner/cli.ts',
        '--mode',
        mode,
        '--filter',
        `^(${cases.join('|')})$`,
        '--version',
        values.version,
        '--no-extension',
        '--concurrency',
        '4',
        '--out',
        out,
      ],
      {
        cwd: root,
        stdio: 'ignore',
        env: { ...process.env, LC_DIST_OVERRIDE: dist, NO_COLOR: '1', FORCE_COLOR: '0' },
      },
    );
    const file = resultsSchema.parse(
      JSON.parse(readFileSync(join(out, `conformance-${mode}.json`), 'utf8')),
    );
    for (const r of file.results) {
      if (r.status === 'Failed') {
        failed++;
        console.log(`FAIL ${r.id} ${mode}`);
      } else {
        console.log(`${r.status} ${r.id} ${mode}`);
      }
    }
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}
process.exitCode = failed > 0 ? 1 : 0;
