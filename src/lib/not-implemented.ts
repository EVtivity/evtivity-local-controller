// Copyright (c) 2026 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/**
 * Thrown by a module stub that has no implementation yet. The message names the module and
 * the plan task that implements it, so a call that reaches a stub fails loud (design
 * principle P9) instead of doing nothing.
 */
export class NotImplementedError extends Error {
  readonly module: string;
  readonly task: string;

  constructor(module: string, task: string, operation: string) {
    super(`${module}.${operation} is not implemented yet (plan task ${task})`);
    this.name = 'NotImplementedError';
    this.module = module;
    this.task = task;
  }
}

/** Returns a function that throws NotImplementedError for one stub operation. */
export function notImplemented(module: string, task: string, operation: string): () => never {
  return () => {
    throw new NotImplementedError(module, task, operation);
  };
}

/** Returns an async function that rejects with NotImplementedError for one stub operation. */
export function notImplementedAsync(
  module: string,
  task: string,
  operation: string,
): () => Promise<never> {
  return () => Promise.reject(new NotImplementedError(module, task, operation));
}
