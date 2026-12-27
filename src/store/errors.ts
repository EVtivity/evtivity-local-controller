// Copyright (c) 2026-2027 EVtivity. All rights reserved.
// SPDX-License-Identifier: BUSL-1.1

/** Base class of store errors; `name` survives the trip from the worker thread. */
export class StoreError extends Error {
  constructor(message: string, name = 'StoreError') {
    super(message);
    this.name = name;
  }
}

/** A write carried a fence version older than the stored one: another writer moved it (10.3). */
export class StaleWriterError extends StoreError {
  constructor(table: string, expected: number, actual: number) {
    super(
      `stale writer refused on ${table}: expected version ${String(expected)}, stored ${String(actual)}`,
      'StaleWriterError',
    );
  }
}

/** Another LC process holds the store (10.3 "Two LC processes on one store"). */
export class StoreLockedError extends StoreError {
  constructor(path: string) {
    super(`the store ${path} is held by another local controller process`, 'StoreLockedError');
  }
}

/** The store key does not open the file (wrong key, or a file copied from another LC). */
export class StoreKeyError extends StoreError {
  constructor(path: string) {
    super(`the store key does not open ${path}`, 'StoreKeyError');
  }
}

/** The file carries a schema newer than this LC version knows. */
export class StoreSchemaError extends StoreError {
  constructor(found: number, known: number) {
    super(
      `the store schema version ${String(found)} is newer than ${String(known)}`,
      'StoreSchemaError',
    );
  }
}

/** The store could not be copied before a change of its format, so it was not changed. */
export class StoreCopyError extends StoreError {
  constructor(reason: string) {
    super(
      `the store was not copied, so this version did not change it (is the disk full?): ${reason}`,
      'StoreCopyError',
    );
  }
}

const NAMED: Record<string, (message: string) => StoreError> = {
  StaleWriterError: (m) => Object.assign(new StaleWriterError('', 0, 0), { message: m }),
  StoreLockedError: (m) => Object.assign(new StoreLockedError(''), { message: m }),
  StoreKeyError: (m) => Object.assign(new StoreKeyError(''), { message: m }),
  StoreCopyError: (m) => Object.assign(new StoreCopyError(''), { message: m }),
  StoreSchemaError: (m) => Object.assign(new StoreSchemaError(0, 0), { message: m }),
};

/** Rebuilds an error that crossed the worker boundary as `{ name, message }`. */
export function reviveStoreError(name: string, message: string): Error {
  const make = NAMED[name];
  if (make !== undefined) return make(message);
  return new StoreError(message, name === 'Error' ? 'StoreError' : name);
}
