// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

// Mutation check of the release gate on the bundled shared packages (LCD-75): each mutation breaks
// one check of release_check_shared_packages in scripts/release-version.sh, or its call in
// scripts/release.sh, runs the release script tests, expects them to fail, and restores the file.
// Prints KILLED or SURVIVED per mutation; exit 1 when one survives or no longer applies.
// Usage: npx tsx test/mutation/release.ts [R1 R2 ...]

import { runMutations, type Mutation } from './runner.js';

const GATE = 'scripts/release-version.sh';
const GATE_TESTS = ['bash', 'scripts/release-version.test.sh'];
const RELEASE_TESTS = ['bash', 'scripts/release.test.sh'];

const MUTATIONS: Mutation[] = [
  {
    name: 'R1 stale tarball in vendor/ accepted',
    file: GATE,
    from: '      if (!expected.includes(file)) problems.push(',
    to: '      if (false) problems.push(',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R2 missing tarball accepted',
    file: GATE,
    from: '        problems.push(`${file} is missing`);',
    to: '',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R3 tarball version not read',
    file: GATE,
    from: ' || inner?.version !== version) {',
    to: ') {',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R4 tarball package name not read',
    file: GATE,
    from: 'if (inner?.name !== name || ',
    to: 'if (',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R5 package.json pin not checked',
    file: GATE,
    from: '      if (pinned !== spec) {',
    to: '      if (false) {',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R6 lock version not checked',
    file: GATE,
    from: 'if (locked?.version !== version || ',
    to: 'if (',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R7 lock source not checked',
    file: GATE,
    from: ' || locked?.resolved !== spec',
    to: '',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R8 lock integrity not checked',
    file: GATE,
    from: ' || locked?.integrity !== integrity',
    to: '',
    tests: [],
    command: GATE_TESTS,
  },
  {
    name: 'R9 release.sh skips the gate',
    file: 'scripts/release.sh',
    from: 'if ! release_check_shared_packages "$TAG"; then',
    to: 'if false; then',
    tests: [],
    command: RELEASE_TESTS,
  },
];
// No mutation of the "vendor/ is missing" line: each tarball is then reported missing too, so the
// line only names the cause; no test can tell it apart.

runMutations(MUTATIONS, process.argv);
