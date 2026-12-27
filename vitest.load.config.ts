// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { defineConfig } from 'vitest/config';

/** The store load test (plan Task 2.9): one file, nothing in parallel with it. */
export default defineConfig({
  test: {
    include: ['test/load/**/*.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 300_000,
    hookTimeout: 60_000,
  },
});
