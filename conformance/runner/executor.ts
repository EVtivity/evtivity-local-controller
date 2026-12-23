// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

import type { ImplementationStatement } from '../is/types.js';
import {
  PendingSignal,
  StepFailure,
  type CaseContext,
  type CaseDefinition,
  type RunResult,
  type RunVariant,
  type SchemaViolation,
  type StepResult,
} from './types.js';

/** A run that exceeds its budget by more than this share fails. */
export const BUDGET_OVERRUN = 1.5;

/** Bound for the cleanups of one run (containers, sockets). */
const CLEANUP_MS = 60_000;

/** True when a run of the variant is an extension result (OCPP 1.6 or TC_LC_F_05). */
export function isExtension(def: CaseDefinition, variant: RunVariant): boolean {
  return def.extension === true || variant.version === '1.6';
}

/**
 * Runs one variant of a case: Not applicable from the IS without running,
 * otherwise the body with its steps, cleanups and the strict schema check of every frame. A step
 * failure, a schema violation, a timeout or an internal error is Failed; `ctx.pending` is Pending.
 */
export async function runVariant(
  def: CaseDefinition,
  variant: RunVariant,
  is: ImplementationStatement,
  platform: string,
  log: (line: string) => void = () => undefined,
): Promise<RunResult> {
  const base = { ...variant, platform, extension: isExtension(def, variant) };
  const applicability = def.applicability(variant.mode, is);
  if (!applicability.applies) {
    return {
      ...base,
      status: 'NotApplicable',
      durationMs: 0,
      steps: [],
      violations: [],
      notApplicable: {
        item: applicability.item,
        reason: applicability.reason,
        quote: applicability.quote,
      },
    };
  }
  const steps: StepResult[] = [];
  const violations: SchemaViolation[] = [];
  const cleanups: (() => Promise<void> | void)[] = [];
  const controller = new AbortController();
  const budget = def.budgetMs(variant);
  const ctx: CaseContext = {
    ...variant,
    is,
    violations,
    signal: controller.signal,
    async step(n, expected, check) {
      try {
        const actual = await check();
        steps.push({ n, expected, actual, status: 'Passed' });
      } catch (err) {
        const actual = err instanceof Error ? err.message : String(err);
        if (!(err instanceof PendingSignal)) steps.push({ n, expected, actual, status: 'Failed' });
        throw err;
      }
    },
    notApplicableStep(n, expected, reason) {
      steps.push({ n, expected, actual: reason, status: 'NotApplicable' });
    },
    defer(cleanup) {
      cleanups.push(cleanup);
    },
    pending(reason) {
      throw new PendingSignal(reason);
    },
    log,
  };
  const started = Date.now();
  let status: RunResult['status'] = 'Passed';
  let message: string | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      def.run(ctx),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          // Reject before the abort: a body that settles on the abort must not win the race.
          reject(
            new StepFailure(
              `exceeded its budget of ${String(budget)} ms by more than ${String((BUDGET_OVERRUN - 1) * 100)} percent`,
            ),
          );
          controller.abort();
        }, budget * BUDGET_OVERRUN);
      }),
    ]);
  } catch (err) {
    if (err instanceof PendingSignal) {
      status = 'Pending';
      message = err.message;
    } else {
      status = 'Failed';
      message = err instanceof Error ? err.message : String(err);
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
  for (const cleanup of cleanups.reverse()) {
    let timer: NodeJS.Timeout | undefined;
    try {
      const done = await Promise.race([
        Promise.resolve(cleanup()).then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(() => {
            resolve(false);
          }, CLEANUP_MS);
        }),
      ]);
      if (!done) console.log(`${def.id}: a cleanup timed out after ${String(CLEANUP_MS)} ms`);
    } catch (err) {
      console.log(
        `${def.id}: a cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  if (status === 'Passed' && violations.length > 0) {
    status = 'Failed';
    message = `${String(violations.length)} schema violation(s): ${violations[0]?.problem ?? ''}`;
  }
  if (status === 'Passed' && !steps.some((st) => st.status === 'Passed')) {
    status = 'Failed';
    message = 'no step was checked';
  }
  return {
    ...base,
    status,
    durationMs: Date.now() - started,
    steps,
    violations,
    ...(message === undefined ? {} : { message }),
  };
}
