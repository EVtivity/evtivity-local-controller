// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { Mode } from '../runner/types.js';

const REASONS = {
  hardware:
    'The controller encrypts its store and needs encrypted key files. It does not check secure boot and does not keep its keys in a TPM or secure element.',
} as const;

const BOTH: readonly Mode[] = ['evtivity', 'universal'];

/**
 * Requirements the controller meets only in part, one line each: the id, the modes and the
 * reason. When every covering case passes, the published status is Partly met with the reason,
 * never Passed. A requirement that is met in full loses its line.
 */
export const PARTLY_MET: readonly [string, readonly Mode[], string][] = [
  ['LC.018', BOTH, REASONS.hardware],
];

/** Why the requirement is only partly met in the mode, or undefined. */
export function partlyReason(id: string, mode: Mode): string | undefined {
  return PARTLY_MET.find(([i, modes]) => i === id && modes.includes(mode))?.[2];
}
