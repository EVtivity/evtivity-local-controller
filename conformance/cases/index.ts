// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { CaseDefinition } from '../runner/types.js';
import { MODULE_A } from './A/index.js';
import { MODULE_B } from './B/index.js';
import { MODULE_C } from './C/index.js';
import { MODULE_D } from './D/index.js';
import { MODULE_E } from './E/index.js';
import { MODULE_F } from './F/index.js';
import { MODULE_G } from './G/index.js';
import { MODULE_H } from './H/index.js';
import { MODULE_I } from './I/index.js';

/** Every test case of the suite, in id order. */
export const ALL_CASES: readonly CaseDefinition[] = [
  ...MODULE_A,
  ...MODULE_B,
  ...MODULE_C,
  ...MODULE_D,
  ...MODULE_E,
  ...MODULE_F,
  ...MODULE_G,
  ...MODULE_H,
  ...MODULE_I,
].sort((a, b) => (a.id < b.id ? -1 : 1));
