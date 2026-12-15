// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// The shared loop of the mutation runners (review finding I9). Before any mutation it runs every
// guarding test command once unmutated and stops when one fails: a red baseline would count every
// mutation as killed. A mutation counts as KILLED only when a test assertion fails (Vitest's JSON
// report counts a failed test; the updater shell test prints a `FAIL <check>` line). A
// syntax or import error fails the suite without a failed test, so it counts as SURVIVED.
// One runner at a time per worktree: the runners mutate the same files (a lock file refuses a
// second one).

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface Mutation {
  name: string;
  file: string;
  from: string;
  to: string;
  /** Vitest test paths that guard the rule. */
  tests: string[];
  /** A command run instead of Vitest (the updater's shell test). */
  command?: string[];
}

const LOCK = '.mutation.lock';

/** What one run of a guarding command found. */
type Outcome = 'passed' | 'assertion' | 'error';

function runVitest(tests: string[], report: string): Outcome {
  rmSync(report, { force: true });
  const run = spawnSync(
    'npx',
    ['vitest', 'run', ...tests, '--reporter=json', `--outputFile=${report}`],
    { stdio: 'ignore', env: { ...process.env, NO_COLOR: '1', FORCE_COLOR: '0' } },
  );
  let failedTests: number;
  try {
    const json = JSON.parse(readFileSync(report, 'utf8')) as { numFailedTests?: number };
    failedTests = json.numFailedTests ?? 0;
  } catch {
    return 'error'; // No report: Vitest itself failed.
  }
  if (failedTests > 0) return 'assertion';
  return run.status === 0 ? 'passed' : 'error';
}

function runCommand(command: string[]): Outcome {
  const [cmd, ...args] = command;
  const run = spawnSync(cmd ?? 'false', args, {
    encoding: 'utf8',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const output = `${run.stdout}${run.stderr}`;
  if (/^FAIL /m.test(output) || /\b[1-9]\d* failed\b/.test(output)) return 'assertion';
  return run.status === 0 ? 'passed' : 'error';
}

/** Runs the mutations (all, or those named on the command line) and exits 1 when one survives. */
export function runMutations(mutations: Mutation[], argv: string[]): never {
  const only = argv.slice(2);
  const chosen = mutations.filter(
    (m) => only.length === 0 || only.includes(m.name.split(' ')[0] ?? ''),
  );
  try {
    writeFileSync(LOCK, String(process.pid), { flag: 'wx' });
  } catch {
    console.log(`another mutation runner holds ${LOCK}; run one at a time`);
    process.exit(1);
  }
  const work = mkdtempSync(join(tmpdir(), 'lc-mutation-'));
  const report = join(work, 'report.json');
  const run = (m: Mutation): Outcome =>
    m.command === undefined ? runVitest(m.tests, report) : runCommand(m.command);
  let failed = 0;
  try {
    // Baseline: every distinct guarding command passes unmutated.
    const seen = new Set<string>();
    for (const m of chosen) {
      const key = JSON.stringify(m.command ?? m.tests);
      if (seen.has(key)) continue;
      seen.add(key);
      const outcome = run(m);
      if (outcome !== 'passed') {
        console.log(`BASELINE FAILED (${outcome}): ${key}`);
        failed++;
      }
    }
    for (const m of failed > 0 ? [] : chosen) {
      const original = readFileSync(m.file, 'utf8');
      if (original.split(m.from).length !== 2) {
        console.log(`${m.name} NOT APPLICABLE (source changed)`);
        failed++;
        continue;
      }
      writeFileSync(m.file, original.replace(m.from, m.to));
      let outcome: Outcome;
      try {
        outcome = run(m);
      } finally {
        writeFileSync(m.file, original);
      }
      const killed = outcome === 'assertion';
      console.log(
        `${m.name} ${killed ? 'KILLED' : outcome === 'error' ? 'SURVIVED (error, no assertion failed)' : 'SURVIVED'}`,
      );
      if (!killed) failed++;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(LOCK, { force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
}
