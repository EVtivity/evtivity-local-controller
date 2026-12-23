// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import { StepFailure } from './types.js';

const POLL_MS = 10;

/**
 * A condition wait: resolves as soon as `check` holds, fails the step when it
 * does not hold within the bound. The bound is derived from the timers a case configured.
 */
export async function waitUntil(
  check: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) {
      throw new StepFailure(`timed out after ${String(timeoutMs)} ms waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/**
 * An absence window (LC.015, LC.125, LC.054): the wall-clock window is the
 * stimulus. Fails as soon as `violated` returns a description; passes when the window ends
 * without one, or earlier when `ended` holds (the condition that closes the window).
 */
export async function holdWindow(
  windowMs: number,
  violated: () => string | null,
  ended: () => boolean = () => false,
): Promise<void> {
  const until = Date.now() + windowMs;
  for (;;) {
    const v = violated();
    if (v !== null) throw new StepFailure(v);
    if (ended() || Date.now() >= until) return;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/** Waits until a point in time (a stimulus time from a case's arithmetic, e.g. T0 + 30 s). */
export async function untilTime(at: number): Promise<void> {
  await holdWindow(Math.max(0, at - Date.now()), () => null);
}
