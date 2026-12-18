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
  /**
   * Extra targets for a run in one mode (MUTATION_MODE): Vitest files and an integration command
   * whose tests run in both modes under a `<mode> mode` describe.
   */
  modeTests?: string[];
  modeCommand?: string[];
}

/** The command that runs one integration file. */
export function integration(file: string): string[] {
  return ['npm', 'run', 'test:integration', '--', `test/integration/${file}.test.ts`];
}

/** Gives the mutations of shared code these both-mode targets for a run in one mode. */
export function inBothModes(
  mutations: Mutation[],
  shared: (m: Mutation) => boolean,
  targets: { modeTests?: string[]; modeCommand?: string[] },
): Mutation[] {
  return mutations.map((m) => (shared(m) ? { ...m, ...targets } : m));
}

/** Test files whose tests run in both modes, each under a `<mode> mode` describe. */
const MODE_FILES = [
  'test/property/member-guard.test.ts',
  'test/integration/relay.test.ts',
  'test/integration/offline.test.ts',
  'test/integration/firmware.test.ts',
  'test/integration/process.test.ts',
  'test/integration/profile3.test.ts',
  'test/integration/universal.test.ts',
];

/**
 * MUTATION_MODE=universal or evtivity runs each mutation against only the tests of that mode in
 * MODE_FILES (owner requirement: shared code is killed in each mode). A mutation with no such
 * test is listed as having none, not counted as a survivor.
 */
const MODE = process.env['MUTATION_MODE'];
const MODE_PATTERN = MODE === undefined ? undefined : `${MODE} mode`;

function inModeFiles(target: string): boolean {
  return MODE_FILES.some((f) => target.endsWith(f));
}

/** The targets of a mutation in the mode run, or null when it has none there. */
function modeTargets(m: Mutation): { tests: string[]; command?: string[] } | null {
  const tests = [...m.tests.filter(inModeFiles), ...(m.modeTests ?? [])];
  const command =
    m.modeCommand ??
    (m.command !== undefined && m.command.some(inModeFiles) ? m.command : undefined);
  if (tests.length === 0 && command === undefined) return null;
  return { tests, ...(command === undefined ? {} : { command }) };
}

const LOCK = '.mutation.lock';

/** What one run of a guarding command found. */
type Outcome = 'passed' | 'assertion' | 'error';

function runVitest(tests: string[], report: string): Outcome {
  rmSync(report, { force: true });
  const filter = MODE_PATTERN === undefined ? [] : ['-t', MODE_PATTERN];
  const run = spawnSync(
    'npx',
    ['vitest', 'run', ...tests, ...filter, '--reporter=json', `--outputFile=${report}`],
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
  const runPlain = (m: Mutation): Outcome =>
    m.command === undefined ? runVitest(m.tests, report) : runCommand(m.command);
  /** In a mode run: killed when any of the mode's targets fails on an assertion. */
  const runMode = (m: Mutation): Outcome => {
    const t = modeTargets(m);
    if (t === null) return 'passed';
    const outcomes: Outcome[] = [];
    if (t.tests.length > 0) outcomes.push(runVitest(t.tests, report));
    if (t.command !== undefined)
      outcomes.push(runCommand([...t.command, '-t', MODE_PATTERN ?? '']));
    if (outcomes.includes('assertion')) return 'assertion';
    return outcomes.includes('error') ? 'error' : 'passed';
  };
  const run = MODE === undefined ? runPlain : runMode;
  const none = (m: Mutation): boolean => MODE !== undefined && modeTargets(m) === null;
  let failed = 0;
  try {
    // Baseline: every distinct guarding command passes unmutated.
    const seen = new Set<string>();
    for (const m of chosen.filter((c) => !none(c))) {
      const key = JSON.stringify(MODE === undefined ? (m.command ?? m.tests) : modeTargets(m));
      if (seen.has(key)) continue;
      seen.add(key);
      const outcome = run(m);
      if (outcome !== 'passed') {
        console.log(`BASELINE FAILED (${outcome}): ${key}`);
        failed++;
      }
    }
    for (const m of failed > 0 ? [] : chosen) {
      if (none(m)) {
        console.log(`${m.name} NO ${String(MODE)} MODE TEST`);
        continue;
      }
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
        `${m.name}${MODE === undefined ? '' : ` [${MODE}]`} ${killed ? 'KILLED' : outcome === 'error' ? 'SURVIVED (error, no assertion failed)' : 'SURVIVED'}`,
      );
      if (!killed) failed++;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(LOCK, { force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
}
