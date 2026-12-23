// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The conformance runner:
//   npx tsx conformance/runner/cli.ts --mode evtivity|universal [--version 2.1,2.0.1,1.6]
//     [--module B,C] [--filter <regex>] [--concurrency <n>, default 8, Universal 12] [--out <dir>] [--no-extension]
// The image under test is LC_IMAGE (default evtivity-local-controller:conformance). Writes
// <out>/conformance-<mode>.json and prints one line per run. Exit 1 when a v1.0 run failed.

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { arch } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { ALL_CASES } from '../cases/index.js';
import { removeLeftovers } from '../controller/container.js';
import { EVTIVITY_IS } from '../is/evtivity.js';
import { UNIVERSAL_IS } from '../is/universal.js';
import { imageUnderTest } from '../lab.js';
import { buildResults } from './results.js';
import { runLine, runSuite } from './runner.js';
import type { Mode, ModuleId, OcppVersion } from './types.js';
import { CONTENT_HASH, RUNNER_VERSION } from './version.js';

const { values } = parseArgs({
  options: {
    mode: { type: 'string' },
    version: { type: 'string' },
    module: { type: 'string' },
    filter: { type: 'string' },
    concurrency: { type: 'string' },
    out: { type: 'string', default: 'conformance-results' },
    'no-extension': { type: 'boolean', default: false },
    verbose: { type: 'boolean', default: false },
  },
});

const mode = values.mode as Mode | undefined;
if (mode !== 'evtivity' && mode !== 'universal') {
  console.error('usage: cli.ts --mode evtivity|universal [filters]');
  process.exit(2);
}
const root = join(import.meta.dirname, '..', '..');
const image = imageUnderTest();
const platform = process.env['LC_PLATFORM'] ?? `linux/${arch() === 'x64' ? 'amd64' : arch()}`;
const imageId = (() => {
  try {
    return execFileSync('docker', ['image', 'inspect', '--format', '{{.Id}}', image], {
      encoding: 'utf8',
    }).trim();
  } catch {
    return 'unknown';
  }
})();
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string };
const protocolPkg = JSON.parse(
  readFileSync(join(root, 'node_modules', '@evtivity', 'ocpp-protocol', 'package.json'), 'utf8'),
) as { version: string };

const left = await removeLeftovers();
if (left > 0) console.log(`removed ${String(left)} leftover conformance container(s)`);

const is = mode === 'evtivity' ? EVTIVITY_IS : UNIVERSAL_IS;
const started = Date.now();
const runs = await runSuite({
  mode,
  is,
  cases: ALL_CASES,
  platform,
  // Universal cases wait on the default timers (30 s and 60 s), so more run at once there.
  concurrency: Number(values.concurrency ?? (mode === 'universal' ? '12' : '8')),
  filters: {
    ...(values.version === undefined
      ? {}
      : { versions: values.version.split(',') as OcppVersion[] }),
    ...(values.module === undefined ? {} : { modules: values.module.split(',') as ModuleId[] }),
    ...(values.filter === undefined ? {} : { filter: new RegExp(values.filter) }),
    noExtension: values['no-extension'],
  },
  onResult: (def, r) => {
    console.log(runLine(def, r));
    if (r.status === 'Failed' && values.verbose) {
      for (const s of r.steps.filter((x) => x.status === 'Failed')) {
        console.log(`    step ${String(s.n)}: expected ${s.expected}; got ${s.actual}`);
      }
      for (const v of r.violations.slice(0, 3)) {
        console.log(`    schema ${v.connection} ${v.direction}: ${v.problem}`);
      }
    }
  },
  log: (id, line) => {
    if (values.verbose) console.log(`  ${id}: ${line}`);
  },
});

const ran = ALL_CASES.filter((c) => runs.has(c.id));
const results = buildResults(
  {
    mode,
    controller: {
      version: process.env['LC_VERSION'] ?? pkg.version,
      // The controller image's commit; the suite's own checkout says nothing about the image.
      commit: process.env['LC_COMMIT'] ?? 'unknown',
      ...(process.env['LC_TAG'] === undefined ? {} : { tag: process.env['LC_TAG'] }),
      image,
      imageDigests: { [platform]: process.env['LC_IMAGE_DIGEST'] ?? imageId },
    },
    runner: { version: RUNNER_VERSION, contentHash: CONTENT_HASH },
    schemasVersion: protocolPkg.version,
    runDate: new Date().toISOString(),
    ...(process.env['GITHUB_RUN_ID'] === undefined
      ? {}
      : {
          runUrl: `${process.env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${process.env['GITHUB_REPOSITORY'] ?? ''}/actions/runs/${process.env['GITHUB_RUN_ID']}`,
        }),
  },
  is,
  ran.length === ALL_CASES.length ? ALL_CASES : ran,
  runs,
);
const out = values.out;
mkdirSync(out, { recursive: true });
const file = join(out, `conformance-${mode}.json`);
writeFileSync(file, `${JSON.stringify(results, null, 2)}\n`);
const s = results.summary;
console.log(
  `${mode}: v1.0 Passed ${String(s.v1.Passed)}, NA ${String(s.v1.NotApplicable)}, Pending ${String(s.v1.Pending)}, Failed ${String(s.v1.Failed)}; extension Passed ${String(s.extension.Passed)}, Pending ${String(s.extension.Pending)}, Failed ${String(s.extension.Failed)}; requirements Passed ${String(s.requirements.Passed)}, Partly met ${String(s.requirements.PartlyMet)}, Failed ${String(s.requirements.Failed)} (${String(Math.round((Date.now() - started) / 1000))} s) -> ${file}`,
);
// Exit explicitly once the results file is written: a socket or listener a case left open must
// not keep the runner alive (cleanups are bounded and may give up on a stuck socket).
process.exit(s.v1.Failed > 0 ? 1 : 0);
