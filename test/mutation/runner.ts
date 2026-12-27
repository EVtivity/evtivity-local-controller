// Copyright (c) 2026-2027 EVtivity. All rights reserved.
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

/** A controller mode (`src/testing/modes.ts`). */
export type Mode = 'universal' | 'evtivity';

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
   * Mode-specific code: the modes whose run (MUTATION_MODE) includes this mutation. Absent: shared
   * code, which runs the same in both modes and is covered by the default run only.
   */
  modes?: readonly Mode[];
  /** Extra Vitest files for a mode run, and an integration command that replaces `command`. */
  modeTests?: string[];
  modeCommand?: string[];
}

/** The command that runs one integration file. */
export function integration(file: string): string[] {
  return ['npm', 'run', 'test:integration', '--', `test/integration/${file}.test.ts`];
}

/**
 * Tags the mode-specific mutations by their id (the first word of the name): each id with the
 * modes whose run includes it. Every other mutation stays shared. Throws on an unknown id.
 */
export function withModes(
  mutations: Mutation[],
  tags: Record<string, readonly Mode[]>,
): Mutation[] {
  const id = (m: Mutation): string => m.name.split(' ')[0] ?? '';
  const known = new Set(mutations.map(id));
  const unknown = Object.keys(tags).filter((t) => !known.has(t));
  if (unknown.length > 0) throw new Error(`mode tags name no mutation: ${unknown.join(' ')}`);
  return mutations.map((m) => {
    const modes = tags[id(m)];
    return modes === undefined ? m : { ...m, modes };
  });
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
 * MUTATION_MODE=universal or evtivity runs only the mode-specific mutations of that mode (owner
 * decision 2026-12-20: shared mutations run in the default run only, no extra per-mode passes). Each runs against its tests and
 * its mode targets; in the both-mode files above only the tests whose name holds `<mode> mode`
 * (any case: `Universal mode wiring` counts) run, other files run whole. Shared mutations are
 * listed as covered by the default run, which runs every mutation against every guarding test.
 */
const MODE_ENV = process.env['MUTATION_MODE'];
if (MODE_ENV !== undefined && MODE_ENV !== 'universal' && MODE_ENV !== 'evtivity') {
  console.log(`MUTATION_MODE must be universal or evtivity, not ${MODE_ENV}`);
  process.exit(1);
}
const MODE: Mode | undefined = MODE_ENV;
/**
 * The test name pattern of a mode run, any case (`universal mode`, `Universal mode wiring`,
 * `EVtivity mode`): Vitest's -t pattern is a case-sensitive regular expression.
 */
const MODE_PATTERNS: Record<Mode, string> = {
  universal: '[Uu]niversal mode',
  evtivity: '[Ee][Vv]tivity mode',
};
const MODE_PATTERN = MODE === undefined ? undefined : MODE_PATTERNS[MODE];

function inModeFiles(target: string): boolean {
  return MODE_FILES.some((f) => target.endsWith(f));
}

/** The targets of a mutation in the mode run, or null when the run does not include it. */
function modeTargets(m: Mutation): { tests: string[]; command?: string[] } | null {
  if (MODE === undefined || m.modes?.includes(MODE) !== true) return null;
  const tests = [...m.tests, ...(m.modeTests ?? [])];
  const command = m.modeCommand ?? m.command;
  return { tests, ...(command === undefined ? {} : { command }) };
}

const LOCK = '.mutation.lock';

/** What one run of a guarding command found. */
type Outcome = 'passed' | 'assertion' | 'error';

/** Runs Vitest on the files; `pattern` keeps only the tests whose full name matches. */
function runVitest(tests: string[], report: string, pattern?: string): Outcome {
  rmSync(report, { force: true });
  const filter = pattern === undefined ? [] : ['-t', pattern];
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
  // MUTATION_CHECK=1: only list the mutations whose source text no longer applies (fast, no test
  // runs), e.g. after a refactor of the code they break.
  if (process.env['MUTATION_CHECK'] === '1') {
    const stale = chosen.filter((m) => readFileSync(m.file, 'utf8').split(m.from).length !== 2);
    for (const m of stale) console.log(`${m.name} NOT APPLICABLE (source changed)`);
    console.log(`${String(chosen.length - stale.length)} of ${String(chosen.length)} apply`);
    process.exit(stale.length > 0 ? 1 : 0);
  }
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
    const both = t.tests.filter(inModeFiles);
    const single = t.tests.filter((f) => !inModeFiles(f));
    const outcomes: Outcome[] = [];
    if (both.length > 0) outcomes.push(runVitest(both, report, MODE_PATTERN));
    if (single.length > 0) outcomes.push(runVitest(single, report));
    if (t.command !== undefined)
      outcomes.push(
        runCommand(
          t.command.some(inModeFiles) ? [...t.command, '-t', MODE_PATTERN ?? ''] : t.command,
        ),
      );
    if (outcomes.includes('assertion')) return 'assertion';
    return outcomes.includes('error') ? 'error' : 'passed';
  };
  const run = MODE === undefined ? runPlain : runMode;
  const skipped = (m: Mutation): boolean => MODE !== undefined && modeTargets(m) === null;
  const shared = chosen.filter((m) => MODE !== undefined && m.modes === undefined);
  const otherMode = chosen.filter((m) => skipped(m) && m.modes !== undefined);
  let failed = 0;
  let killedCount = 0;
  try {
    // Baseline: every distinct guarding command passes unmutated.
    const seen = new Set<string>();
    for (const m of chosen.filter((c) => !skipped(c))) {
      const key = JSON.stringify(MODE === undefined ? (m.command ?? m.tests) : modeTargets(m));
      if (seen.has(key)) continue;
      seen.add(key);
      const outcome = run(m);
      if (outcome !== 'passed') {
        console.log(`BASELINE FAILED (${outcome}): ${key}`);
        failed++;
      }
    }
    for (const m of failed > 0 ? [] : chosen.filter((c) => !skipped(c))) {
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
      if (killed) killedCount++;
      else failed++;
    }
    const ran = chosen.length - shared.length - otherMode.length;
    if (failed === 0 || killedCount > 0)
      console.log(`${String(killedCount)} of ${String(ran)} killed`);
    if (MODE !== undefined) {
      console.log(
        `${String(shared.length)} shared mutations not run here: the default run (no MUTATION_MODE) covers them`,
      );
      if (otherMode.length > 0)
        console.log(`${String(otherMode.length)} mutations of the other mode only`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(LOCK, { force: true });
  }
  process.exit(failed === 0 ? 0 : 1);
}
